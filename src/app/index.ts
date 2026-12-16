/**
 * Application — shared initialization layer for CLI and API: auth,
 * persistence and client setup once, one context for both modes.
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
  detectPlanFromEntitlements,
  type QuotaBucketName,
} from "../auth/accounts/quota-tracker.js";
import {
  fetchRaw,
  fetchUsageLimits,
  extractOfficialTotals,
  ENDPOINT_ENTITLEMENTS,
  SINGLE_ACCOUNT_LEDGER_ID,
  type SessionApi,
} from "../auth/accounts/plans.js";
import {
  QuotaReprobeScanner,
  type ProbeAccount,
} from "../auth/accounts/quota-reprobe.js";
import { installFetchAdapter } from "../shims/fetch-adapter.js";
import { suppressFullApiErrors } from "../shims/console.js";

/** readManifest, but a broken manifest degrades to null instead of
 * throwing — the boot falls back to the legacy vault path. */
function safeReadManifest(manifestPath: string) {
  try {
    return readManifest(manifestPath);
  } catch {
    return null;
  }
}

/** Reserved ledger pseudo-id for single-account mode (see
 * SINGLE_ACCOUNT_LEDGER_ID in plans.ts). Never collides with real
 * account ids (those start with "x-"). */
const SINGLE_ACCOUNT_QUOTA_ID = SINGLE_ACCOUNT_LEDGER_ID;

/** Narrow an unknown entitlements payload member to a readable list;
 * tolerant of shapes we have not seen yet (arrays, single objects,
 * nested wrappers). Used only by the entitlements explorer. */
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
      // maxAccounts caps ADDING; the store machinery works in both modes
      // (single-account = a roster of one).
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
      // without triggering the async migration.
      const manifest = safeReadManifest(store.manifestPath());
      if (manifest?.activeId) {
        return existsSync(store.vaultPathFor(manifest.activeId));
      }
      return existsSync(resolveDataPath(authConfig.vault.path));
    }
    // multiAccount off, but a manifest may still point at a valid slot
    // (initializeAuth adopts it read-only) — count it here or the boot
    // drops a healthy session.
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
    // Kill the conversation store's machinery BEFORE the fetch adapter
    // flips accounts: a live store would otherwise push/pull account
    // A's chats through account B's session (globalThis.fetch is
    // process-global).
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
      // Single-account mode: the AccountStore is the source of truth —
      // sign-ins write slots, so the manifest's active entry IS the
      // login. Reading through the store also runs the legacy migration
      // on the first boot after the multi-account flip.
      const store = this.multiAccountStore();
      const targetId =
        this.pendingAccountId ?? (await store.getActiveAccountId());
      this.pendingAccountId = undefined;
      if (targetId) {
        tokens = await store.readVaultFor(targetId);
        vaultPath = store.vaultPathFor(targetId);
        // Only truly legacy-less installs fall back to the reserved
        // pseudo-id.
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
    // Frozen per boot: a hot-swapped-away session may still stream
    // completions on the old transport, and crediting those to the NEW
    // active account poisons its ledger (observed usage from the wrong
    // account).
    const bootedAccountId = this.activeAccountId;
    this.lumoClient = new LumoClient(this.protonApi, {
      // Quota sensors: every completion reports all-bucket
      // remaining_limits; a quota-dead request marks the billed bucket
      // depleted and kicks the re-probe hunt.
      onUsage: (usage) => {
        // Observe under the reserved pseudo-id when no manifest id
        // exists (single-account mode).
        const id = bootedAccountId ?? SINGLE_ACCOUNT_QUOTA_ID;
        if (!usage.remaining_limits) return;
        this.observeQuota(id, usage.remaining_limits);
      },
      onQuotaExhausted: (bucket) => {
        const id = bootedAccountId ?? SINGLE_ACCOUNT_QUOTA_ID;
        if (!id) return;
        // The 429 path arms the resume lock too: without a usage chunk the
        // floor/percent context comes from the same observeQuota machinery.
        this.markDepletedWithLocks(id, bucket);
        logger.warn(
          { accountId: id, bucket },
          "Quota exhausted on the active account",
        );
      },
      // Live pre-retry probe on retryable 429s: GET ai/v1/limits is free,
      // and drained buckets mean fail-fast into failover instead of
      // pacing into a wall that clears only via the 24h trickle.
      quotaProbe: () =>
        this.activeAccountId
          ? this.probeAccountQuota(this.activeAccountId)
          : Promise.resolve(null),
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

    // Quota ledger + re-probe scanner: when every account hit the wall,
    // the scanner hunts for recovered quota on human-paced GET
    // ai/v1/limits probes through each account's stored tokens.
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
    // Single-account mode: the tracker observes the one booted account
    // (manifest id or reserved pseudo-id). Hunting stays off (no probe
    // traffic, no session churn), but the explorer runs: official totals
    // + plan detection are valuable with one account too, and the boot
    // seed fills the card before the first completion.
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
      // Built lazily per tick from the LIVE manifest; probe closures
      // read each account's vault on demand (no token caching across
      // ticks — refreshes swap tokens under us).
      const metas: {
        id: string;
        label: string;
        addedAt: string;
        lastRefreshAt: string;
        lastRefreshOk: boolean;
        floors?: Partial<Record<QuotaBucketName, number>>;
        failover?: boolean;
      }[] = [];
      // The store's enqueue is async-only; re-derive from disk on each
      // tick.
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
      // Failover opt-out: opted-out accounts never join the recovery
      // hunt either. Their quota still updates on idle probes + any
      // completion they serve while active.
      return metas
        .filter((meta) => meta.failover !== false)
        .map((meta): ProbeAccount => ({
          meta: meta as never,
          floors: meta.floors,
          isLocked: (bucket) =>
            this.quotaTracker?.isBucketLocked(meta.id, bucket) ?? false,
          probe: async () => {
            const tokens = await store.readVaultFor(meta.id);
            if (!tokens) {
              logger.warn({ accountId: meta.id }, "Re-probe: vault unreadable");
              return null;
            }
            const api = await this.sessionApiFor(tokens);
            const limits = await fetchUsageLimits(api);
            logger.info({ accountId: meta.id, limits }, "Quota probe result");
            return limits;
          },
        }));
    };
    this.reprobeScanner.onLimits = (accountId, limits) => {
      this.observeQuota(accountId, limits);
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
    // Free GET ai/v1/limits per account so the roster UI shows live
    // quota from the first page view.
    this.reprobeScanner.probeAllOnce("boot seed");
    // One-shot EXPLORER at boot: official per-plan totals + plan
    // auto-detection.
    void this.exploreEntitlements();
  }

  /** Session API for stored tokens — fresh per call: token refreshes
   * swap credentials constantly, caching here would leak stale ones. */
  private async sessionApiFor(tokens: {
    uid: string;
    accessToken: string;
  }): Promise<SessionApi> {
    const { createProtonApi } = await import("../auth/api-factory.js");
    return createProtonApi({
      uid: tokens.uid,
      accessToken: tokens.accessToken,
    });
  }

  /** Live probe for ONE account (free GET ai/v1/limits on its stored
   * tokens). Used by the probe-driven failover: before activating a
   * candidate the server verifies its buckets are really usable —
   * above the floor, not resume-locked. Feeds the tracker either way
   * so the ledger stays fresh. Null when the probe fails or the vault
   * is unreadable (caller treats it as unusable). */
  async probeAccountQuota(
    accountId: string,
  ): Promise<Record<string, number | null> | null> {
    try {
      const store = this.multiAccountStore();
      const tokens = await store.readVaultFor(accountId);
      if (!tokens) return null;
      const api = await this.sessionApiFor(tokens);
      const limits = await fetchUsageLimits(api);
      if (Object.keys(limits).length > 0) this.observeQuota(accountId, limits);
      return limits;
    } catch (error) {
      logger.warn({ error, accountId }, "Account quota probe failed");
      return null;
    }
  }

  /** Single-account boot seed + entitlements explorer (GET ai/v1/limits
   * and core/v5/entitlements through the booted session's tokens). Runs
   * once; failures are silent — the next boot retries. */
  /** 429-path depletion with resume-lock context (floors + percents from
   * the manifest/config, same source as observeQuota). */
  private markDepletedWithLocks(
    accountId: string,
    bucket: QuotaBucketName,
  ): void {
    if (!this.quotaTracker) return;
    void (async () => {
      try {
        const store = this.multiAccountStore();
        const meta = (await store.list()).find((a) => a.id === accountId);
        const cfg = getMultiAccountConfig();
        this.quotaTracker?.markDepleted(accountId, bucket, {
          floor: meta?.floors?.[bucket],
          resumePercent:
            bucket === "lite"
              ? cfg.resumeLitePercent
              : bucket === "max"
                ? cfg.resumeMaxPercent
                : cfg.resumeImagesPercent,
        });
      } catch {
        this.quotaTracker?.markDepleted(accountId, bucket);
      }
    })();
  }

  /** Quota observation with resume-lock context: pulls the account's
   * floors and the configured resume percents so evaluateResumeLock can
   * arm the hysteresis. Manifest lookup failures degrade to floorless
   * observation (classic behavior). */
  private observeQuota(
    accountId: string,
    limits: Record<string, number | null>,
  ): void {
    if (!this.quotaTracker) return;
    void (async () => {
      try {
        const store = this.multiAccountStore();
        const meta = (await store.list()).find((a) => a.id === accountId);
        const cfg = getMultiAccountConfig();
        this.quotaTracker?.observe(accountId, limits, {
          floors: meta?.floors,
          resumePercent: {
            lite: cfg.resumeLitePercent,
            max: cfg.resumeMaxPercent,
            images: cfg.resumeImagesPercent,
          },
        });
      } catch {
        this.quotaTracker?.observe(accountId, limits);
      }
    })();
  }

  private async seedSingleAccountQuota(): Promise<void> {
    const id = this.activeAccountId ?? SINGLE_ACCOUNT_QUOTA_ID;
    try {
      const uid = this.authProvider?.getUid?.();
      const accessToken = this.authProvider?.getAccessToken?.();
      if (!uid || !accessToken) return;
      const api = await this.sessionApiFor({ uid, accessToken });
      try {
        const limits = await fetchUsageLimits(api);
        logger.info({ accountId: id, limits }, "Quota seed (single-account)");
        if (Object.keys(limits).length > 0) this.observeQuota(id, limits);
      } catch (error) {
        logger.warn({ error }, "Quota seed GET ai/v1/limits failed");
      }
      await this.runEntitlementsExplorer(id, api);
    } catch (error) {
      logger.warn({ error }, "Single-account quota seed failed");
    }
  }

  /**
   * Fire the entitlements discovery once at boot (multi-account only):
   * read-only core/v5/entitlements per account. The lumo-*-messages/
   * images quantities feed the tracker as official totals and drive plan
   * auto-detection.
   */
  private async exploreEntitlements(): Promise<void> {
    const store = this.multiAccountStore();
    const metas = await store.list().catch(() => []);
    for (const meta of metas) {
      try {
        const tokens = await store.readVaultFor(meta.id);
        if (!tokens) continue;
        const api = await this.sessionApiFor(tokens);
        await this.runEntitlementsExplorer(meta.id, api);
      } catch (error) {
        logger.warn(
          { accountId: meta.id, error },
          "Entitlements explorer: failed for this account",
        );
      }
    }
  }

  /**
   * The explorer body, shared by the multi-account boot walk and the
   * single-account seed. `api` is a session-scoped Proton API for THAT
   * account.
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
      // 1) What this account holds (core/v5/entitlements).
      const held = await fetchRaw(api, ENDPOINT_ENTITLEMENTS);
      const lists = [
        asEntitlementList(held.UserEntitlements),
        asEntitlementList(held.OrganizationEntitlements),
        asEntitlementList(held.MemberEntitlements),
      ];
      const { totals, hasOtherProducts, lumoEntryCount } =
        extractOfficialTotals(lists);
      if (lumoEntryCount > 0) {
        if (Object.keys(totals).length > 0) {
          this.quotaTracker?.observeOfficialTotals(accountId, totals);
          logger.info(
            { accountId, totals },
            "Entitlements explorer: official totals fed to tracker",
          );
        }
        // Plan auto-detection: the quantities ARE the tier signature; the
        // bundle context separates Visionary from standalone Ultra. The
        // detector is a transcript of Proton's own entitlement
        // quantities, so it also heals stale manual declarations.
        const detected = detectPlanFromEntitlements({
          lite: totals.lite,
          max: totals.max,
          images: totals.images,
          hasOtherProducts,
        });
        if (detected) {
          try {
            const store = this.multiAccountStore();
            const meta = (await store.list()).find((a) => a.id === accountId);
            if (meta?.plan !== detected) {
              await store.setAccountPlan(accountId, detected);
              logger.info(
                { accountId, detected, previous: meta?.plan ?? null },
                "Entitlements explorer: plan detected and saved",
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
    } catch (error) {
      logger.warn(
        { accountId, error },
        "Entitlements explorer: core/v5/entitlements failed",
      );
    }
  }

  /**
   * Interval loop refreshing every non-active stored account; reuses the
   * autoRefresh interval, one timer for the whole roster.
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
