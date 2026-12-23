import { spawn } from "child_process";
import type { Server } from "http";
import { createServer as createHttpsServer } from "https";
import type { TlsOptions } from "tls";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  utimesSync,
  watch,
} from "fs";
import express from "express";
import { parseDocument } from "yaml";
import {
  getServerConfig,
  getMetricsConfig,
  getWebappConfig,
  getMultiAccountConfig,
  authConfig,
  reloadConfig,
  parseServerUserConfig,
} from "../app/config.js";
import { isContainerEnv } from "../app/env.js";
import { resolveDataPath, PROJECT_ROOT } from "../app/paths.js";
import { isInstallStale, isBuildStale } from "../app/staleness.js";
import { getConfigPath } from "../app/config-file.js";
import { logger } from "../app/logger.js";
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
import { createAuthRouter } from "./routes/auth.js";
import { createStatsRouter } from "./routes/stats.js";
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
  type AccountMeta,
} from "../auth/accounts/index.js";
import type { QuotaTracker } from "../auth/accounts/quota-tracker.js";
import { readManifest } from "../auth/accounts/manifest.js";
import { EVT_ACCOUNT_SWITCHED } from "../webapp/bridge-constants.js";
import type { ScheduleRunner } from "../schedules/coordinator.js";
import type { StoredSchedule } from "../schedules/types.js";
import { setGitRestartHook, startUpdateChecker } from "../app/updates.js";
import { EndpointDependencies, RequestAccountResolution } from "./types.js";
import { LumoClient } from "../lumo-client/index.js";
import { RequestQueue } from "./queue.js";
import {
  initMetrics,
  getMetrics,
  type MetricsService,
} from "../app/metrics.js";
import { createMetricsRouter } from "./routes/metrics.js";
import type { Application } from "../app/index.js";
import { generateSelfSignedCert } from "./tls-cert.js";
import {
  getSkillRuntime,
  resetSkillRuntime as stopSkillRuntime,
} from "../skills/runtime.js";
import { VERSION } from "../app/version.js";
import { backoffSleep } from "../lumo-client/pacer.js";
import type { PlanName } from "../auth/accounts/plans.js";
import {
  bucketForModelTier,
  anyMessageBucketDepletedFor,
  anyMessageBucketNearFloorTrickle,
  isBucketServableForBox,
  isBucketAdmissible,
  isCandidateAdmissibleInRound,
  isBucketTargetableForBox,
  bestMessageRemaining,
  isAccountUsableNow,
  nearFloor,
  isBucketUsableForWrites,
  isAccountWritableNow,
  isAccountWritableNowTrickle,
  SINGLE_ACCOUNT_LEDGER_ID,
} from "../auth/accounts/plans.js";
import { UPSTREAM_WRITE_MARGIN as MIN_LOCKED_RESERVE } from "../lumo-client/wire-constants.js";
import { AccountSessionPool } from "../auth/accounts/session-pool.js";
import { pacerLaneKey } from "../lumo-client/pacer.js";
import {
  bindConversation,
  lookupBinding,
  migrateBinding,
  migrateBindingsFor,
} from "../conversations/affinity.js";
import { resolveServingAccount } from "../auth/accounts/serving.js";
import type { QuotaBucketName } from "../auth/accounts/plans.js";
import {
  MESSAGE_BUCKETS,
  QUOTA_BUCKETS,
  type MessageBucketName,
} from "../auth/accounts/plans.js";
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
    return safeConfig(() => {
      return getMultiAccountConfig().enabled
        ? (this.app.getActiveAccountId() ?? undefined)
        : undefined;
    }, undefined);
  }

  private listBridgeAccounts():
    | {
        id: string;
        label: string;
        isActive: boolean;
        protonUserId?: string;
      }[]
    | undefined {
    if (!safeConfig(() => getMultiAccountConfig().enabled, false)) {
      return undefined;
    }
    const activeId = this.app.getActiveAccountId();
    return (
      readManifest(this.app.getAccountStore().manifestPath())?.accounts.map(
        (a) => ({
          id: a.id,
          label: a.label,
          isActive: a.id === activeId,
          protonUserId: a.protonUserId,
        }),
      ) ?? []
    );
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
    this.expressApp.use(
      createAuthRouter(this.deps, {
        onAuthenticated: async (accountId?: string) => {
          await this.app.applyVaultAuth(accountId);
          this.refreshAuthBindings();
          logger.info("Auth vault loaded into the running server");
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
        listAccounts: async () => ({
          accounts: await this.app.getAccountStore().list(),
          // In-memory id first; when unset, the manifest's activeId is the
          // persisted truth (the legacy vault and a migrated slot hold
          // the same tokens).
          activeId:
            this.app.getActiveAccountId() ??
            (await this.app.getAccountStore().getActiveAccountId()),
        }),
        onAccountRenamed: async (id, label) =>
          this.app.getAccountStore().renameAccount(id, label),
        onAccountReordered: async (id, delta) =>
          this.app.getAccountStore().reorderAccount(id, delta),
        accountQuota: (id) => this.app.getQuotaTracker()?.snapshot(id) ?? null,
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
          if (!this.multiAccountEnabledSafe()) return null;
          return {
            accounts: await this.app.getAccountStore().list(),
            activeId:
              this.app.getActiveAccountId() ??
              (await this.app.getAccountStore().getActiveAccountId()),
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
        serving: async () => {
          const state = await this.app.getServingState();
          const active = state.activeId;
          // Account mode: active serves every bucket (derived, matching
          // getServingState semantics). Bucket mode: resolved pointers.
          const serving: Record<string, string | null> = {};
          const config = safeConfig(() => getMultiAccountConfig(), null);
          if (config?.enabled && config.routing === "bucket") {
            for (const b of QUOTA_BUCKETS) {
              serving[b] =
                (state.serving as Record<string, string | null>)[b] ?? active;
            }
          } else {
            for (const b of QUOTA_BUCKETS) {
              serving[b] = active;
            }
          }
          return { serving, activeId: active };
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
    // fork for a DIFFERENT account (direct login at /webapp-signin/start),
    // the harvested tokens already landed in that account's slot. The
    // user's invariant is "whatever the webapp is signed in as IS the
    // active account", so activate it here. Broadcasts only on a real
    // change so other tabs converge without a redemption loop.
    setHarvestedAccountHook(async (rawHarvestedId) => {
      if (!this.app.isAuthenticated()) return;
      // Slot ids are sanitized on write; compare/activate against the
      // sanitized form so an exotic id cannot slip past the equality check.
      const harvestedId = sanitizeAccountId(rawHarvestedId);
      if (this.app.getActiveAccountId() === harvestedId) return;
      try {
        await this.switchActiveAccount(harvestedId);
        logger.info(
          { accountId: harvestedId },
          "webapp login followed: activated the harvested account",
        );
      } catch (error) {
        // Unknown account id (webapp harvest raced a removal): keep the
        // current session; the login stays stored in its slot.
        logger.warn(
          { error, accountId: harvestedId },
          "webapp login follow failed; keeping the current active account",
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
      ...(this.multiAccountEnabledSafe()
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

  private multiAccountEnabledSafe(): boolean {
    return safeConfig(() => getMultiAccountConfig().enabled, false);
  }

  /** Bucket-routing-only session pool, built lazily on first resolution. */
  private getOrCreateSessionPool(): AccountSessionPool {
    this.sessionPool ??= new AccountSessionPool({
      store: this.app.getAccountStore(),
      sessionApiFor: (tokens, onStale) =>
        this.app.sessionApiForStoredTokens(tokens, onStale),
      observeQuota: (id, limits) => this.app.observePublicQuota(id, limits),
      markDepletedWithLocks: (id, bucket) =>
        this.app.markDepletedWithLocksPublic(id, bucket as QuotaBucketName),
      probeAccountQuota: (id) => this.app.probeAccountQuota(id),
      persistFreshVault: (id, fresh, tokens) =>
        this.app.persistFreshVault(id, fresh, tokens),
    });
    return this.sessionPool;
  }

  /**
   * Resolution point #1 (bucket routing): which account and client serve
   * THIS tier for THIS conversation? Affinity first — a bound
   * conversation never alternates accounts, even after pointer moves —
   * then the bucket pointer. First contact records the binding. Returns
   * null under account routing and single-account mode (the booted
   * client is the answer there).
   *
   * Internally the SSOT bucket-survivor pick (both consumers: the
   * wall-route migration and the pre-flight gate's wall-lookahead):
   * the fittest admissible holder for this bucket — round 0 admits
   * plain survivors, round 2-equivalent adds the locked-with-reserve
   * tier (shared round policy, plans.ts). Sorted by remaining, best
   * first; preferPrimaryWithin re-sorts the primary to the top when
   * it is within that window of the leader (balanced drain only).
   */
  private pickBucketSurvivor(
    accounts: AccountMeta[],
    tracker: QuotaTracker | null,
    opts: {
      excludeId: string | null;
      bucket: QuotaBucketName;
      round: number;
      /** Balanced drain only: when > 0, prefer the primary account
       * over the strict-remaining leader if its remaining is within
       * this many messages of the top. 0/off elsewhere. */
      preferPrimaryWithin?: number;
    },
  ): AccountMeta | undefined {
    const pool = accounts
      .filter((a) => a.id !== opts.excludeId && a.failover !== false)
      .filter((a) => {
        const snap = tracker?.snapshot(a.id)?.buckets[opts.bucket] ?? null;
        const locked = Boolean(tracker?.isBucketLocked(a.id, opts.bucket));
        // Escalation tiers must reach the lock decision: admission
        // WITHOUT admitLocked re-vetoed every locked candidate in
        // round 2. Floors stay hard in every tier; the lock alone is
        // the round policy's call (round >= 2 admits
        // locked-with-reserve).
        return (
          isBucketAdmissible(snap, {
            floor: a.floors?.[opts.bucket],
            locked,
            admitLocked: opts.round >= 2,
          }) &&
          isCandidateAdmissibleInRound({
            round: opts.round,
            locked,
            depleted: !snap || (snap.remaining ?? 0) <= 0,
            lockedWithReserve:
              locked && (snap?.remaining ?? 0) >= MIN_LOCKED_RESERVE,
          })
        );
      })
      .sort(
        (x, y) =>
          (tracker?.snapshot(y.id)?.buckets[opts.bucket]?.remaining ?? -1) -
          (tracker?.snapshot(x.id)?.buckets[opts.bucket]?.remaining ?? -1),
      );
    // Balanced-drain flavor: with preferPrimaryWithin > 0 the PRIMARY
    // wins outright whenever it sits no more than that many messages
    // below the TOP NON-PRIMARY (or below `reference`, typically the
    // bucket holder, when no other competitor exists) — "leaders in
    // the same range" route home instead of handing the pool between
    // near-equal secondaries (LU 1800 vs SE 1801 vs RA 1799 → RA).
    // Outside the window: strict-remaining order, unchanged.
    const remOf = (a: AccountMeta) =>
      tracker?.snapshot(a.id)?.buckets[opts.bucket]?.remaining ?? -1;
    const primary = pool.find((a) => a.primary === true);
    if (primary && opts.preferPrimaryWithin) {
      const topOther = pool
        .filter((a) => a.primary !== true)
        .reduce((m, a) => Math.max(m, remOf(a)), -Infinity);
      if (remOf(primary) >= topOther - opts.preferPrimaryWithin) return primary;
    }
    return pool[0];
  }

  private async resolveRequestAccount(
    tier: string,
    conversationId: string | null | undefined,
  ): Promise<RequestAccountResolution | null> {
    const config = safeConfig(() => getMultiAccountConfig(), null);
    if (!config?.enabled || config.routing !== "bucket") return null;
    try {
      const bucket = bucketForModelTier(tier) as QuotaBucketName;
      const state = await this.app.getServingState();
      const store = this.app.getAccountStore();
      const accounts = await store.list();
      const validIds = new Set(accounts.map((a) => a.id));

      // Affinity wins over pointers: the recorded slot survives
      // failovers on OTHER pools. A binding to a removed account
      // degrades to the pointer (lazy validation). A bound slot that
      // WALLED migrates once — the wall is the only migration trigger,
      // never a mere pointer move.
      const binding = lookupBinding(conversationId);
      const tracker = this.app.getQuotaTracker();
      let accountId =
        binding && validIds.has(binding[bucket])
          ? binding[bucket]
          : resolveServingAccount("bucket", bucket, state);

      // Sync the manifest pointer with the account that ACTUALLY
      // serves this request. Routing reality is binding-first, and the
      // persisted serving map never learns about bindings; without
      // this sync every UI surface (gallery, /v1/stats) collapses to
      // the derived activeId default. The migration commit above
      // already writes survivors explicitly; this catch-up covers the
      // binding-held case so derived state converges to served state.
      if (
        accountId &&
        state.serving[bucket] !== accountId &&
        validIds.has(accountId)
      ) {
        try {
          await store.activateServing(bucket, accountId);
        } catch {
          // best-effort convergence: serving continues regardless
        }
      }

      // Walled-check helper driven by the SSOT admission policy — the same
      // call the pre-flight gate uses — so the wall trigger fires on
      // exactly the states the pre-flight would refuse (floor-exhausted,
      // inside the floor margin window, or resume-locked). The
      // servable-based wall is not used here: it ignores the margin
      // window, so a near-floor holder would keep serving although the
      // pre-flight promised migration.
      const isWalled = (id: string, b: QuotaBucketName): boolean => {
        const meta = accounts.find((a) => a.id === id);
        const snap = tracker?.snapshot(id);
        return !isBucketAdmissible(snap?.buckets[b] ?? null, {
          floor: meta?.floors?.[b],
          locked: Boolean(tracker?.isBucketLocked(id, b)),
        });
      };

      if (accountId && validIds.has(accountId) && isWalled(accountId, bucket)) {
        // The pool's current holder is walled: pick the fittest
        // survivor for THIS bucket (mirror of the account-mode
        // failover walk, restricted to the bucket) and migrate the
        // binding — pointers move too so stateless traffic follows.
        //
        // Escalation via the shared round policy (plans.ts SSOT —
        // identical semantics in account mode): round 0 admits plain
        // survivors, round 2-equivalent adds the locked-with-reserve
        // tier (there is no near-floor trickle distinction per single
        // pool — the trickle flag applies to the account walk only).
        // Their locks are cleared at the commit below (the lock-first
        // floor wall would otherwise bounce the very next request away:
        // the stranding ping-pong).
        const pickSurvivor = (round: number) =>
          this.pickBucketSurvivor(accounts, tracker ?? null, {
            excludeId: accountId,
            bucket,
            round,
          });
        const survivor = pickSurvivor(0) ?? pickSurvivor(2);
        const from = accountId;
        if (survivor) {
          if (
            conversationId &&
            bucket !== "images" &&
            !tracker?.isBucketLocked(survivor.id, bucket)
          ) {
            migrateBinding(conversationId, bucket, survivor.id);
          }
          if (tracker?.isBucketLocked(survivor.id, bucket)) {
            // Admitted a locked-with-reserve candidate: disarm the
            // stale hysteresis so the lock-first serving wall does not
            // 429 the very next request back off this account.
            tracker.clearMessageResumeLocks(survivor.id);
          }
          await store.activateServing(bucket, survivor.id);
          accountId = survivor.id;
          getMetrics()?.accountFailoversTotal.inc({
            from,
            to: survivor.id,
            reason: `bucket-wall-${bucket}`,
          });
          logger.info(
            { bucket, from: binding?.[bucket], to: survivor.id },
            "Per-tier routing: bucket walled, serving pointer moved",
          );
        }
      }

      // Never-strand override for the conservative auto/max mapping:
      // max walled on EVERY account while lite is servable somewhere
      // routes to lite instead of 429 (the mapping exists to avoid
      // stranding quota, not to enforce it).
      if (bucket === "max" && accountId) {
        const walledEverywhere = accounts.every(
          (a) => !validIds.has(a.id) || isWalled(a.id, "max"),
        );
        if (walledEverywhere) {
          const liteFallback = accounts.find((a) =>
            isBucketServableForBox(
              tracker?.snapshot(a.id)?.buckets.lite ?? null,
              {
                floor: a.floors?.lite,
                locked: Boolean(tracker?.isBucketLocked(a.id, "lite")),
              },
            ),
          );
          if (liteFallback) accountId = liteFallback.id;
        }
      }

      if (!accountId || !validIds.has(accountId)) return null;

      // Home account rides the booted client (its session is live and
      // the conversation store/skills stay account-granular).
      const activeId = this.app.getActiveAccountId();
      let client: LumoClient | null;
      if (accountId === activeId) {
        client = this.app.getLumoClient();
      } else {
        client = await this.getOrCreateSessionPool().clientFor(accountId);
      }
      if (!client) return null;

      // Disarm the resume hysteresis when this bucket SERVES on the
      // escalated account — not only on survivor MIGRATION. Without
      // this, a locked-but-admitted holder that stays the best option
      // (everyone else floor-depleted/failed-over-off) serves forever
      // with the lock armed: the UI keeps showing "unlocks at 400"
      // while real max traffic flows, and the account walk still
      // treats the bucket as dead. The escalation decision IS the
      // proof the hysteresis is spent; serving on it completes the
      // policy (mirror of the survivor-commit clear at the wall route).
      if (tracker?.isBucketLocked(accountId, bucket)) {
        tracker.clearMessageResumeLocks(accountId);
      }

      // Record the binding on first contact for every message pool.
      if (conversationId) {
        // Re-read AFTER the possible activateServing above: the survivor
        // migration moved this bucket's pointer, and the cross-bucket
        // slots must reflect post-migration reality, not the pre-walk
        // snapshot.
        const freshState = await this.app.getServingState();
        const slots = {} as Record<MessageBucketName, string>;
        for (const b of MESSAGE_BUCKETS) {
          const effId = b === bucket ? accountId : null;
          slots[b] =
            effId ??
            resolveServingAccount("bucket", b, freshState) ??
            accountId;
        }
        bindConversation(conversationId, slots);
      }

      return {
        accountId,
        client,
        pacerLane: pacerLaneKey("bucket", accountId),
      };
    } catch (error) {
      logger.warn({ error, tier }, "Per-tier routing resolution failed");
      return null;
    }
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
      const accounts = await store.list();
      const config = safeConfig(() => getMultiAccountConfig(), null);
      const bucket = bucketForModelTier(tier);
      // Same resolution order as resolveRequestAccount: the affinity
      // binding wins over the pointer (a pinned conversation bills on
      // its BOUND account, not the pointer's holder); an invalid binding
      // (removed account) degrades to the pointer. Account routing and
      // single-account mode collapse to the active account's ledger.
      let currentId: string | null;
      if (config?.enabled && config.routing === "bucket") {
        const state = await this.app.getServingState();
        const validIds = new Set(accounts.map((a) => a.id));
        const binding = lookupBinding(conversationId);
        const bound = conversationId ? binding?.[bucket] : undefined;
        currentId =
          bound && validIds.has(bound)
            ? bound
            : resolveServingAccount("bucket", bucket, state);
      } else {
        currentId =
          this.app.getActiveAccountId() ?? (await store.getActiveAccountId());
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
      const bucketMode = config?.enabled && config.routing === "bucket";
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
        if (config.routing === "bucket")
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
        const accounts = await store.list();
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
        const sequential = config.strategy === "sequential";
        if (
          home &&
          home !== currentId &&
          homeRem !== null &&
          homeRem - myBest >= threshold &&
          !tracker?.isAnyBucketLocked(home) &&
          !homeRefreshing
        ) {
          // Sequential camps on an overflow account for whole quota
          // windows, so its ledger view of the primary can be very
          // stale: live-probe before committing, exactly like the
          // balanced target scan below. Balanced-default keeps its
          // historical no-probe commit (recently billed, freshly fed).
          if (sequential) {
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
          }
          if (!(await this.commitSwitch(currentId, home))) return;
          getMetrics()?.accountFailoversTotal.inc({
            from: currentId,
            to: home,
            reason: sequential ? "sequential-default" : "balanced-default",
          });
          logger.info(
            { accountId: home, homeRem },
            sequential
              ? "Sequential switch: default account recovered, routing traffic home"
              : "Balanced switch: default account is back above the threshold",
          );
          return;
        }
        // The opportunistic drain is balanced-only: sequential never
        // chases leads between secondary accounts.
        if (sequential) return;
        // Anti ping-pong (account mode): the active account has not
        // served MIN_BALANCE_HOLD_TURNS since it took over — hold.
        const servedAcc = this.balanceServedBy.get("__account");
        if (
          !servedAcc ||
          servedAcc.id !== currentId ||
          servedAcc.served < APIServer.MIN_BALANCE_HOLD_TURNS
        ) {
          return;
        }
        const target = accounts
          .filter(
            (a) =>
              a.id !== currentId &&
              a.failover !== false &&
              !tracker?.isAnyBucketLocked(a.id),
          )
          .map((a) => {
            const snap = tracker ? tracker.snapshot(a.id) : null;
            const rem = bestMessageRemaining({
              max: snap?.buckets.max?.remaining ?? null,
              lite: snap?.buckets.lite?.remaining ?? null,
            });
            // Same trickle rule as the wall route: only a NEAR-FLOOR
            // recovering bucket is protected from interruption. A
            // far-above-floor "refreshing" bucket is just full — it
            // is the drain's best candidate, not something to skip.
            const recoveringNearFloor = anyMessageBucketNearFloorTrickle(
              snap?.buckets,
              a.floors,
            );
            return { id: a.id, rem, recoveringNearFloor };
          })
          .filter(
            (
              c,
            ): c is { id: string; rem: number; recoveringNearFloor: boolean } =>
              c.rem !== null && c.rem - myBest >= threshold,
          )
          .sort((x, y) => y.rem - x.rem)[0];
        if (!target || target.recoveringNearFloor) return;
        // Live probe before committing: a stale ledger entry must not
        // bounce the session onto a drained account. The write gate
        // mirrors the wall route — the target must hold floor +
        // UPSTREAM_WRITE_MARGIN on a bucket, or the switch would land
        // straight in Proton's post-wall refusal zone.
        const live = await this.app.probeAccountQuota(target.id);
        const targetMeta = accounts.find((a) => a.id === target.id);
        if (
          !isAccountWritableNow(
            { max: live?.max, lite: live?.lite },
            { floors: targetMeta?.floors },
          )
        ) {
          logger.info(
            { accountId: target.id, live },
            "Balanced switch aborted: live probe below the write gate",
          );
          return;
        }
        const liveRem = bestMessageRemaining({
          max: live?.max,
          lite: live?.lite ?? null,
        });
        if (liveRem === null || liveRem - myBest < threshold) {
          logger.info(
            { accountId: target.id, liveRem, myBest },
            "Balanced switch aborted: live probe below threshold",
          );
          return;
        }
        if (!(await this.commitSwitch(currentId, target.id))) return;
        getMetrics()?.accountFailoversTotal.inc({
          from: currentId,
          to: target.id,
          reason: "balanced",
        });
        logger.info(
          { from: currentId, to: target.id, lead: liveRem - myBest },
          "Balanced strategy: switched active account",
        );
      } catch (error) {
        logger.warn({ error }, "Balanced rebalance check failed");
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
    const store = this.app.getAccountStore();
    const accounts = await store.list();
    const tracker = this.app.getQuotaTracker();
    const state = await this.app.getServingState();
    const home = accounts.find((a) => a.primary) ?? null;
    if (accounts.length < 2 || !this.queue.idle()) return;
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
    const sequential = config.strategy === "sequential";
    for (const bucket of MESSAGE_BUCKETS) {
      const holder = resolveServingAccount("bucket", bucket, state);
      if (!holder) continue;
      const holderRem =
        tracker?.snapshot(holder)?.buckets[bucket]?.remaining ?? null;
      if (holderRem === null) continue;

      if (sequential) {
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
      // Anti ping-pong: the current holder has not served the minimum
      // turn count yet (a pointer that just moved — by a drain OR a
      // wall — starts at 0). The threshold lead alone must not
      // re-certify a swap every turn-end on near-equal pools.
      const served = this.balanceServedBy.get(bucket);
      if (
        !served ||
        served.id !== holder ||
        served.served < APIServer.MIN_BALANCE_HOLD_TURNS
      ) {
        continue;
      }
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
      // Switch-worthy? A full fuzzed-threshold lead over the holder —
      // with ONE bounded exception: the DEFAULT within one window of
      // the holder (a near-tie with home) takes the pool home. The
      // window < threshold gap is the anti-flap hysteresis: away from
      // home a switch always needs the full threshold (40-60), toward
      // home only the small window (20-30), so there is a dead band
      // in between where the pointer simply stays put. The old primary
      // exception (topRem >= holderRem - threshold) had NO dead band —
      // it admitted the lead-0/5/6 hops.
      if (leader.id !== holder && topRem - holderRem < threshold) {
        const homeNearTie =
          leader.primary === true &&
          Math.abs(topRem - holderRem) <= preferWindow;
        if (!homeNearTie) continue;
      }
      const target = leader.id === holder ? null : leader;
      if (!target) continue;
      await store.activateServing(bucket, target.id);
      // Deliberate drain switch: carry bound conversations over so the
      // binding-first resolver cannot snap the pool straight back to
      // the drained holder (and the manifest catch-up with it) — one
      // hop per conversation, then it stays put until the next wall.
      migrateBindingsFor(bucket, holder, target.id);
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
  private async serveAccountManually(
    id: string,
    buckets: ("max" | "lite")[],
  ): Promise<void> {
    const store = this.app.getAccountStore();
    const accounts = await store.list();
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
    const config = safeConfig(() => getMultiAccountConfig(), null);
    if (!config || !config.enabled || !config.failoverOnQuota) return null;
    // Bucket walls are handled per pool in resolveRequestAccount, which
    // re-points the affected bucket's pointer on the next resolution. A
    // whole-account swap here would re-boot the session (applyVaultAuth,
    // store dispose) and drag every other pool's implicit pointer along.
    if (config.routing === "bucket") return null;
    try {
      const store = this.app.getAccountStore();
      const accounts = await store.list();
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
      //            least MIN_LOCKED_RESERVE). A locked bucket waiting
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
            lockedWithReserve: locked && (best ?? 0) >= MIN_LOCKED_RESERVE,
          });
          // Balanced pick basis: max preferred, lite as fallback.
          return { id: a.id, depleted: !admitted, remaining: best };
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
      if (tracker?.isAnyBucketLocked(nextId)) {
        tracker.clearMessageResumeLocks(nextId);
      }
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

/**
 * Hot-reload config.yaml on disk changes (editor, another instance writing
 * through a symlink). Invalid content keeps the running config; port/apiKey
 * only apply after restart.
 */
function watchConfigForReload(onReloaded?: () => void): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    watch(getConfigPath(), () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        try {
          const before = getServerConfig();
          const doc = parseDocument(readFileSync(getConfigPath(), "utf8"));
          if (doc.errors.length > 0) throw new Error(doc.errors[0].message);
          parseServerUserConfig((doc.toJS() ?? {}) as Record<string, unknown>);
          reloadConfig();
          const after = getServerConfig();
          logger.info("config.yaml changed — hot-reloaded");
          if (before.port !== after.port)
            logger.warn("server.port changed — needs restart");
          if (before.apiKey !== after.apiKey)
            logger.warn("server.apiKey changed — needs restart");
          onReloaded?.();
        } catch (err) {
          logger.warn(
            { err },
            "config.yaml changed but invalid — keeping current config",
          );
        }
      }, 250);
    });
  } catch (err) {
    logger.debug({ err }, "config.yaml not watchable");
  }
}

/** Docker/k8s restart the PID. Local `tsx watch` only restarts on file changes. */
function restartAfterConfigSave(
  httpServer?: Server,
  plainApiServer?: Server,
): void {
  logger.info("Restart triggered — shutting down...");
  try {
    plainApiServer?.closeAllConnections();
  } catch {
    /* pre-18.2 Node */
  }
  plainApiServer?.close();
  if (isContainerEnv()) {
    process.exit(0);
  }
  if (parentIsTsxWatch()) {
    try {
      const entry = process.argv[1];
      if (entry) utimesSync(entry, new Date(), new Date());
      logger.info("Poked tsx watch — waiting for restart");
    } catch (err) {
      logger.warn({ err }, "Could not poke tsx watch, respawning");
      respawnSelf();
    }
    process.exit(0);
  }
  logger.info("Not in Docker/tsx-watch — respawning self");
  if (!httpServer) {
    respawnSelf();
    process.exit(0);
  }
  let respawned = false;
  const respawn = (): void => {
    if (respawned) return;
    respawned = true;
    respawnSelf();
    process.exit(0);
  };
  try {
    httpServer.closeAllConnections();
  } catch {
    /* pre-18.2 Node */
  }
  httpServer.close(respawn);
  setTimeout(respawn, 2000).unref();
}

/** Stop the server for good: unlike restartAfterConfigSave this never
 * respawns. A supervisor (Docker restart policy) may still recreate the
 * container; a hand-started process simply ends — no orphaned workers. */
function gracefulShutdown(httpServer?: Server, plainApiServer?: Server): void {
  logger.info("Shutting down for good — no respawn");
  stopSkillRuntime();
  try {
    plainApiServer?.closeAllConnections();
  } catch {
    /* pre-18.2 Node */
  }
  plainApiServer?.close();
  let exited = false;
  const exit = (): void => {
    if (exited) return;
    exited = true;
    process.exit(0);
  };
  try {
    httpServer?.closeAllConnections();
  } catch {
    /* pre-18.2 Node */
  }
  httpServer?.close(exit);
  setTimeout(exit, 2000).unref();
}

function parentIsTsxWatch(): boolean {
  try {
    const cmd = readFileSync(`/proc/${process.ppid}/cmdline`, "utf8");
    return cmd.includes("tsx") && cmd.includes("watch");
  } catch {
    return false;
  }
}

function respawnSelf(): void {
  const args = [
    ...process.execArgv,
    ...process.argv.slice(1).filter((arg) => arg !== "watch"),
  ];
  const spawnDirect = (): void => {
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: "inherit",
      env: process.env,
    });
    child.unref();
  };

  // tsx dev runs from src/ — nothing to rebuild, respawn as-is.
  const runFromDist = /(?:^|[\\/])dist[\\/]/.test(process.argv[1] ?? "");
  if (!runFromDist) {
    spawnDirect();
    return;
  }

  // rsync-style deploys sync src/ but not dist/: without this chain the
  // restart button keeps serving the previous build.
  const pre: string[] = [];
  if (isInstallStale(PROJECT_ROOT))
    pre.push("npm install --no-audit --no-fund");
  if (isBuildStale(PROJECT_ROOT)) pre.push("npm run build");
  if (pre.length === 0) {
    spawnDirect();
    return;
  }

  logger.info(
    { steps: pre },
    "Source changed since the last build — rebuilding before respawn",
  );
  const command = [
    ...pre,
    `exec ${[process.execPath, ...args].map(shellQuote).join(" ")}`,
  ].join(" && ");
  try {
    const child = spawn("/bin/sh", ["-c", command], {
      detached: true,
      stdio: "inherit",
      cwd: PROJECT_ROOT,
      env: process.env,
    });
    child.unref();
  } catch (err) {
    logger.warn({ err }, "Chained respawn failed — starting without rebuild");
    spawnDirect();
  }
}

function shellQuote(arg: string): string {
  return /^[\w./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}
