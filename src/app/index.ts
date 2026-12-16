/**
 * Application - Shared initialization layer for CLI and API
 *
 * Handles authentication, persistence, and client setup once,
 * providing a unified context for both CLI and API modes.
 */

import { existsSync, readFileSync } from "fs";
import { join } from "path";
import {
  getConversationsConfig,
  authConfig,
  getMultiAccountConfig,
  mockConfig,
} from "./config.js";
import { logger } from "./logger.js";
import { resolveDataPath } from "./paths.js";
import { LumoClient } from "../lumo-client/index.js";
import {
  createAuthProvider,
  AuthManager,
  deleteTokenCache,
  isPermanentRefreshFailure,
  refreshWithRefreshToken,
  SESSION_EXPIRED_NOTICE,
  AuthProvider,
  type ProtonApi,
} from "../auth/index.js";
import {
  AccountStore,
  accountIdFromTokens,
  accountStorePaths,
  readManifest,
} from "../auth/accounts/index.js";
import { readVault } from "../auth/vault/index.js";
import {
  getConversationStore,
  getFallbackStore,
  setConversationStore,
  type ConversationStore,
  initializeSync,
  initializeConversationStore,
  disposeConversationStore,
  FallbackStore,
} from "../conversations/index.js";
import { createMockProtonApi } from "../mock/mock-api.js";
import {
  QuotaTracker,
  type QuotaBucketName,
} from "../auth/accounts/quota-tracker.js";
import {
  QuotaReprobeScanner,
  type ProbeAccount,
} from "../auth/accounts/quota-reprobe.js";
import { installFetchAdapter } from "../shims/fetch-adapter.js";
import { suppressFullApiErrors } from "../shims/console.js";

/** readManifest, but a broken/unreadable manifest degrades to null
 * instead of throwing — the boot treats it as "no manifest" and falls
 * back to the legacy vault path. */
function safeReadManifest(manifestPath: string) {
  try {
    return readManifest(manifestPath);
  } catch {
    return null;
  }
}

/** Reserved ledger pseudo-id for single-account mode (multiAccount off): no
 * manifest entry exists there, so quota observations park under this key and
 * the signed-in card reads them back. Never collides with real account ids
 * (those start with "x-"). */
const SINGLE_ACCOUNT_QUOTA_ID = "active-single";

/** Narrow an unknown entitlements payload member to a readable list;
 * tolerant of shapes we have not seen yet (arrays, single objects,
 * nested wrappers). */
function asEntitlementList(value: unknown): {
  Name: string;
  Type?: string;
  Quantity?: number;
  Scope?: string;
}[] {
  if (Array.isArray(value)) return value as never;
  if (value && typeof value === "object") return [value as never];
  return [];
}

export function isRecoverableAuthError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  // Vault / session errors that mean "needs re-login" rather than fatal crash
  return /Vault not found|No secure key storage|Cannot generate vault key|Failed to decrypt vault|Vault key file |Invalid vault key|Key file exists but is invalid|is a directory|Token file missing|wrong key or corrupted|Run: lumo_box auth|Token refresh failed|No refresh token available|No access token in refresh response/i.test(
    msg,
  );
}

export class Application {
  private lumoClient?: LumoClient;
  private authProvider?: AuthProvider;
  private authManager?: AuthManager;
  private protonApi?: ProtonApi;
  private uid?: string;
  private syncInitialized = false;
  private cleanupFetchAdapter?: () => void;
  private onSessionInvalidCb?: () => void;
  private sessionNotice: string | null = null;
  private activeAccountId?: string | null = null;
  private pendingAccountId?: string;
  private inactiveRefreshTimer?: NodeJS.Timeout;
  private accountStore?: AccountStore;
  private quotaTracker?: QuotaTracker;
  private reprobeScanner?: QuotaReprobeScanner;

  /** Active multi-account id (null when disabled / unauthenticated). */
  getActiveAccountId(): string | null {
    return this.activeAccountId ?? null;
  }

  /** The shared AccountStore (multi-account; unused when disabled). */
  getAccountStore(): AccountStore {
    return this.multiAccountStore();
  }

  /** Live quota per account (fed by every completion + re-probe). */
  getQuotaTracker(): QuotaTracker | undefined {
    return this.quotaTracker;
  }

  getQuotaReprobeScanner(): QuotaReprobeScanner | undefined {
    return this.reprobeScanner;
  }

  private multiAccountStore(): AccountStore {
    if (!this.accountStore) {
      // maxAccounts caps ADDING; the store machinery itself works in both
      // modes (single-account = the multi path with a roster of one — the
      // seed/explorer rely on list()/setAccountPlan() there too).
      this.accountStore = new AccountStore(
        Math.max(getMultiAccountConfig().maxAccounts, 1),
      );
    }
    return this.accountStore;
  }

  /**
   * Create and initialize the application
   */
  static async create(
    options: { allowMissingVault?: boolean } = {},
  ): Promise<Application> {
    const app = new Application();
    if (mockConfig.enabled) {
      await app.initializeMock();
      return app;
    }
    if (!options.allowMissingVault) {
      await app.bootAuthenticated();
      return app;
    }
    if (!app.vaultExists()) {
      app.initializeUnauthenticated(
        "No auth vault. Open /auth in a browser to log in.",
      );
      return app;
    }
    try {
      await app.bootAuthenticated();
    } catch (error) {
      if (!isRecoverableAuthError(error)) throw error;
      const refreshDead =
        isPermanentRefreshFailure(error) ||
        /Token refresh failed|No refresh token available|No access token in refresh/i.test(
          error instanceof Error ? error.message : String(error),
        );
      if (refreshDead) {
        try {
          await deleteTokenCache(resolveDataPath(authConfig.vault.path));
        } catch {
          /* still wait for /auth */
        }
        app.sessionNotice = SESSION_EXPIRED_NOTICE;
        app.initializeUnauthenticated(SESSION_EXPIRED_NOTICE);
      } else {
        app.initializeUnauthenticated(
          "Auth vault is unusable (missing key or cannot decrypt). Open /auth to log in again.",
        );
      }
      logger.warn({ error }, "Skipped broken vault; waiting for /auth");
    }
    return app;
  }

  private vaultExists(): boolean {
    if (getMultiAccountConfig().enabled) {
      const store = this.multiAccountStore();
      // vaultExists is sync by contract; probe the manifest on disk
      // without triggering the async migration (bootAuthenticated runs
      // it and converts errors into the recoverable-unauthenticated path).
      const manifest = safeReadManifest(store.manifestPath());
      if (manifest?.activeId) {
        return existsSync(store.vaultPathFor(manifest.activeId));
      }
      return existsSync(resolveDataPath(authConfig.vault.path));
    }
    // multiAccount off, but a manifest from its enabled days may still
    // point at a valid slot (migration moved the legacy vault there).
    // initializeAuth adopts that slot read-only, so the existence probe
    // must count it too — otherwise the boot drops a healthy session.
    const manifest = safeReadManifest(accountStorePaths().manifestPath);
    if (manifest?.activeId) {
      return existsSync(
        join(accountStorePaths().accountsDir, manifest.activeId, "vault.enc"),
      );
    }
    return existsSync(resolveDataPath(authConfig.vault.path));
  }

  private initializeUnauthenticated(reason: string): void {
    setConversationStore(getFallbackStore());
    logger.warn(reason);
  }

  private dropSession(): void {
    // Kill the conversation store's background machinery BEFORE the
    // fetch adapter flips to the next account: a live store would
    // otherwise keep pushing/pulling account A's chats through account
    // B's session (globalThis.fetch is process-global). Local archives
    // survive; the next boot re-initializes for the active account.
    disposeConversationStore();
    this.authManager?.destroy();
    this.stopInactiveRefreshLoop();
    this.cleanupFetchAdapter?.();
    this.cleanupFetchAdapter = undefined;
    this.authManager = undefined;
    this.authProvider = undefined;
    this.protonApi = undefined;
    this.lumoClient = undefined;
    this.uid = undefined;
    this.syncInitialized = false;
    this.activeAccountId = null;
  }

  private async bootAuthenticated(): Promise<void> {
    await this.initializeAuth();
    await this.initializeStore();
    await this.initializeSync();
  }

  isAuthenticated(): boolean {
    if (mockConfig.enabled && this.lumoClient) return true;
    return !!this.authManager && !!this.lumoClient;
  }

  /**
   * Drop the in-memory session after /auth logout or a dead refresh token.
   * Vault is already deleted by logout / AuthManager.invalidateSession.
   */
  clearAuth(reason?: string): void {
    if (reason) this.sessionNotice = reason;
    this.dropSession();
    this.initializeUnauthenticated(
      reason || "Signed out. Open /auth to log in again.",
    );
  }

  getSessionNotice(): string | null {
    return this.sessionNotice;
  }

  /**
   * Load a vault written by /auth or `lumo_box auth` without restarting.
   * With multi-account, an explicit accountId boots THAT slot; without
   * one the manifest's activeId decides.
   */
  async applyVaultAuth(accountId?: string): Promise<void> {
    this.dropSession();
    this.pendingAccountId = accountId;
    await this.bootAuthenticated();
    this.sessionNotice = null;
  }

  /**
   * Remove a stored account: revoke its remote Proton session (best-effort,
   * from its own stored tokens), delete its vault slot + manifest entry,
   * then boot the next remaining account or clear auth. Returns the new
   * active id (null when the roster is now empty). The REMOVED account's
   * remote revoke needs its own tokens: it is not (or no longer) the
   * booted session, so the shared API cannot reach Proton on its behalf.
   */
  async removeAccount(id: string): Promise<string | null> {
    const store = this.multiAccountStore();
    const tokens = await store.readVaultFor(id);
    if (tokens) {
      try {
        const { revokeSession } = await import("../auth/logout.js");
        const { createProtonApi } = await import("../auth/api-factory.js");
        await revokeSession(
          createProtonApi({ uid: tokens.uid, accessToken: tokens.accessToken }),
        );
      } catch (error) {
        // Token may already be dead; removal proceeds regardless.
        logger.warn(
          { error, accountId: id },
          "Remote session revoke failed during account removal",
        );
      }
    }
    const wasActive = this.activeAccountId === id;
    await store.deleteAccount(id);
    const next = await store.getActiveAccountId();
    if (wasActive) {
      if (next) {
        await this.applyVaultAuth(next);
      } else {
        this.clearAuth("Account removed. Log in again to use Lumo.");
      }
    }
    return next;
  }

  /** Set callback for when session becomes invalid (called from APIServer) */
  setOnSessionInvalid(cb: () => void): void {
    this.onSessionInvalidCb = cb;
  }

  /**
   * Initialize mock mode - bypass auth, use simulated API responses
   */
  private async initializeMock(): Promise<void> {
    const conversationsConfig = getConversationsConfig();

    if (!conversationsConfig.useFallbackStore) {
      // Use primary store with fake-indexeddb
      const { initializeMockStore } = await import("../mock/mock-store.js");
      const result = await initializeMockStore();
      setConversationStore(result.conversationStore);
    } else {
      // Use fallback in-memory store
      setConversationStore(getFallbackStore());
    }

    this.protonApi = createMockProtonApi(mockConfig.scenario);
    this.lumoClient = new LumoClient(this.protonApi, {
      enableEncryption: false,
    });

    logger.info(
      {
        scenario: mockConfig.scenario,
        useFallbackStore: conversationsConfig.useFallbackStore,
      },
      "Mock mode active - auth and sync bypassed",
    );
  }

  /**
   * Initialize authentication using AuthManager with auto-refresh.
   * With multi-account, the provider is built from the active account's
   * vault slot (legacy vault is still read when no manifest exists —
   * sign-in writes land there only when multiAccount is disabled).
   */
  private async initializeAuth(): Promise<void> {
    const multiAccount = getMultiAccountConfig();
    let vaultPath = resolveDataPath(authConfig.vault.path);
    let tokens;

    if (multiAccount.enabled) {
      const store = this.multiAccountStore();
      const targetId =
        this.pendingAccountId ?? (await store.getActiveAccountId());
      this.pendingAccountId = undefined;
      if (targetId) {
        tokens = await store.readVaultFor(targetId);
        vaultPath = store.vaultPathFor(targetId);
        this.activeAccountId = targetId;
      }
    } else {
      // Single-account mode (multiAccount off): the AccountStore is the
      // source of truth — sign-ins write slots (forkTokens runs the store
      // for BOTH modes now), so the manifest's active entry IS the login.
      // Reading it through the store (instead of hand-rolling the path)
      // also runs the legacy migration on the first boot after the flip:
      // an old install's vault file moves into its slot once, then no
      // legacy file is ever read or written again.
      const store = this.multiAccountStore();
      const targetId =
        this.pendingAccountId ?? (await store.getActiveAccountId());
      this.pendingAccountId = undefined;
      if (targetId) {
        tokens = await store.readVaultFor(targetId);
        vaultPath = store.vaultPathFor(targetId);
        // The quota hooks and the /auth card observe under THIS id when
        // the manifest knows it; only truly legacy-less installs fall
        // back to the reserved pseudo-id.
        this.activeAccountId = targetId;
      }
    }

    this.authProvider = tokens
      ? await AuthProvider.createFromTokens(tokens, vaultPath)
      : await createAuthProvider();

    // Create AuthManager with auto-refresh configuration
    const autoRefreshConfig = authConfig.autoRefresh;

    this.authManager = new AuthManager({
      provider: this.authProvider,
      vaultPath,
      autoRefresh: {
        enabled: autoRefreshConfig.enabled,
        intervalHours: autoRefreshConfig.intervalHours,
        onError: autoRefreshConfig.onError,
      },
      onSessionInvalid: (reason?: string) => {
        this.clearAuth(reason ?? SESSION_EXPIRED_NOTICE);
        this.onSessionInvalidCb?.();
      },
    });

    // Create API with 401 refresh handling
    this.protonApi = this.authManager.createApi();
    this.uid = this.authProvider.getUid();
    this.lumoClient = new LumoClient(this.protonApi, {
      // Quota sensors: every completion reports all-bucket remaining_limits
      // (feeds the ledger + roster UI); a quota-dead request marks the
      // billed bucket depleted and kicks the re-probe hunt when failover
      // has nowhere left to go.
      onUsage: (usage) => {
        // Single-account mode has no manifest entry; observe under the reserved
        // pseudo-id so the signed-in card can still render quota.
        const id = this.activeAccountId ?? SINGLE_ACCOUNT_QUOTA_ID;
        if (!usage.remaining_limits) return;
        this.quotaTracker?.observe(id, usage.remaining_limits);
      },
      onQuotaExhausted: (bucket) => {
        const id = this.activeAccountId ?? SINGLE_ACCOUNT_QUOTA_ID;
        if (!id) return;
        this.quotaTracker?.markDepleted(id, bucket);
        logger.warn(
          { accountId: id, bucket },
          "Quota exhausted on the active account",
        );
      },
    });

    // Install fetch adapter for upstream LumoApi
    // fullApiSupported is false for login/rclone auth (no lumo scope)
    const fullApiSupported = this.authProvider.supportsFullApi();
    this.cleanupFetchAdapter = installFetchAdapter(
      this.protonApi,
      fullApiSupported,
    );

    // Configure console shim to suppress API errors when full api is not supported
    suppressFullApiErrors(!fullApiSupported);

    // Start scheduled auto-refresh
    this.authManager.startAutoRefresh();

    // Quota ledger + re-probe scanner (multi-account quota UX):
    // every completion feeds per-account remaining_limits; when everyone
    // hit the wall, the scanner hunts for recovered quota on human-paced
    // GET ai/v1/limits probes through each account's stored tokens.
    this.setupQuotaInfrastructure(multiAccount);

    // Background refresh for inactive stored accounts (rotating refresh
    // tokens die otherwise). Failures are recorded in the manifest and
    // never delete an inactive vault.
    if (multiAccount.enabled && multiAccount.refreshInactive) {
      this.startInactiveRefreshLoop();
    }

    logger.info(
      {
        method: this.authProvider.method,
        accountId: this.activeAccountId ?? undefined,
      },
      "Authentication initialized with auto-refresh",
    );
  }

  private setupQuotaInfrastructure(multiAccount: {
    enabled: boolean;
    reprobe: {
      intervalMs: number;
      idleMinutesMin: number;
      idleMinutesMax: number;
      idlePollMinutes: number;
    };
  }): void {
    // Single-account mode: the tracker observes the ONE booted account
    // (under its manifest id when the adoption/migration created one,
    // else under the reserved pseudo-id). The scanner/hunting stays off
    // (no probe traffic, no session churn), but the explorer DOES run:
    // official totals + reset-window archaeology are equally valuable
    // with one account — and without a boot seed the card stays empty
    // until the first completion.
    if (!multiAccount.enabled) {
      this.quotaTracker = new QuotaTracker({
        manifestPath: resolveDataPath(join("sessions", "accounts.json")),
        accountsDir: "",
        legacyVaultPath: "",
      });
      logger.info("Quota tracker initialized (single-account mode)");
      void this.seedSingleAccountQuota();
      return;
    }
    const store = this.multiAccountStore();
    this.quotaTracker = new QuotaTracker({
      manifestPath: resolveDataPath(join("sessions", "accounts.json")),
      accountsDir: "",
      legacyVaultPath: "",
    });
    logger.info("Quota tracker initialized");

    this.reprobeScanner = new QuotaReprobeScanner({
      intervalMs: multiAccount.reprobe.intervalMs,
      idleMinutesMin: multiAccount.reprobe.idleMinutesMin,
      idleMinutesMax: multiAccount.reprobe.idleMinutesMax,
      idlePollMinutes: multiAccount.reprobe.idlePollMinutes,
    });
    this.reprobeScanner.getAccounts = (): ProbeAccount[] => {
      // Built lazily per tick from the LIVE manifest: probe closures read
      // each account's vault on demand (no token caching across ticks —
      // refreshes swap tokens under us constantly).
      const metas: {
        id: string;
        label: string;
        addedAt: string;
        lastRefreshAt: string;
        lastRefreshOk: boolean;
      }[] = [];
      // Synchronous manifest read via the store's enqueue is async-only;
      // instead re-derive from disk on each tick.
      try {
        const manifestPath = resolveDataPath(join("sessions", "accounts.json"));
        if (existsSync(manifestPath)) {
          const raw = JSON.parse(readFileSync(manifestPath, "utf8"));
          metas.push(...(raw.accounts ?? []));
        }
      } catch (error) {
        logger.warn({ error }, "Re-probe: manifest read failed");
        return [];
      }
      return metas.map((meta): ProbeAccount => ({
        meta: meta as never,
        probe: async () => {
          const tokens = await store.readVaultFor(meta.id);
          if (!tokens) {
            logger.warn({ accountId: meta.id }, "Re-probe: vault unreadable");
            return null;
          }
          const { createProtonApi } = await import("../auth/api-factory.js");
          const api = createProtonApi({
            uid: tokens.uid,
            accessToken: tokens.accessToken,
          });
          const response = (await api({
            url: "ai/v1/limits",
            method: "get",
            silence: true,
          })) as { limits?: Record<string, number | null> };
          logger.info(
            { accountId: meta.id, limits: response?.limits },
            "Quota probe result",
          );
          return response?.limits ?? null;
        },
      }));
    };
    this.reprobeScanner.onLimits = (accountId, limits) => {
      this.quotaTracker?.observe(accountId, limits);
    };
    this.reprobeScanner.onRecovered = (accountId) => {
      logger.info(
        { accountId, activeId: this.activeAccountId ?? null },
        "Re-probe: quota recovered on an account — leaving the switch decision to the operator (or a live request will pick it up via the normal failover path)",
      );
    };
    logger.info(
      {
        intervalMs: multiAccount.reprobe.intervalMs,
        idleMin: multiAccount.reprobe.idleMinutesMin,
        idleMax: multiAccount.reprobe.idleMinutesMax,
      },
      "Quota re-probe scanner initialized",
    );
    // Seed the ledger right away: free GET ai/v1/limits per account so the
    // roster UI shows live quota from the first page view — no completion,
    // no failover event needed first.
    this.reprobeScanner.probeAllOnce("boot seed");
    // One-shot EXPLORER at boot: discovers the official per-plan totals via
    // Proton's entitlement system and dumps EVERYTHING into the logs — raw
    // response bodies included, so anything resembling a reset window
    // (expiresAt, resetsAt, windowEnd, ...) that Proton ever starts sending
    // is visible in the log trail without a code change.
    void this.exploreEntitlements();
  }

  /** Single-account boot seed + entitlements explorer: GET ai/v1/limits
   * (remaining) and core/v5/entitlements (official totals, raw dump for
   * reset-window archaeology) through the booted session's tokens. Runs
   * once; failures are silent — a completion or the next boot retries. */
  private async seedSingleAccountQuota(): Promise<void> {
    const id = this.activeAccountId ?? SINGLE_ACCOUNT_QUOTA_ID;
    try {
      const uid = this.authProvider?.getUid?.();
      const accessToken = this.authProvider?.getAccessToken?.();
      if (!uid || !accessToken) return;
      const { createProtonApi } = await import("../auth/api-factory.js");
      const api = createProtonApi({
        uid,
        accessToken,
      });
      try {
        const limits = (await api({
          url: "ai/v1/limits",
          method: "get",
          silence: true,
        })) as { limits?: Record<string, number | null> };
        logger.info(
          { accountId: id, limits: limits?.limits },
          "Quota seed (single-account)",
        );
        if (limits?.limits) this.quotaTracker?.observe(id, limits.limits);
      } catch (error) {
        logger.warn({ error }, "Quota seed GET ai/v1/limits failed");
      }
      await this.runEntitlementsExplorer(id, api);
    } catch (error) {
      logger.warn({ error }, "Single-account quota seed failed");
    }
  }

  /**
   * Fire the entitlements discovery once at boot (multi-account only).
   *
   * Endpoints (both read-only GETs, upstream parity — the webapp calls
   * these with the same session API):
   *   - core/v5/entitlements          → what THIS account holds
   *     { UserEntitlements, OrganizationEntitlements, MemberEntitlements }
   *     entries: { Name, Type, Quantity, Scope }
   *   - payments/v6/plans/entitlements → the plan CATALOG (all plans)
   *
   * We map lumo-*-messages/images quantities into the tracker as official
   * totals; every Lumo-related entitlement is logged verbatim for humans
   * to eyeball reset/window hints.
   */
  private async exploreEntitlements(): Promise<void> {
    const store = this.multiAccountStore();
    const metas = await store.list().catch(() => []);
    for (const meta of metas) {
      try {
        const tokens = await store.readVaultFor(meta.id);
        if (!tokens) continue;
        const { createProtonApi } = await import("../auth/api-factory.js");
        const api = createProtonApi({
          uid: tokens.uid,
          accessToken: tokens.accessToken,
        });
        await this.runEntitlementsExplorer(meta.id, api);
      } catch (error) {
        logger.warn(
          { accountId: meta.id, error },
          "Entitlements explorer: core/v5/entitlements failed for this account",
        );
      }
    }
  }

  /**
   * The explorer body, shared by the multi-account boot walk and the
   * single-account seed. `api` is a session-scoped Proton API for THAT
   * account. See exploreEntitlements for the endpoint rationale; every
   * Lumo-related response field is logged raw (reset-window
   * archaeology), and the lumo-*-messages/images quantities feed the
   * tracker as official totals.
   */
  private async runEntitlementsExplorer(
    accountId: string,
    // Upstream Api shape: ({url, method, silence}) => Promise<unknown>
    api: (request: {
      url: string;
      method: "get" | "post";
      silence?: boolean;
    }) => Promise<unknown>,
  ): Promise<void> {
    try {
      // 1) What this account holds. Raw dump: if Proton ever adds a
      // reset/window field, it lands in the logs unfiltered.
      const held = (await api({
        url: "core/v5/entitlements",
        method: "get",
        silence: true,
      })) as Record<string, unknown>;
      logger.info(
        { accountId, raw: held },
        "Entitlements explorer: core/v5/entitlements RAW",
      );
      const lists = [
        ...asEntitlementList(held.UserEntitlements),
        ...asEntitlementList(held.OrganizationEntitlements),
        ...asEntitlementList(held.MemberEntitlements),
      ];
      const lumoEntries = lists.filter((e) =>
        typeof e?.Name === "string" ? e.Name.includes("umo") : false,
      );
      if (lumoEntries.length > 0) {
        logger.info(
          { accountId, lumoEntries },
          "Entitlements explorer: Lumo entitlements held",
        );
        const totals: Partial<Record<"lite" | "max" | "images", number>> = {};
        for (const e of lumoEntries) {
          if (e.Name === "lumo-lite-model-daily-messages")
            totals.lite = Number(e.Quantity);
          if (e.Name === "lumo-max-model-daily-messages")
            totals.max = Number(e.Quantity);
          if (e.Name === "lumo-weekly-images")
            totals.images = Number(e.Quantity);
        }
        if (Object.keys(totals).length > 0) {
          this.quotaTracker?.observeOfficialTotals(accountId, totals);
          logger.info(
            { accountId, totals },
            "Entitlements explorer: official totals fed to tracker",
          );
        }
        // Plan auto-detection: the quantities ARE the tier signature. The
        // bundle context (VPN/Pass/Drive entitlements next to the Lumo
        // ones) separates Visionary from standalone Ultra. Written to the
        // manifest ONLY when the user has not declared a plan manually —
        // an explicit dropdown choice always wins over detection.
        const { detectPlanFromEntitlements } =
          await import("../auth/accounts/quota-tracker.js");
        const detected = detectPlanFromEntitlements({
          lite: totals.lite,
          max: totals.max,
          images: totals.images,
          hasOtherProducts: lists.some(
            (e) =>
              typeof e?.Name === "string" &&
              (e.Name === "flags-vpn" ||
                e.Name === "max-vpn" ||
                e.Name === "flags-pass" ||
                e.Name === "flags-drive" ||
                e.Name === "flags-wallet"),
          ),
        });
        if (detected) {
          try {
            const store = this.multiAccountStore();
            const meta = (await store.list()).find((a) => a.id === accountId);
            if (!meta?.plan) {
              await store.setAccountPlan(accountId, detected);
              logger.info(
                { accountId, detected },
                "Entitlements explorer: plan auto-detected and saved (no manual declaration)",
              );
            } else if (meta.plan !== detected) {
              logger.info(
                { accountId, declared: meta.plan, detected },
                "Entitlements explorer: detected plan differs from the manual declaration — keeping the user's choice",
              );
            }
          } catch (error) {
            logger.warn(
              { accountId, detected, error },
              "Entitlements explorer: plan auto-save failed",
            );
          }
        }
      } else {
        logger.info(
          { accountId },
          "Entitlements explorer: no Lumo entitlements on this account (free plan?)",
        );
      }
      // 2) The plan catalog — one account's session suffices; dump the
      // Lumo entries for the same eyeball-the-reset-window purpose.
      try {
        const catalog = (await api({
          url: "payments/v6/plans/entitlements",
          method: "get",
          silence: true,
        })) as Record<string, unknown>;
        logger.info(
          { accountId, raw: catalog },
          "Entitlements explorer: payments/v6/plans/entitlements RAW (plan catalog)",
        );
      } catch (error) {
        logger.warn(
          { accountId, error },
          "Entitlements explorer: plan catalog GET failed (may need a paid session)",
        );
      }
    } catch (error) {
      logger.warn(
        { accountId, error },
        "Entitlements explorer: core/v5/entitlements failed",
      );
    }
  }

  /**
   * Interval loop refreshing every non-active stored account. Reuses the
   * autoRefresh interval; one timer for the whole roster, sequential
   * refreshes inside it (the AccountStore serializes writes anyway).
   */
  private startInactiveRefreshLoop(): void {
    this.stopInactiveRefreshLoop();
    const intervalMs = authConfig.autoRefresh.intervalHours * 60 * 60 * 1000;
    this.inactiveRefreshTimer = setInterval(() => {
      void this.refreshInactiveAccounts();
    }, intervalMs);
    this.inactiveRefreshTimer.unref();
    logger.info(
      { intervalHours: authConfig.autoRefresh.intervalHours },
      "Inactive-account refresh loop started",
    );
  }

  private stopInactiveRefreshLoop(): void {
    if (this.inactiveRefreshTimer) {
      clearInterval(this.inactiveRefreshTimer);
      this.inactiveRefreshTimer = undefined;
    }
  }

  private async refreshInactiveAccounts(): Promise<void> {
    const store = this.multiAccountStore();
    const accounts = await store.list();
    for (const account of accounts) {
      if (account.id === this.activeAccountId) continue;
      try {
        const tokens = await store.readVaultFor(account.id);
        if (!tokens) continue;
        const refreshed = await refreshWithRefreshToken(tokens);
        await store.saveAccount({
          ...tokens,
          ...refreshed,
          refreshToken: refreshed.refreshToken ?? tokens.refreshToken,
        });
        await store.recordRefresh(account.id, true);
        logger.info({ accountId: account.id }, "Inactive account refreshed");
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        await store.recordRefresh(account.id, false, reason).catch(() => {});
        logger.warn(
          { accountId: account.id, error },
          "Inactive account refresh failed",
        );
      }
    }
  }

  /**
   * Initialize conversation store (upstream or fallback in-memory)
   */
  private async initializeStore(): Promise<void> {
    const conversationsConfig = getConversationsConfig();
    const protonApi = this.protonApi;
    const uid = this.uid;
    const authProvider = this.authProvider;
    if (!protonApi || !uid || !authProvider) {
      throw new Error("Auth not initialized");
    }
    await initializeConversationStore({
      protonApi,
      uid,
      authProvider,
      conversationsConfig,
    });
  }

  /**
   * Initialize sync service for conversation persistence
   */
  private async initializeSync(): Promise<void> {
    const conversationsConfig = getConversationsConfig();
    const protonApi = this.protonApi;
    const uid = this.uid;
    const authProvider = this.authProvider;
    if (!protonApi || !uid || !authProvider) {
      throw new Error("Auth not initialized");
    }
    const result = await initializeSync({
      protonApi,
      uid,
      authProvider,
      conversationsConfig,
    });
    this.syncInitialized = result.initialized;
  }

  // AppContext implementation

  getLumoClient(): LumoClient {
    if (!this.lumoClient) {
      throw new Error("Not authenticated. Open /auth or run: lumo_box auth");
    }
    return this.lumoClient;
  }

  getConversationStore(): ConversationStore | FallbackStore {
    return getConversationStore();
  }

  getAuthProvider(): AuthProvider | undefined {
    return this.authProvider;
  }

  getAuthManager(): AuthManager | undefined {
    return this.authManager;
  }

  isSyncInitialized(): boolean {
    return this.syncInitialized;
  }

  /**
   * Cleanup resources on shutdown
   */
  destroy(): void {
    this.authManager?.destroy();
    this.stopInactiveRefreshLoop();
    this.cleanupFetchAdapter?.();
  }
}
