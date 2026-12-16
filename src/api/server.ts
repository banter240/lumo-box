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
import { isLoopbackHostname } from "./access.js";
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
import { setupApiErrorHandler } from "./error-handler.js";
import { createHealthRouter } from "./routes/health.js";
import { createModelsRouter } from "./routes/models.js";
import { createChatCompletionsRouter } from "./routes/chat-completions/index.js";
import { createResponsesRouter } from "./routes/responses/index.js";
import { createImagesRouter } from "./routes/images.js";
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
} from "../auth/accounts/index.js";
import { readManifest } from "../auth/accounts/manifest.js";
import { EVT_ACCOUNT_SWITCHED } from "../webapp/bridge-constants.js";
import type { ScheduleRunner } from "../schedules/coordinator.js";
import type { StoredSchedule } from "../schedules/types.js";
import { setGitRestartHook, startUpdateChecker } from "../app/updates.js";
import { EndpointDependencies } from "./types.js";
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

  constructor(private app: Application) {
    this.expressApp = express();
    const metricsConfig = getMetricsConfig();
    if (metricsConfig.enabled) {
      this.metrics = initMetrics(metricsConfig);
    }
    this.skillRuntime = getSkillRuntime({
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
      // Multi-account skill-cache scope (exact legacy "vault" when off).
      activeAccountId: () => this.activeSkillAccountId(),
    });
    this.deps = this.buildDependencies();
    this.app.setOnSessionInvalid(() => {
      this.refreshAuthBindings();
      logger.warn("Session invalidated; waiting for /auth re-login");
    });
    this.setupMiddleware();
    this.setupRoutes();
  }

  refreshAuthBindings(): void {
    this.skillRuntime.refresh({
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
      // Multi-account skill-cache scope (exact legacy "vault" when off).
      activeAccountId: () => this.activeSkillAccountId(),
    });
    Object.assign(this.deps, this.buildDependencies());
    // Post-login skill sync must not wait for the next interval tick
    // (cold-start race observed on live slots: the catalogue stayed empty
    // for up to syncIntervalSec after login, so early requests saw no
    // skills). Fire-and-forget: syncOnce dedupes concurrent runs and the
    // interval loop reconciles anything missed.
    void this.skillRuntime.sync.syncOnce().catch(() => {});
  }

  private setupMiddleware(): void {
    // Proxied webapp requests must keep their raw body stream; both parsers
    // are skipped for those paths (checked live, so toggling config.yaml
    // applies on hot-reload).
    const skipForWebapp =
      (parser: express.RequestHandler): express.RequestHandler =>
      (req, res, next) => {
        if (isWebappRequestPath(req.path)) return next();
        parser(req, res, next);
      };
    this.expressApp.use(setupBoxHeadersMiddleware());
    // Header-only rejection before the parsers buffer anything (audit F10).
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
  /** Skill-cache account scope: active multi-account id, or undefined so
   * accountFor() falls back to the exact legacy "vault" scope. */
  private activeSkillAccountId(): string | undefined {
    try {
      return getMultiAccountConfig().enabled
        ? (this.app.getActiveAccountId() ?? undefined)
        : undefined;
    } catch {
      return undefined;
    }
  }

  private listBridgeAccounts():
    { id: string; label: string; isActive: boolean }[] | undefined {
    try {
      if (!getMultiAccountConfig().enabled) return undefined;
    } catch {
      return undefined;
    }
    const activeId = this.app.getActiveAccountId();
    return (
      readManifest(this.app.getAccountStore().manifestPath())?.accounts.map(
        (a) => ({
          id: a.id,
          label: a.label,
          isActive: a.id === activeId,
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
        // Multi-account: /auth and /v1 twins delegate store + session
        // ownership here (AccountStore + Application live behind the app).
        onAccountActivated: async (id) => {
          await this.app.getAccountStore().activate(id);
          await this.app.applyVaultAuth(id);
          this.refreshAuthBindings();
        },
        onAccountRemoved: async (id) => {
          const next = id ? await this.app.removeAccount(id) : null;
          this.refreshAuthBindings();
          return next;
        },
        listAccounts: async () => ({
          accounts: await this.app.getAccountStore().list(),
          // In-memory id first; when it is unset (server booted before the
          // multi-account flip, session still legacy), the manifest is the
          // persisted truth: whatever activeId it records IS the session
          // that is serving requests — the legacy vault and the migrated
          // slot hold the same tokens. That way /auth shows the Active
          // pill right after the config flip, no restart required.
          activeId:
            this.app.getActiveAccountId() ??
            (await this.app.getAccountStore().getActiveAccountId()),
        }),
        onAccountRenamed: async (id, label) =>
          this.app.getAccountStore().renameAccount(id, label),
        onAccountReordered: async (id, delta) =>
          this.app.getAccountStore().reorderAccount(id, delta),
        accountQuota: (id, plan) =>
          this.app.getQuotaTracker()?.snapshot(id, plan) ?? null,
        /** Declared plan per account (manifest) feeds the percent math. */
        declaredPlans: async () => {
          const accounts = await this.app.getAccountStore().list();
          const plans: Record<
            string,
            "free" | "basic" | "plus" | "ultra" | "visionary" | undefined
          > = {};
          for (const a of accounts) plans[a.id] = a.plan;
          return plans;
        },
        setAccountPlan: async (id, plan) => {
          await this.app.getAccountStore().setAccountPlan(id, plan);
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
      try {
        if (!getWebappConfig().schedules.enabled) return undefined;
      } catch {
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
        isAuthenticated: () => this.app.isAuthenticated(),
        protonApi: () => {
          const provider = this.app.getAuthManager()?.getProvider();
          return provider?.isValid() ? provider.createApi() : undefined;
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
        // Skill executor shares the bridge's approval gate + webapp prompts.
        onRegistry: (accessor) => {
          this.bridgeRegistry = accessor;
        },
        // Multi-account: fan the account-switch event out to webapp tabs,
        // back the nav-rail switcher, and keep the skill cache bound to
        // the active account slot.
        onBroadcast: (broadcaster) => {
          setAccountSwitchBroadcaster((accountId) =>
            broadcaster(EVT_ACCOUNT_SWITCHED, { accountId }),
          );
        },
        listAccounts: () => this.listBridgeAccounts(),
        activateAccount: async (id) => {
          await this.app.getAccountStore().activate(id);
          await this.app.applyVaultAuth(id);
          this.refreshAuthBindings();
          broadcastAccountSwitched(id);
        },
        skillAccountId: () => this.activeSkillAccountId(),
        // SSOT: one SkillCache for bridge AND runtime. The bridge
        // materializes bundles pushed by the web app (skill_sync_bundle);
        // the API runtime serves the catalogue and executes scripts. Two
        // instances on the same root kept diverging: the web app synced
        // into "its" cache while the runtime inventory stayed empty and
        // execution missed the bundles (physisch da, logisch unsichtbar).
        skillCache: this.skillRuntime.cache,
        ...(scheduleRunner
          ? {
              scheduleRunner,
              maxConcurrency: getWebappConfig().schedules.maxConcurrency,
            }
          : {}),
      }),
    );

    // Always mounted: the router self-guards on the live webapp.enabled
    // value (hot-reload activation must make /auto reachable without a
    // server restart; a disabled webapp just redirects to /start harmlessly).
    this.expressApp.use(
      "/webapp-signin",
      createWebappSigninRouter(() => {
        const manager = this.app.getAuthManager();
        const provider = manager?.getProvider();
        if (!provider || !provider.isValid()) return undefined;
        const keyPassword = provider.getKeyPassword();
        if (!keyPassword) return undefined;
        return { api: provider.createApi(), keyPassword };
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
    // the harvested tokens already landed in that account's slot (forkTokens
    // routes through AccountStore). The user's invariant is "whatever the
    // webapp is signed in as IS the active account", so activate it here.
    // No-op when it already IS active; broadcasts only on a real change so
    // other tabs converge without a redemption loop (each tab lands on the
    // SAME account as the server, so the next harvest cannot differ).
    setHarvestedAccountHook(async (rawHarvestedId) => {
      if (!this.app.isAuthenticated()) return;
      // Slot ids are sanitized on write; compare/activate against the
      // sanitized form so an exotic id cannot slip past the equality check.
      const harvestedId = sanitizeAccountId(rawHarvestedId);
      if (this.app.getActiveAccountId() === harvestedId) return;
      try {
        await this.app.getAccountStore().activate(harvestedId);
        await this.app.applyVaultAuth(harvestedId);
        this.refreshAuthBindings();
        broadcastAccountSwitched(harvestedId);
        logger.info(
          { accountId: harvestedId },
          "webapp login followed: activated the harvested account",
        );
      } catch (error) {
        // Unknown account id (e.g. webapp harvest raced a removal): keep
        // the current session; the login stays stored in its slot.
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
      // Server-executed skill runtime: built once; sync start/stop is
      // config-driven inside start()/stop(), the cache re-activates on
      // refreshAuthBindings through refresh().
      skillRuntime: this.skillRuntime,
      // Quota failover: only wired when multi-account is on, so disabled
      // servers never enter the failover path at all.
      ...(this.multiAccountEnabledSafe()
        ? { accountFailover: () => this.attemptQuotaFailover() }
        : {}),
    };
  }

  private multiAccountEnabledSafe(): boolean {
    try {
      return getMultiAccountConfig().enabled;
    } catch {
      return false;
    }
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
    let config;
    try {
      config = getMultiAccountConfig();
      if (!config.enabled || !config.failoverOnQuota) return null;
    } catch {
      return null;
    }
    try {
      const store = this.app.getAccountStore();
      const accounts = await store.list();
      const currentId = this.app.getActiveAccountId();
      const tracker = this.app.getQuotaTracker();
      // Candidates from the live ledger: skip accounts whose max OR lite
      // bucket is known-depleted — the billed bucket varies by request
      // (tier-aware would need the bucket threaded through the route
      // deps; skipping on EITHER death is the conservative choice).
      const candidates = accounts.map((a) => {
        const snap = tracker ? tracker.snapshot(a.id) : null;
        const dead =
          snap?.buckets.max.remaining === 0 ||
          snap?.buckets.lite.remaining === 0;
        return { id: a.id, depleted: Boolean(dead) };
      });
      const nextId = decideFailover(true, {
        config,
        accounts,
        currentId,
        candidates,
      });
      if (!nextId) {
        // Nowhere to switch: every stored account is depleted (or single).
        // Start the human-paced re-probe hunt so the box notices recovery
        // without hammering Proton; the hunt stands down on first hit.
        this.app
          .getQuotaReprobeScanner()
          ?.startHunt("all accounts depleted after failover attempt");
        return null;
      }
      await store.activate(nextId);
      await this.app.applyVaultAuth(nextId);
      this.refreshAuthBindings();
      broadcastAccountSwitched(nextId);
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
          // (timer guard) and reads skills.enabled/syncIntervalSec fresh, so
          // re-arming here turns the sync on when it was off at boot (the
          // trap: box starts skills-disabled, the user flips the flag via
          // the config editor afterwards — the runtime never re-checked).
          // stop() first also re-reads the interval after a change; cache
          // lifetimes follow the account via activate (no-op if unchanged).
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
 * generate/load a self-signed cert pair next to the config (SANs =
 * loopbacks + the configured host) so the web app gets a secure context
 * on every device. WebCrypto (the app's browser-side encryption) only
 * exists in secure contexts — see src/api/tls-cert.ts.
 *
 * auto (default) enables TLS only when the listen host is reachable from
 * other machines: a LAN/Docker box serves https, a loopback-only box
 * stays plain http so local CLI/API tooling keeps talking http://localhost.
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

  // rsync-style deploys sync src/ but not dist/. Without this chain the
  // restart button would happily restart the previous build forever.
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
