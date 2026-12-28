import type { Server } from "http";
import { createServer as createHttpsServer } from "https";
import type { TlsOptions } from "tls";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "fs";
import express from "express";
import {
  getMultiAccountConfigSafe,
  isMultiAccountEnabled,
  isBucketRouting,
} from "../app/multi-account-guards.js";
import {
  getServerConfig,
  getMetricsConfig,
  getWebappConfig,
  getMultiAccountConfig,
  bucketStrategy,
  authConfig,
} from "../app/config.js";
import { logger } from "../app/logger.js";
import { resolveDataPath } from "../app/paths.js";
import { getSkillRuntime } from "../skills/runtime.js";
import {
  watchConfigForReload,
  restartAfterConfigSave,
  gracefulShutdown,
} from "./server-lifecycle.js";
import { hasValidBearer, isLoopbackHostname } from "./access.js";
import { isWebappRequestPath } from "./routes/webapp.js";
import {
  createWebappSigninRouter,
  setAppSignOutHook,
  setHarvestedAccountHook,
} from "./routes/webapp-signin.js";
import {
  createUiLoginRouter,
  setupAuthMiddleware,
  setupBoxHeadersMiddleware,
  setupPreAuthBodyGate,
  setupLoggingMiddleware,
  setupMetricsMiddleware,
  setupReadyMiddleware,
} from "./middleware.js";
import { setupApiErrorHandler, safeConfig } from "./error-handler.js";
import { createHealthRouter } from "./routes/health.js";
import { createModelsRouter } from "./routes/models.js";
import { createChatCompletionsRouter } from "./routes/chat-completions/index.js";
import { createResponsesRouter } from "./routes/responses/index.js";
import { createImagesRouter } from "./routes/images.js";
import { createAudioTranscriptionsRouter } from "./routes/audio-transcriptions.js";
import { createStatsRouter } from "./routes/stats.js";
import { createAuthRouter } from "./routes/auth.js";
import { createConfigRouter } from "./routes/config.js";
import { createUpdatesRouter } from "./routes/updates.js";
import { createLogsRouter } from "./routes/logs.js";
import { createWebappRouter } from "./routes/webapp.js";
import { createLumoBridgeRouter, BRIDGE_PREFIX } from "./routes/lumo-bridge.js";
import {
  setAccountSwitchBroadcaster,
  broadcastAccountSwitched,
  decideFailover,
  sanitizeAccountId,
  shouldActivateOnSignIn,
  aliveAccounts,
  type AccountMeta,
} from "../auth/accounts/index.js";
import type { QuotaTracker } from "../auth/accounts/quota-tracker.js";
import { readManifest } from "../auth/accounts/manifest.js";
import { EVT_ACCOUNT_SWITCHED } from "../webapp/bridge-constants.js";
import type { ScheduleRunner } from "../schedules/coordinator.js";
import type { StoredSchedule } from "../schedules/types.js";
import { setGitRestartHook, startUpdateChecker } from "../app/updates.js";
import { EndpointDependencies, RequestAccountResolution } from "./types.js";
import { RequestQueue } from "./queue.js";
import {
  initMetrics,
  getMetrics,
  type MetricsService,
} from "../app/metrics.js";
import { createMetricsRouter } from "./routes/metrics.js";
import type { Application } from "../app/index.js";
import { generateSelfSignedCert } from "./tls-cert.js";
import { VERSION } from "../app/version.js";
import { backoffSleep } from "../lumo-client/pacer.js";
import {
  bucketForModelTier,
  anyMessageBucketDepletedFor,
  anyMessageBucketNearFloorTrickle,
  isBucketAdmissible,
  isCandidateAdmissibleInRound,
  isBucketTargetableForBox,
  RESUME_LOCK_MIN_RESERVE,
  bestMessageRemaining,
  isAccountUsableNow,
  nearFloor,
  isAccountWritableNow,
  isAccountWritableNowTrickle,
  SINGLE_ACCOUNT_LEDGER_ID,
} from "../auth/accounts/plans.js";
import { AccountSessionPool } from "../auth/accounts/session-pool.js";
import {
  lookupBinding,
  migrateBindingsFor,
} from "../conversations/affinity.js";
import { resolveServingAccount } from "../auth/accounts/serving.js";
import type { QuotaBucketName } from "../auth/accounts/plans.js";
import { MESSAGE_BUCKETS } from "../auth/accounts/plans.js";
import {
  pickBucketSurvivor,
  resolveRequestAccount as resolveBucketRequestAccount,
  servingDisplayState,
  type BucketSurvivorOptions,
} from "./routing/bucket-mode.js";
function isWeakApiKey(key: string): boolean {
  return key === "your-secret-api-key-here" || key.length < 24;
}

export class APIServer {
  private expressApp: express.Application;
  private httpServer?: Server;
  /** Second, plain-HTTP listener when TLS is on (server.apiPort). */
  private plainApiServer?: Server;
  private serverConfig = getServerConfig();
  private queue = new RequestQueue(getServerConfig().queueConcurrency);
  private metrics: MetricsService | null = null;
  private deps: EndpointDependencies;
  /** Lazily built once; account/cache lifetime follows auth bindings. */
  private readonly skillRuntime: import("../skills/runtime.js").SkillRuntime;
  /** Live connector registry from the bridge (approval-gated execution). */
  private bridgeRegistry?: () => import("../connectors/registry.js").ConnectorRegistry;
  /** Lazily built per-account session pool (bucket routing only). */
  private sessionPool?: AccountSessionPool;

  constructor(private app: Application) {
    this.expressApp = express();
    const metricsConfig = getMetricsConfig();
    if (metricsConfig.enabled) {
      this.metrics = initMetrics(metricsConfig);
    }
    this.skillRuntime = getSkillRuntime(this.skillSessionAccessors());
    this.deps = this.buildDependencies();
    this.app.setOnSessionInvalid(() => {
      this.refreshAuthBindings();
      logger.warn("Session invalidated; waiting for /auth re-login");
    });
    this.app.setOnSessionRecovered(() => {
      this.refreshAuthBindings();
      logger.info("Session recovered on another account");
    });
    // A stored account tombstoned mid-flight (dead refresh token) must not
    // keep a pooled client alive; the next resolution picks a survivor.
    this.app.setOnAccountDead?.((accountId) => {
      this.sessionPool?.evict(accountId);
    });
    // Re-probe auto-swap: a live probe just proved this account recovered
    // while the active one sits walled. Same commit path as every other
    // switch (activate + vault auth + bindings + broadcast).
    this.app.onQuotaSwap = async (id) => {
      const from = this.app.getActiveAccountId() ?? "unknown";
      await this.switchActiveAccount(id);
      getMetrics()?.accountFailoversTotal.inc({
        from,
        to: id,
        reason: "reprobe-recovery",
      });
      logger.info(
        { accountId: id },
        "Quota re-probe: auto-swapped to the recovered account",
      );
    };
    this.setupMiddleware();
    this.setupRoutes();
  }

  /** Live session accessors shared by the skill runtime and the bridge:
   * one closure bundle so the two surfaces can never drift apart. */
  private skillSessionAccessors() {
    return {
      isAuthenticated: () => this.app.isAuthenticated(),
      protonApi: () => {
        const provider = this.app.getAuthManager()?.getProvider();
        return provider?.isValid() ? provider.createApi() : undefined;
      },
      uid: () => {
        const provider = this.app.getAuthManager()?.getProvider();
        return provider?.isValid() ? provider.getUid() : undefined;
      },
      keyPassword: () =>
        this.app.getAuthManager()?.getProvider().getKeyPassword(),
      cachedKeys: () => {
        const provider = this.app.getAuthManager()?.getProvider();
        return {
          userKeys: provider?.getCachedUserKeys?.(),
          masterKeys: provider?.getCachedMasterKeys?.(),
        };
      },
      registry: () => this.bridgeRegistry?.(),
      activeAccountId: () => this.activeSkillAccountId(),
    };
  }

  refreshAuthBindings(): void {
    this.skillRuntime.refresh(this.skillSessionAccessors());
    Object.assign(this.deps, this.buildDependencies());
    // Post-login skill sync must not wait for the next interval tick
    // (cold-start race: the catalogue stays empty until the next tick
    // after login). Fire-and-forget; syncOnce dedupes concurrent runs.
    void this.skillRuntime.sync.syncOnce().catch(() => {});
  }

  private setupMiddleware(): void {
    // Proxied webapp requests must keep their raw body stream; both
    // parsers are skipped for those paths (checked live so config
    // hot-reload applies).
    const skipForWebapp =
      (parser: express.RequestHandler): express.RequestHandler =>
      (req, res, next) => {
        if (isWebappRequestPath(req.path)) return next();
        parser(req, res, next);
      };
    this.expressApp.use(setupBoxHeadersMiddleware());
    // Header-only rejection before the parsers buffer anything.
    this.expressApp.use(setupPreAuthBodyGate(this.serverConfig.apiKey));
    this.expressApp.use(
      skipForWebapp(express.json({ limit: this.serverConfig.bodyLimit })),
    );
    this.expressApp.use(skipForWebapp(express.urlencoded({ extended: false })));
    this.expressApp.use(setupAuthMiddleware(this.serverConfig.apiKey));
    this.expressApp.use(setupReadyMiddleware(() => this.app.isAuthenticated()));
    this.expressApp.use(setupLoggingMiddleware());
    if (this.metrics) {
      this.expressApp.use(setupMetricsMiddleware(this.metrics));
    }
  }

  /** Roster snapshot for the nav-rail switcher (get_account_list). Sync on
   * purpose: the manifest is a tiny local file and the bridge command
   * contract is synchronous. Undefined when multi-account is disabled. */
  private activeSkillAccountId(): string | undefined {
    return isMultiAccountEnabled()
      ? (this.app.getActiveAccountId() ?? undefined)
      : undefined;
  }

  private listBridgeAccounts():
    | {
        id: string;
        label: string;
        isActive: boolean;
        protonUserId?: string;
      }[]
    | undefined {
    if (!isMultiAccountEnabled()) {
      return undefined;
    }
    const activeId = this.app.getActiveAccountId();
    return aliveAccounts(
      readManifest(this.app.getAccountStore().manifestPath())?.accounts ?? [],
    ).map((a) => ({
      id: a.id,
      label: a.label,
      isActive: a.id === activeId,
      protonUserId: a.protonUserId,
    }));
  }

  private setupRoutes(): void {
    if (this.metrics) {
      this.expressApp.use(createMetricsRouter(this.metrics));
    }

    this.expressApp.use(createUiLoginRouter(this.serverConfig.apiKey));
    this.expressApp.use(createHealthRouter(this.deps));
    this.expressApp.use(createModelsRouter());
    this.expressApp.use(createChatCompletionsRouter(this.deps));
    this.expressApp.use(createResponsesRouter(this.deps));
    this.expressApp.use(createImagesRouter(this.deps));
    this.expressApp.use(createAudioTranscriptionsRouter(this.deps));
    this.expressApp.use(
      createAuthRouter(this.deps, {
        onAuthenticated: async (accountId?: string) => {
          await this.app.applyVaultAuth(accountId);
          this.refreshAuthBindings();
          logger.info("Auth vault loaded into the running server");
          // Re-login of a previously failing account: clear the stale
          // checkError so the board drops its red state now instead of
          // waiting for the next re-probe tick, and seed live quota.
          if (accountId) {
            this.app.clearAccountCheckError(accountId);
            void this.app.probeAccountQuota(accountId);
          }
        },
        onLoggedOut: () => {
          this.app.clearAuth();
          this.refreshAuthBindings();
          logger.info("Signed out; waiting for /auth");
        },
        getSessionNotice: () => this.app.getSessionNotice(),
        onAccountActivated: async (id) => {
          await this.switchActiveAccount(id, { broadcast: false });
        },
        onAccountAdded: async (id) => {
          // Add-flow: the active account stays put; the new slot only
          // gets a free quota probe so the roster shows live quota…
          void this.app.probeAccountQuota(id);
          // …plus the entitlements explorer, which is otherwise
          // boot-only: without this run, a mid-session login never gets
          // its plan detected or its official totals fed, and percent
          // silently falls back to the seeded maxObserved high-water
          // mark (the 100%-on-fresh-login lie).
          void this.app.runEntitlementsExplorerForAccount(id);
        },
        onAccountRemoved: async (id) => {
          const next = id ? await this.app.removeAccount(id) : null;
          this.refreshAuthBindings();
          return next;
        },
        listAccounts: async () => {
          // The roster must never show an account whose vault went bad
          // (deleted, corrupt, or unreadable): prune before listing so the
          // page stays truthful without a restart.
          const store = this.app.getAccountStore();
          try {
            await store.pruneDeadAccounts();
          } catch (error) {
            logger.warn(
              { error },
              "Could not prune dead accounts before listing",
            );
          }
          return {
            accounts: await store.list(),
            // In-memory id first; when unset, the manifest's activeId is the
            // persisted truth (the legacy vault and a migrated slot hold
            // the same tokens).
            activeId: await this.app.resolveActiveAccountId(),
          };
        },
        onAccountRenamed: async (id, label) =>
          this.app.getAccountStore().renameAccount(id, label),
        onAccountReordered: async (id, delta) =>
          this.app.getAccountStore().reorderAccount(id, delta),
        accountQuota: (id) => this.app.getQuotaTracker()?.snapshot(id) ?? null,
        serving: () => this.effectiveServing(),
        setAccountFloors: async (id, floors) => {
          await this.app.getAccountStore().setAccountFloors(id, floors);
        },
        setAccountFailover: async (id, enabled) => {
          await this.app.getAccountStore().setAccountFailover(id, enabled);
        },
        setAccountPrimary: async (id) => {
          await this.app.getAccountStore().setAccountPrimary(id);
        },
        serveAccount: async (id, buckets) => {
          await this.serveAccountManually(id, buckets);
        },
      }),
    );
    this.expressApp.use(
      createStatsRouter({
        roster: async () => {
          if (!isMultiAccountEnabled()) return null;
          return {
            accounts: await this.app.getAccountStore().listAlive(),
            activeId: await this.app.resolveActiveAccountId(),
          };
        },
        singleAccount: () => ({
          // Same ledger id the tracker uses in single-account mode (real
          // id once booted, reserved pseudo-id before that); label is a
          // generic display name — single-account has no manifest labels.
          id: this.app.getActiveAccountId() ?? SINGLE_ACCOUNT_LEDGER_ID,
          label: "Active account",
        }),
        quota: (id) => this.app.getQuotaTracker()?.snapshot(id) ?? null,
        serving: () => this.effectiveServing(),
        routing: () => {
          const config = safeConfig(() => getMultiAccountConfig(), null);
          const routing = config?.routing ?? "account";
          return {
            routing,
            strategies: {
              lite: config ? bucketStrategy(config, "lite") : "sequential",
              max: config ? bucketStrategy(config, "max") : "sequential",
            },
          };
        },
      }),
    );
    this.expressApp.use(createUpdatesRouter());
    setGitRestartHook(() =>
      restartAfterConfigSave(this.httpServer, this.plainApiServer),
    );
    this.expressApp.use(createLogsRouter());
    this.expressApp.use(
      createConfigRouter(this.app, {
        hasBearerAuth: (req) => hasValidBearer(req, this.serverConfig.apiKey),
        onSaved: () => {
          restartAfterConfigSave(this.httpServer, this.plainApiServer);
        },
        onShutdown: () => {
          gracefulShutdown(this.httpServer, this.plainApiServer);
        },
      }),
    );

    // Scheduled runs go through the plain completion path: no custom-tool
    // world, no native tools — deterministic output for the Schedules UI.
    const scheduleRunner: ScheduleRunner | undefined = (() => {
      if (!safeConfig(() => getWebappConfig().schedules.enabled, false)) {
        return undefined;
      }
      return async (schedule) => {
        if (!this.app.isAuthenticated()) {
          throw new Error("Not authenticated — log in at /auth first");
        }
        // prompt is a documented lumo_box extension on the stored record; the
        // desktop wire contract never carries it.
        const prompt = (
          schedule as StoredSchedule & { prompt?: string }
        ).prompt?.trim();
        if (!prompt) {
          throw new Error("Schedule has no prompt text");
        }
        const client = this.app.getLumoClient();
        const result = await client.chat(prompt, undefined, {
          useNativeTools: false,
          requestTitle: false,
        });
        return result.message.content;
      };
    })();

    this.expressApp.use(
      `/${BRIDGE_PREFIX}`,
      createLumoBridgeRouter({
        // Same live session accessors the skill runtime is bound to.
        ...this.skillSessionAccessors(),
        // Skill executor shares the bridge's approval gate + webapp prompts.
        onRegistry: (accessor) => {
          this.bridgeRegistry = accessor;
        },
        // Fan the account-switch event out to webapp tabs (nav-rail
        // switcher) and keep the skill cache bound to the active slot.
        onBroadcast: (broadcaster) => {
          setAccountSwitchBroadcaster((accountId) =>
            broadcaster(EVT_ACCOUNT_SWITCHED, { accountId }),
          );
        },
        listAccounts: () => this.listBridgeAccounts(),
        activateAccount: (id) => this.switchActiveAccount(id),
        // One SkillCache so web-app pushes and API execution see the
        // same bundles.
        skillCache: this.skillRuntime.cache,
        skillAccountId: () => this.activeSkillAccountId(),
        ...(scheduleRunner
          ? {
              scheduleRunner,
              maxConcurrency: getWebappConfig().schedules.maxConcurrency,
            }
          : {}),
      }),
    );

    // Always mounted: the router self-guards on the live webapp.enabled
    // value so hot-reload activation makes /auto reachable without a
    // server restart.
    this.expressApp.use(
      "/webapp-signin",
      createWebappSigninRouter(() => {
        const manager = this.app.getAuthManager();
        const provider = manager?.getProvider();
        if (!provider || !provider.isValid()) return undefined;
        const keyPassword = provider.getKeyPassword();
        if (!keyPassword) return undefined;
        return {
          api: provider.createApi(),
          keyPassword,
        };
      }),
    );

    const webappRouter = createWebappRouter();
    // Reverse direction of POST /auth/logout's Clear-Site-Data: when the
    // app signs ITSELF out (sniffed in the proxy), the box follows —
    // vault deleted, in-memory auth cleared, bridge bindings dropped.
    setAppSignOutHook(async () => {
      const manager = this.app.getAuthManager();
      try {
        await manager?.logout();
      } catch (error) {
        logger.warn({ error }, "app sign-out mirror: logout failed");
      }
      this.app.clearAuth();
      this.refreshAuthBindings();
    });

    // Forward direction of the sign-out mirror: when the app redeems a
    // fork, the harvested tokens already landed in that account's slot.
    // A login only takes over the active session when nothing is being
    // served yet (first account, fresh install) or when it re-authenticates
    // the active account; another account joins the roster passively and the
    // active account keeps serving.
    setHarvestedAccountHook(async (rawHarvestedId) => {
      if (!this.app.isAuthenticated()) return;
      // Slot ids are sanitized on write; compare/activate against the
      // sanitized form so an exotic id cannot slip past the equality check.
      const harvestedId = sanitizeAccountId(rawHarvestedId);
      const activeId = this.app.getActiveAccountId();
      if (activeId === harvestedId) return;
      const activate = shouldActivateOnSignIn({
        liveSession: this.app.isAuthenticated(),
        activeId,
        accountId: harvestedId,
      });
      if (!activate) {
        logger.info(
          { accountId: harvestedId, activeId },
          "webapp login stored; keeping the active account",
        );
        void this.app.probeAccountQuota(harvestedId);
        void this.app.runEntitlementsExplorerForAccount(harvestedId);
        return;
      }
      try {
        await this.switchActiveAccount(harvestedId);
        logger.info(
          { accountId: harvestedId },
          "webapp login activated the harvested account (no active session)",
        );
      } catch (error) {
        // Unknown account id (webapp harvest raced a removal): keep the
        // current session; the login stays stored in its slot.
        logger.warn(
          { error, accountId: harvestedId },
          "webapp login activation failed; keeping the current active account",
        );
      }
    });
    this.expressApp.use((req, res, next) => {
      if (!getWebappConfig().enabled) return next();
      webappRouter(req, res, next);
    });

    this.expressApp.use(setupApiErrorHandler());
  }

  private buildDependencies(): EndpointDependencies {
    const vaultPath = resolveDataPath(authConfig.vault.path);

    return {
      queue: this.queue,
      lumoClient: this.app.isAuthenticated()
        ? this.app.getLumoClient()
        : undefined,
      conversationStore: this.app.getConversationStore(),
      syncInitialized: this.app.isSyncInitialized(),
      authManager: this.app.getAuthManager(),
      vaultPath,
      sessionNotice: this.app.getSessionNotice(),
      // Skill runtime built once; sync start/stop is config-driven inside
      // start()/stop().
      skillRuntime: this.skillRuntime,
      // Quota failover: only wired when multi-account is on.
      ...(isMultiAccountEnabled()
        ? { accountFailover: () => this.attemptQuotaFailover() }
        : {}),
      // Balanced drain: switch opportunistically after turns end.
      maybeRebalance: (tier?: string) => this.maybeRebalanceAfterTurn(tier),
      // Reservation-floor pre-flight (works in BOTH modes: a lone account
      // with a floor renders the same 429 Proton would send, so agents
      // back off instead of burning the reserved quota). Degrades to null
      // (pass-through) when no floors are set.
      quotaFloorCheck: (tier, conversationId) =>
        this.checkQuotaFloor(tier, conversationId),
      // Per-tier routing (auth.multiAccount.routing: "bucket"): the
      // request-path resolution point. Undefined-equivalent under account
      // routing (returns null — booted client serves).
      resolveRequestAccount: (tier, conversationId) =>
        this.resolveRequestAccount(tier, conversationId),
    };
  }

  /** Bucket-routing-only session pool, built lazily on first resolution. */
  private getOrCreateSessionPool(): AccountSessionPool {
    this.sessionPool ??= new AccountSessionPool({
      store: this.app.getAccountStore(),
      sessionApiFor: (tokens, onStale, accountId) =>
        this.app.sessionApiForStoredTokens(tokens, onStale, accountId),
      observeQuota: (id, limits) => this.app.observePublicQuota(id, limits),
      recordBoxBurn: (id, buckets, options) =>
        this.app.recordBoxBurnPublic(id, buckets, options),
      markDepletedWithLocks: (id, bucket) =>
        this.app.markDepletedWithLocksPublic(id, bucket as QuotaBucketName),
      probeAccountQuota: (id) => this.app.probeAccountQuota(id),
      persistFreshVault: (id, fresh, tokens) =>
        this.app.persistFreshVault(id, fresh, tokens),
    });
    return this.sessionPool;
  }

  private pickBucketSurvivor(
    accounts: AccountMeta[],
    tracker: QuotaTracker | null,
    opts: BucketSurvivorOptions,
  ): AccountMeta | undefined {
    return pickBucketSurvivor(accounts, tracker, opts);
  }

  private async resolveRequestAccount(
    tier: string,
    conversationId: string | null | undefined,
  ): Promise<RequestAccountResolution | null> {
    return resolveBucketRequestAccount(
      { app: this.app, sessionPool: () => this.getOrCreateSessionPool() },
      tier,
      conversationId,
    );
  }

  /**
   * Pre-flight reservation-floor gate: checks the bucket this tier bills
   * against (lumo-lite → lite, else max) on the account that ACTUALLY
   * serves it for this conversation — affinity binding first, then the
   * bucket pointer (under account routing: the active account, i.e. the
   * ledger the request really runs on). Returns depleted=true when
   * remaining is at/below the floor so the caller renders the same
   * rate_limit_error a real exhaustion produces (failover retry
   * included). Null when the ledger is empty, the bucket unseen, or no
   * floor is set.
   */
  private async checkQuotaFloor(
    tier: string,
    conversationId: string | null | undefined,
  ): Promise<{
    depleted: boolean;
    bucket: string;
    remaining: number | null;
  } | null> {
    try {
      const tracker = this.app.getQuotaTracker();
      if (!tracker) return null;
      const store = this.app.getAccountStore();
      const accounts = await store.listAlive();
      const config = getMultiAccountConfigSafe();
      const bucket = bucketForModelTier(tier);
      // Same resolution order as resolveRequestAccount: the affinity
      // binding wins over the pointer (a pinned conversation bills on
      // its BOUND account, not the pointer's holder); an invalid binding
      // (removed account) degrades to the pointer. Account routing and
      // single-account mode collapse to the active account's ledger.
      let currentId: string | null;
      if (isBucketRouting(config)) {
        const state = await this.app.getServingState();
        const validIds = new Set(accounts.map((a) => a.id));
        const binding = lookupBinding(conversationId);
        const bound = conversationId ? binding?.[bucket] : undefined;
        currentId =
          bound && validIds.has(bound)
            ? bound
            : resolveServingAccount("bucket", bucket, state);
      } else {
        currentId = await this.app.resolveActiveAccountId();
      }
      const ledgerId = currentId ?? SINGLE_ACCOUNT_LEDGER_ID;
      // Pre-flight gate, driven by the SSOT admission policy (plans.ts):
      // the bucket is refused HERE only when it would ALSO be refused
      // everywhere else — floor-exhausted (hard, every mode), or
      // resume-locked in ACCOUNT mode (where the walk owns escalation
      // and this gate keeps the classic hard pre-refusal). In BUCKET
      // mode the lock alone must NOT end the request: a
      // locked-with-reserve account is exactly the escalation candidate
      // the walled-routing path admits (and clears the lock on).
      // Ending the request in this pre-flight would bypass that path
      // entirely — no wall event, no survivor search.
      const b0 = tracker.snapshot(ledgerId)?.buckets[bucket] ?? null;
      const bucketMode = isBucketRouting(config);
      const admissible = isBucketAdmissible(b0, {
        floor: accounts.find((a) => a.id === currentId)?.floors?.[bucket],
        locked: tracker.isBucketLocked(ledgerId, bucket),
        admitLocked: bucketMode,
      });
      if (!admissible) {
        // WALL LOOKAHEAD (bucket mode): the bound/pointer holder is
        // refused here — but the routing wall route would migrate this
        // exact request to the fittest survivor. Refusing in the
        // pre-flight without this lookahead bypasses routing entirely:
        // the conversation stays pinned to its floor-depleted holder
        // while admissible survivors sit unused. In bucket mode the
        // gate refuses ONLY when NO survivor exists either (genuine
        // exhaustion everywhere); the wall route owns the migration.
        // Account mode keeps the hard refusal — the walk owns
        // escalation there.
        if (bucketMode) {
          const survivor =
            this.pickBucketSurvivor(accounts, tracker, {
              excludeId: currentId,
              bucket,
              round: 0,
            }) ??
            this.pickBucketSurvivor(accounts, tracker, {
              excludeId: currentId,
              bucket,
              round: 2,
            });
          if (survivor) return null; // not depleted: routing will migrate
        }
        const rem0 = b0?.remaining ?? null;
        if (rem0 !== null) return { depleted: true, bucket, remaining: rem0 };
      }
      const active = accounts.find((a) => a.id === currentId);
      const floors = active?.floors;
      if (!floors) return null;
      const floor = floors[bucket];
      if (typeof floor !== "number" || floor <= 0) return null;
      const b = tracker.snapshot(ledgerId)?.buckets[bucket];
      if (!b || b.remaining === null) return null;
      return { depleted: b.remaining <= floor, bucket, remaining: b.remaining };
    } catch {
      return null;
    }
  }

  /**
   * Balanced drain (strategy = balanced): after a turn completes, switch
   * to whichever account leads the active one's remaining quota by
   * balanceThreshold — the roster wears down together instead of the
   * active account being drained to its floor first. Under sequential
   * the SAME turn-end hook runs a proactive failback to the primary: a
   * failover away from the default is temporary by construction, so
   * once the primary clears the fuzzed threshold headroom again the box
   * routes home instead of camping on the overflow account until the
   * next quota wall. Fire-and-forget; no-ops on single-account mode or
   * when requests are still in flight (a switch re-boots the session
   * and would abort concurrent streams).
   */
  /**
   * SERVED-TURN OBSERVER (anti ping-pong, all balance surfaces): a
   * turn just finished — credit it to whatever pointer/account
   * served it. Holder changes (wall migration, manual move, balanced
   * drain, process boot hand-off) show up here as a different id: the
   * counter resets to 1 for the newcomer, so every freshly moved
   * pointer must first rack up MIN_BALANCE_HOLD_TURNS. Startup
   * positions enter observed on their first served turn (no
   * artificial stall). Wall migrations therefore never WAIT on the
   * counter — they reset it; only the balanced drains read it as a
   * gate in the rebalance paths.
   */
  private async observeServedTurn(tier?: string): Promise<void> {
    try {
      const bucket = tier ? bucketForModelTier(tier) : null;
      const key = bucket ?? "__account";
      const holderId =
        (bucket
          ? resolveServingAccount(
              "bucket",
              bucket,
              await this.app.getServingState(),
            )
          : this.app.getActiveAccountId()) ?? null;
      if (holderId) {
        const prev = this.balanceServedBy.get(key);
        this.balanceServedBy.set(key, {
          id: holderId,
          served: prev && prev.id === holderId ? prev.served + 1 : 1,
        });
      }
    } catch {
      // Observation is best-effort; rebalance logic is unaffected.
    }
  }

  private maybeRebalanceAfterTurn(tier?: string): void {
    void this.observeServedTurn(tier);
    if (this.rebalanceRunning) return;
    this.rebalanceRunning = true;
    void (async () => {
      try {
        const config = getMultiAccountConfig();
        if (!config.enabled) return;
        // Bucket routing: whole-account rebalance is suppressed — a
        // balanced switch or account-level failback would drag every
        // pool's implicit pointer along and recreate the exact
        // max-stranding the mode exists to prevent. Per-pool pointers
        // move ONLY on their own bucket's wall (resolution point) and
        // fail home per bucket (bucketRebalanceAfterTurn below).
        if (isBucketRouting(config))
          return void this.bucketRebalanceAfterTurn();
        // Decision runs IMMEDIATELY after the turn: the response just
        // finished, so the queue is idle this instant; a delayed decision
        // could land mid-next-request. Human-pace jitter sits ONLY in
        // front of the mutation: after
        // the live probe and BEFORE activating, a short randomized wait
        // + a fresh idle re-check spread the actual switch moments; a
        // request that arrived meanwhile cancels this attempt (the next
        // turn-end re-decides against a then-current ledger).
        if (!this.queue.idle()) return;
        const threshold = Math.round(
          config.balanceThreshold * (0.8 + Math.random() * 0.4),
        );
        const store = this.app.getAccountStore();
        const accounts = await store.listAlive();
        const currentId = this.app.getActiveAccountId();
        if (!currentId || accounts.length < 2) return;
        const tracker = this.app.getQuotaTracker();
        const current = tracker?.snapshot(currentId);
        const myBest = bestMessageRemaining({
          max: current?.buckets.max.remaining ?? null,
          lite: current?.buckets.lite.remaining ?? null,
        });
        if (myBest === null) return;
        // Shared failback home: the default account is where a failover
        // away is temporary by construction, so BOTH strategies route
        // back as soon as it offers fuzzed-threshold headroom again —
        // balanced stops its drift, sequential leaves the overflow
        // account without waiting for the next quota wall. Flap guards
        // are the threshold lead, no resume lock, not mid-rebuild.
        const home = accounts.find((a) => a.primary)?.id;
        const homeSnap = home ? tracker?.snapshot(home) : null;
        const homeRem = bestMessageRemaining({
          max: homeSnap?.buckets.max?.remaining ?? null,
          lite: homeSnap?.buckets.lite?.remaining ?? null,
        });
        const homeMeta = home ? accounts.find((a) => a.id === home) : null;
        const homeRefreshing = anyMessageBucketNearFloorTrickle(
          homeSnap?.buckets,
          homeMeta?.floors,
        );
        // Account routing is always sequential: one shared pointer, fail
        // back home as soon as the default account offers fuzzed-threshold
        // headroom again. Its ledger view of the primary can be very
        // stale (sequential camps on an overflow account for whole quota
        // windows), so live-probe before committing.
        if (
          home &&
          home !== currentId &&
          homeRem !== null &&
          homeRem - myBest >= threshold &&
          !tracker?.isAnyBucketLocked(home) &&
          !homeRefreshing
        ) {
          const live = await this.app.probeAccountQuota(home);
          const liveRem = bestMessageRemaining({
            max: live?.max,
            lite: live?.lite ?? null,
          });
          if (liveRem === null || liveRem - myBest < threshold) {
            logger.info(
              { accountId: home, liveRem, myBest },
              "Sequential switch aborted: live probe below threshold",
            );
            return;
          }
          if (!(await this.commitSwitch(currentId, home))) return;
          getMetrics()?.accountFailoversTotal.inc({
            from: currentId,
            to: home,
            reason: "sequential-default",
          });
          logger.info(
            { accountId: home, homeRem },
            "Sequential switch: default account recovered, routing traffic home",
          );
          return;
        }
      } catch (error) {
        logger.warn({ error }, "Sequential rebalance check failed");
      } finally {
        this.rebalanceRunning = false;
      }
    })();
  }
  private rebalanceRunning = false;

  /**
   * Minimum number of served TURNS a freshly moved pointer must rack
   * up before ANY balanced drain may move it again — the hold applies
   * to every balance surface (per-bucket pointers AND the account-mode
   * active account). Anti ping-pong: the fuzzed threshold lead alone
   * re-certifies on every turn-end, so near-equal pools could
   * otherwise swap holders back and forth. Walls stay exempt BY
   * CONSTRUCTION: a wall migration happens in the resolution path
   * (resolveRequestAccount) and RESETS the counter below, so serving
   * continues immediately on the survivor. The counter deliberately
   * measures served turns, not clock time — an idle box does not
   * "hold" anything.
   */
  private static readonly MIN_BALANCE_HOLD_TURNS = 10;
  /**
   * pool key -> { id: current holder, served: turns served on this
   * holder }. Keys are the message buckets; account mode uses
   * ACCOUNT_POOL_KEY. Observed holder change (however it happened —
   * wall, manual, drain) resets served to 0; a pointer that already
   * held before boot starts SATISFIED so startup does not stall
   * legitimate drains.
   */
  private balanceServedBy = new Map<string, { id: string; served: number }>();

  /**
   * Per-bucket rebalance (routing: "bucket"), one pool at a time.
   * Balanced: leader-drain with default-preference tiebreak (see the
   * inline comment at the balanced branch), gated by
   * MIN_BALANCE_HOLD_TURNS — a freshly moved pointer must serve that
   * many turns before the next drain, so near-equal pools cannot
   * ping-pong it. Walls reset the counter instead of being blocked.
   * Sequential: failback home — the resume lock's removal IS the
   * recovery signal, live-probed before committing.
   */
  private async bucketRebalanceAfterTurn(): Promise<void> {
    const config = getMultiAccountConfig();
    // Sample queue idleness NOW, before the awaits below: the turn just
    // finished, so this is the freshest reading. A late check sees
    // traffic that arrived in between as "busy" — and under steady
    // concurrent load the queue is never idle at all. The hard break below
    // is the way out.
    const queueIdle = this.queue.idle();
    // Hard break (messages): a lead at/above this overrides BOTH the
    // queue-idle gate and the anti-ping-pong hold. Without it a busy box
    // could camp on one account until the lead grows unbounded.
    const breakThreshold = config.balanceBreakThreshold ?? 100;
    const store = this.app.getAccountStore();
    const accounts = await store.listAlive();
    const tracker = this.app.getQuotaTracker();
    const state = await this.app.getServingState();
    const home = accounts.find((a) => a.primary) ?? null;
    if (accounts.length < 2) return;
    // No default account: the preference rules skip cleanly — balanced
    // still drains leader-vs-holder, sequential has no failback target.
    const threshold = Math.round(
      config.balanceThreshold * (0.8 + Math.random() * 0.4),
    );
    // "Same range" window for the balanced default tiebreak, derived
    // from the SAME fuzzed threshold (balanceThreshold 50 → window 25):
    // several accounts within this window of the top count as equal
    // leaders, and among those the default wins.
    const preferWindow = Math.ceil(threshold / 2);
    for (const bucket of MESSAGE_BUCKETS) {
      // Per-bucket strategy: the strategy resolves for THIS pool.
      const sequential = bucketStrategy(config, bucket) === "sequential";
      const holder = resolveServingAccount("bucket", bucket, state);
      if (!holder) continue;
      const holderRem =
        tracker?.snapshot(holder)?.buckets[bucket]?.remaining ?? null;
      if (holderRem === null) continue;

      if (sequential) {
        // Sequential failback keeps the strict queue-idle gate: it
        // commits without a lead test, so it must never fire mid-load.
        if (!queueIdle) continue;
        // Sequential: unlock-triggered failback. The resume lock is the
        // server's verdict on the default's bucket; its automatic
        // removal (remaining climbing back to resumeTarget) IS the
        // recovery signal — no additional holder-difference threshold
        // gates the way home. While the lock stands, the default is
        // locked, full stop. No default → skip cleanly.
        if (!home || holder === home.id) continue;
        const homeSnap = tracker?.snapshot(home.id);
        if (homeSnap?.buckets[bucket]?.remaining == null) continue;
        // Near-floor trickle on the home bucket stays protected; a
        // far-above-floor recovering bucket is just full.
        if (
          homeSnap?.buckets[bucket]?.refreshing &&
          nearFloor(homeSnap.buckets[bucket], home.floors?.[bucket])
        ) {
          continue;
        }
        if (tracker?.isBucketLocked(home.id, bucket)) continue;
        // Camp-long hygiene: live-probe the home bucket before
        // committing — the ledger view of a camped-away default can be
        // very stale (same rule as the account-mode failback).
        const live = await this.app.probeAccountQuota(home.id);
        const liveRem = live?.[bucket] ?? null;
        if (liveRem === null) {
          logger.info(
            { bucket, accountId: home.id },
            "Per-bucket failback aborted: live probe unreadable",
          );
          continue;
        }
        if (
          !isBucketTargetableForBox(
            { remaining: liveRem },
            { floor: home.floors?.[bucket] },
          )
        ) {
          continue;
        }
        await store.activateServing(bucket, home.id);
        // The failback is a deliberate switch: re-point bound
        // conversations with the pointer so the resolver cannot pin
        // the pool back to the abandoned holder on the next request.
        migrateBindingsFor(bucket, holder, home.id);
        getMetrics()?.accountFailoversTotal.inc({
          from: holder,
          to: home.id,
          reason: `bucket-failback-${bucket}`,
        });
        logger.info(
          { bucket, from: holder, to: home.id },
          "Per-bucket failback: routing home",
        );
        continue;
      }

      // Balanced: leader-drain per pool with default preference. A
      // switch needs a fuzzed-threshold lead over the holder (a switch
      // costs a session reboot — micro-flapping is priced out). But
      // among the ADMISSION-EQUAL leaders one window suffices: when
      // several accounts sit in the same range (LU 1800, SE 1801, RA
      // 1799) the pool must not ping-pong between near-equal
      // secondaries — the DEFAULT wins whenever it is within one
      // threshold window of the top, so the roster wears down together
      // without ever camping further from home than necessary.
      // Admission runs through the shared survivor pick (floors,
      // locks, write margin), so the target is always servable.
      const leader = this.pickBucketSurvivor(accounts, tracker ?? null, {
        excludeId: null,
        bucket,
        round: 0,
        preferPrimaryWithin: preferWindow,
      });
      if (!leader) continue;
      const topRem =
        tracker?.snapshot(leader.id)?.buckets[bucket]?.remaining ?? null;
      if (topRem === null) continue;
      const lead = topRem - holderRem;
      // Hard break: a lead this large outranks every soft gate below —
      // the idle gate (continuous load would otherwise starve the
      // drain forever) and the anti-ping-pong hold (a freshly moved
      // pointer must not camp on a bucket while another account sits
      // this far ahead).
      const hardBreak = leader.id !== holder && lead >= breakThreshold;
      // Queue-idle gate: a normal drain waits for a quiet moment so the
      // binding migration does not race an in-flight resolution. The
      // break overrides it.
      if (!queueIdle && !hardBreak) continue;
      // Anti ping-pong: the current holder has not served the minimum
      // turn count yet (a pointer that just moved — by a drain OR a
      // wall — starts at 0). The threshold lead alone must not
      // re-certify a swap every turn-end on near-equal pools. The
      // break overrides the hold for the same reason as the idle gate.
      const served = this.balanceServedBy.get(bucket);
      const holdSatisfied =
        served?.id === holder &&
        served.served >= APIServer.MIN_BALANCE_HOLD_TURNS;
      if (!holdSatisfied && !hardBreak) continue;
      // Switch-worthy? A full fuzzed-threshold lead over the holder —
      // with ONE bounded exception: the DEFAULT within one window of
      // the holder (a near-tie with home) takes the pool home. The
      // window < threshold gap is the anti-flap hysteresis: away from
      // home a switch always needs the full threshold (40-60), toward
      // home only the small window (20-30), so there is a dead band
      // in between where the pointer simply stays put. The old primary
      // exception (topRem >= holderRem - threshold) had NO dead band —
      // it admitted the lead-0/5/6 hops.
      if (leader.id !== holder && lead < threshold && !hardBreak) {
        const homeNearTie =
          leader.primary === true && Math.abs(lead) <= preferWindow;
        if (!homeNearTie) continue;
      }
      const target = leader.id === holder ? null : leader;
      if (!target) continue;
      // Deliberate drain switch: carry bound conversations over so the
      // binding-first resolver cannot snap the pool straight back to
      // the drained holder (and the manifest catch-up with it) — one
      // hop per conversation, then it stays put until the next wall.
      // Migrate BEFORE the pointer awaits: a hard break fires while the
      // queue is busy, and a request resolving in between must see the
      // new binding, not revert the pointer via the catch-up sync.
      migrateBindingsFor(bucket, holder, target.id);
      await store.activateServing(bucket, target.id);
      getMetrics()?.accountFailoversTotal.inc({
        from: holder,
        to: target.id,
        reason: `bucket-balanced-${bucket}`,
      });
      logger.info(
        {
          bucket,
          from: holder,
          to: target.id,
          lead: (topRem ?? 0) - holderRem,
        },
        "Per-bucket balanced drain: pointer moved to the leader",
      );
    }
  }

  /**
   * Manual serving-pointer move (Use ▾ on /auth, bucket routing only):
   * point the given message buckets at this account. The SAME guards
   * bucketRebalanceAfterTurn applies before committing — a live probe
   * plus the write-margin gate (isBucketTargetableForBox) — so a manual
   * serve onto a walled or near-floor account is REJECTED with a clear
   * error instead of blindly pointing traffic at a dead pool.
   *
   * Deliberately NOT done here (documented semantics):
   * - NO switchActiveAccount/home swap: serving pointers move, the
   *   booted home session and the active pill stay as they are.
   * - NO session reboot, no re-auth, no broadcast.
   * - NO affinity migration: the pointer move acts on NEW requests
   *   only; conversations already bound to the previous holder stay
   *   there until that pool truly walls (Proton never sees one chat
   *   continued from two accounts).
   */
  /** Effective serving map for UI/stats: account mode = active on every
   * bucket; bucket mode = resolved per-bucket pointers. */
  private async effectiveServing(): Promise<{
    serving: Record<string, string | null>;
    activeId: string | null;
  }> {
    return servingDisplayState(this.app)();
  }

  private async serveAccountManually(
    id: string,
    buckets: ("max" | "lite")[],
  ): Promise<void> {
    const store = this.app.getAccountStore();
    const accounts = await store.listAlive();
    const meta = accounts.find((a) => a.id === id);
    if (!meta) throw new Error(`Unknown account: ${id}`);
    // One live probe covers all requested buckets: the manual action
    // must not point at a stale-ledger illusion of headroom.
    const live = await this.app.probeAccountQuota(id);
    if (!live) {
      throw new Error(
        "Live probe failed — cannot verify this account can serve",
      );
    }
    for (const bucket of buckets) {
      const remaining = live[bucket];
      if (
        !isBucketTargetableForBox(
          { remaining: typeof remaining === "number" ? remaining : null },
          { floor: meta.floors?.[bucket] },
        )
      ) {
        // Mirror the wall-route write gate: Proton keeps refusing
        // writes for a margin above the wall even once remaining
        // climbs back — a pointer there would 429 real traffic.
        throw new Error(
          `Bucket "${bucket}" is not servable on this account ` +
            `(remaining ${remaining ?? "?"}${meta.floors?.[bucket] ? `, floor ${meta.floors[bucket]}` : ", no floor"}) — ` +
            "wait for quota or pick another account",
        );
      }
    }
    for (const bucket of buckets) {
      await store.activateServing(bucket, id);
    }
    getMetrics()?.accountFailoversTotal.inc({
      to: id,
      reason: `manual-serve-${buckets.sort().join("-")}`,
    });
    logger.info(
      { accountId: id, buckets },
      "Manual serving pointer moved (bucket routing)",
    );
  }

  /**
   * The mutation half of a balanced switch, human-paced: a randomized
   * short wait (5-15s) right before activating, with a fresh queue-idle
   * re-check after it. A request that arrived during the wait cancels
   * the attempt — the NEXT turn-end re-decides against a then-current
   * ledger, so nothing is lost, and the switch itself never lands at a
   * fixed offset from the turn end (threshold + timing both fuzzed).
   * Without the pause-and-recheck the switch would bind the decision to
   * the exact turn-end instant.
   * Returns true when the switch was committed.
   */
  private async commitSwitch(fromId: string, toId: string): Promise<boolean> {
    await backoffSleep(5_000 + Math.random() * 10_000);
    if (!this.queue.idle()) {
      logger.debug(
        { from: fromId, to: toId },
        "Balanced switch deferred: request arrived during pacing pause",
      );
      return false;
    }
    await this.switchActiveAccount(toId);
    return true;
  }

  /** Commit sequence behind every active-account change: persist the
   * manifest slot, boot the vault session, re-bind auth-dependent
   * surfaces, then fan the switch out to webapp tabs. Throws upward so
   * callers keep their own error handling (harvest races, probing). */
  private async switchActiveAccount(
    id: string,
    opts: { broadcast?: boolean } = {},
  ): Promise<void> {
    const { broadcast = true } = opts;
    await this.app.getAccountStore().activate(id);
    await this.app.applyVaultAuth(id);
    await this.app.ensureProtonUserId?.();
    this.refreshAuthBindings();
    if (broadcast) broadcastAccountSwitched(id);
  }

  /**
   * Quota failover: pick the next stored account (round-robin after the
   * active one), activate it, re-boot the session, refresh all bindings
   * and broadcast the switch to webapp tabs. Returns the new account id
   * or null. A second consecutive failover within the same request is
   * prevented by the callers (single retry); this method itself is
   * idempotent-safe because decideFailover skips unknown active ids.
   */
  private async attemptQuotaFailover(): Promise<string | null> {
    const config = getMultiAccountConfigSafe();
    if (!config || !config.enabled || !config.failoverOnQuota) return null;
    // Bucket walls are handled per pool in resolveRequestAccount, which
    // re-points the affected bucket's pointer on the next resolution. A
    // whole-account swap here would re-boot the session (applyVaultAuth,
    // store dispose) and drag every other pool's implicit pointer along.
    if (isBucketRouting(config)) return null;
    try {
      const store = this.app.getAccountStore();
      const accounts = await store.listAlive();
      const currentId = this.app.getActiveAccountId();
      const tracker = this.app.getQuotaTracker();
      // Candidates from the live ledger. Skipping logic: depleted
      // (max OR lite, whichever the request bills), reservation floors,
      // resume locks. The ledger view may be stale (minutes-old re-probe
      // data, quotas move on other clients), so before committing to a
      // candidate it gets pinged live (free GET ai/v1/limits) and
      // verified: at least one message bucket above its floor and not
      // resume-locked. Unsuitable candidates get marked depleted and the
      // walk continues.
      let chosen: string | null = null;
      const excluded = new Set<string>();
      // Candidate walk, escalating over rounds so this box's view can
      // never strand it without an account:
      //   round 0: unlocked, non-depleted, not near-floor-recovering
      //   round 1: adds near-floor recovering buckets (the trickle was
      //            protected while an alternative existed; now it IS the
      //            alternative)
      //   round 2+: adds LOCKED accounts whose buckets still hold a
      //            meaningful absolute reserve (bestMessageRemaining at
      //            least RESUME_LOCK_MIN_RESERVE). A locked bucket waiting
      //            for its resume target still carries real spendable
      //            quota — when nothing else is viable, using it beats
      //            sitting dead (the lock guards against flap-dipping,
      //            not against ever working again).
      for (let round = 0; round < accounts.length + 1; round++) {
        const candidates = accounts.map((a) => {
          const snap = tracker ? tracker.snapshot(a.id) : null;
          const best = bestMessageRemaining({
            max: snap?.buckets.max?.remaining ?? null,
            lite: snap?.buckets.lite?.remaining ?? null,
          });
          const locked = Boolean(tracker?.isAnyBucketLocked(a.id));
          const recoveringNearFloor = anyMessageBucketNearFloorTrickle(
            snap?.buckets,
            a.floors,
          );
          const depleted =
            excluded.has(a.id) ||
            anyMessageBucketDepletedFor(snap?.buckets, a.floors);
          // Shared round-admission policy (plans.ts SSOT — the bucket
          // walk escalates with the identical rules; only the scope
          // differs: whole account here, one pool there).
          const admitted = isCandidateAdmissibleInRound({
            round,
            locked,
            depleted,
            nearFloorTrickle: recoveringNearFloor,
            lockedWithReserve: locked && (best ?? 0) >= RESUME_LOCK_MIN_RESERVE,
          });
          return { id: a.id, depleted: !admitted };
        });
        const nextId = decideFailover(true, {
          config,
          accounts,
          currentId,
          candidates,
        });
        if (!nextId) {
          // Round escalation: no candidate in THIS round — a later round
          // admits softer candidates (near-floor trickle, then locked
          // accounts with reserve). Only give up once every round ran.
          if (round >= 2) break;
          continue;
        }
        const live = await this.app.probeAccountQuota(nextId);
        const meta = accounts.find((a) => a.id === nextId);
        // Writes need floor + Proton's post-wall margin; the live probe
        // gates the switch, so a bucket that cannot survive a write is
        // never committed even when the ledger said otherwise.
        // allowLocked tracks the round: the walk admits locked-WITH-reserve
        // candidates from ROUND 1 on (round 0 protects everything), and
        // locked-no-reserve only at round 2+ where the floor/writable
        // checks below still reject them. The gate must forgive exactly
        // the lock the round deliberately admitted — an off-by-one here
        // (round >= 2) re-vetoed every round-1 candidate, recreated the
        // stranding ping-pong. Floors stay enforced.
        // admitNearFloor tracks the trickle the same way: round 1 admits
        // near-floor-trickle candidates (inside the floor margin window),
        // and without this the gate re-vetoed them exactly like the locks
        // above — admitted by the walk, refused by the gate, dead code.
        const usable = isAccountUsableNow(
          { max: live?.max, lite: live?.lite },
          {
            isLocked: (bucket) =>
              Boolean(tracker?.isBucketLocked(nextId, bucket)),
            floors: meta?.floors,
            allowLocked: round >= 1,
            admitNearFloor: round >= 1,
          },
        );
        // Write gate, two tiers mirroring the admission:
        //  - The UPSTREAM_WRITE_MARGIN reflects Proton's post-WALL refusal
        //    window — it applies to accounts that hit a REAL wall.
        //  - A reservations floor is OUR construct (quota reserved for
        //    other clients), not an upstream wall: a trickle candidate the
        //    walk deliberately admitted at round 1 sits in
        //    (floor, floor + margin] and must not fail the margin there.
        //    The floor itself stays hard — remaining > floor is required.
        //  isFitWithoutMargin precomputes whether the candidate already
        //  cleared the full write bar WITHOUT forgiving the margin (i.e.
        //  it was fit in round 0 terms); only deliberately-admitted
        //  trickle/locked candidates get the margin forgiven.
        const limits = { max: live?.max, lite: live?.lite };
        const isFitWithoutMargin = isAccountWritableNow(limits, {
          floors: meta?.floors,
        });
        const writable =
          isFitWithoutMargin ||
          (round >= 1 &&
            usable &&
            isAccountWritableNowTrickle(limits, { floors: meta?.floors }));
        if (usable && writable) {
          chosen = nextId;
          break;
        }
        // Live probe says dead (or unreadable): never switch into it.
        excluded.add(nextId);
        logger.info(
          { accountId: nextId, max: live?.max, lite: live?.lite },
          "Quota failover: live probe rejected the candidate",
        );
      }
      const nextId = chosen;
      if (!nextId) {
        // Nowhere to switch: start the human-paced re-probe hunt so the
        // box notices recovery without hammering Proton; it stands down
        // on first hit.
        this.app
          .getQuotaReprobeScanner()
          ?.startHunt("all accounts depleted after failover attempt");
        return null;
      }
      // Sticky commit: switching ONTO a deliberately-reused locked
      // account is pointless if the lock stays armed — checkQuotaFloor's
      // lock-first wall would bounce the very next request away again
      // (the primary <-> overflow ping-pong loop). The escalation already
      // decided the hysteresis is spent; clear it at commit. Floors
      // stay armed and re-lock on a real floor hit later.
      tracker?.clearMessageResumeLocks(nextId);
      await this.switchActiveAccount(nextId);
      getMetrics()?.accountFailoversTotal.inc({
        from: currentId ?? "unknown",
        to: nextId,
      });
      logger.info(
        { from: currentId, to: nextId },
        "Quota failover: switched active account",
      );
      return nextId;
    } catch (error) {
      logger.warn({ error }, "Quota failover: account switch failed");
      return null;
    }
  }

  async start(): Promise<void> {
    const { validateTemplateOnce } = await import("./instructions.js");
    validateTemplateOnce(this.serverConfig.instructions.template);
    // Skill sync + cache lifecycle (no-op when skills.enabled is false).
    this.skillRuntime.start();

    const tlsOpts = await resolveTlsOptions(this.serverConfig);

    return new Promise((resolve) => {
      const host = this.serverConfig.host;
      const scheme = tlsOpts ? "https" : "http";
      this.httpServer =
        tlsOpts === undefined
          ? this.expressApp.listen(this.serverConfig.port, host, () => {})
          : createHttpsServer(tlsOpts, this.expressApp).listen(
              this.serverConfig.port,
              host,
              () => {},
            );
      this.httpServer.once("listening", () => {
        logger.info("========================================");
        logger.info(`lumo-box v${VERSION} is ready!`);
        logger.info(
          `  base_url: ${scheme}://localhost:${this.serverConfig.port}/v1`,
        );
        logger.info(
          `  auth:     ${scheme}://localhost:${this.serverConfig.port}/auth`,
        );
        logger.info(
          `  config:   ${scheme}://localhost:${this.serverConfig.port}/config`,
        );
        logger.info(
          `  api_key:  ${this.serverConfig.apiKey.substring(0, 3)}...`,
        );
        const exposed = !isLoopbackHostname(
          host.startsWith("[") || !host.includes(":") ? host : `[${host}]`,
        );
        logger.info(
          exposed
            ? `  listen:   ${host} (reachable from other devices; web UI needs the API key there)`
            : `  listen:   ${host} (this machine only)`,
        );
        if (tlsOpts !== undefined && exposed) {
          logger.info(
            "  tls:      on (web app works from remote devices — browsers accept the self-signed cert once)",
          );
          const apiPort =
            this.serverConfig.apiHttp?.enabled === false
              ? 0
              : (this.serverConfig.apiPort ?? 0);
          if (apiPort > 0) {
            this.plainApiServer = this.expressApp.listen(apiPort, host);
            logger.info(
              `  api:      http://${host}:${apiPort}/v1 (plain http, for clients that reject the self-signed cert)`,
            );
          }
        }
        if (tlsOpts === undefined && exposed) {
          logger.warn(
            "server.tls is off while the server is reachable from other devices: the web app needs a secure context (https or localhost) for its browser-side encryption and shows its Unsupported-browser page over plain http.",
          );
        }
        if (
          tlsOpts === undefined &&
          this.serverConfig.apiHttp?.enabled === true &&
          (this.serverConfig.apiPort ?? 0) > 0
        ) {
          logger.warn(
            "server.apiHttp is on but server.tls is off: the plain-HTTP API listener exists to bypass the self-signed cert, so it opens only while the main listener serves https.",
          );
        }
        if (exposed && isWeakApiKey(this.serverConfig.apiKey)) {
          logger.warn(
            "server.apiKey is the example value or shorter than 24 characters while the server is reachable from other devices. Anyone on the network can use your Lumo account: set a long random key.",
          );
        }
        if (!this.app.isAuthenticated()) {
          logger.warn("Not logged in yet. Open /auth and sign in to Proton.");
        }
        logger.info("========================================\n");
        startUpdateChecker();
        watchConfigForReload(() => {
          // Skills toggling must not need a restart: start() is idempotent
          // and reads skills.enabled/syncIntervalSec fresh, so re-arming
          // here turns the sync on when it was off at boot. stop() first
          // also re-reads the interval after a change.
          this.skillRuntime.stop();
          this.skillRuntime.start();
        });
        resolve();
      });
    });
  }
}

/**
 * Resolve TLS options for server.tls: off -> undefined (plain http);
 * on/auto with certFile/keyFile -> read those; on/auto with empty paths ->
 * generate/load a self-signed cert pair next to the config so the web app
 * gets a secure context on every device (WebCrypto only exists in
 * secure contexts — see src/api/tls-cert.ts).
 *
 * auto (default) enables TLS only when the listen host is reachable from
 * other machines: a LAN/Docker box serves https, a loopback-only box
 * stays plain http so local tooling keeps http://localhost.
 */
async function resolveTlsOptions(
  config: ReturnType<typeof getServerConfig>,
): Promise<TlsOptions | undefined> {
  const tls = (
    config as {
      tls?: {
        enabled: "auto" | "on" | "off";
        certFile: string;
        keyFile: string;
      };
    }
  ).tls;
  const exposed = !isLoopbackHostname(
    config.host.startsWith("[") || !config.host.includes(":")
      ? config.host
      : `[${config.host}]`,
  );
  const wanted = tls?.enabled === "on" || (tls?.enabled === "auto" && exposed);
  if (!wanted) return undefined;

  if (tls.certFile && tls.keyFile) {
    return {
      cert: readFileSync(tls.certFile, "utf8"),
      key: readFileSync(tls.keyFile, "utf8"),
    };
  }

  const dir = resolveDataPath("tls");
  const certPath = resolveDataPath("tls/cert.pem");
  const keyPath = resolveDataPath("tls/key.pem");
  if (existsSync(certPath) && existsSync(keyPath)) {
    return {
      cert: readFileSync(certPath, "utf8"),
      key: readFileSync(keyPath, "utf8"),
    };
  }

  const { cert, key } = generateSelfSignedCert({ host: config.host });
  mkdirSync(dir, { recursive: true });
  writeFileSync(certPath, cert, { mode: 0o644 });
  writeFileSync(keyPath, key, { mode: 0o600 });
  logger.info(
    `generated self-signed TLS certificate (${certPath}) — browsers ask once to proceed`,
  );
  return { cert, key };
}
