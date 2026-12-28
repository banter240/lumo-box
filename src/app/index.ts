/**
 * Application — shared initialization layer for CLI and API: auth,
 * persistence and client setup once, one context for both modes.
 */

import { existsSync } from "fs";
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
  SESSION_EXPIRED_NOTICE,
  AuthProvider,
  type ProtonApi,
  type StoredTokens,
} from "../auth/index.js";
import {
  refreshStoredTokens,
  isRefreshDeadMessage,
} from "../auth/token-refresh.js";
import {
  AccountStore,
  accountIdFromTokens,
  accountStorePaths,
  resolveBootSession,
  readManifest,
  isBreakerTripped,
  isBreakerCooldownElapsed,
  isHalfOpenRetryInFlight,
  aliveAccounts,
  isDeadAccount,
  type AccountMeta,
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
import { dropBindingsFor } from "../conversations/affinity.js";
import {
  QuotaTracker,
  detectPlanFromEntitlements,
  type QuotaBucketName,
} from "../auth/accounts/quota-tracker.js";
import {
  fetchRaw,
  fetchUsageLimits,
  extractOfficialTotals,
  extractCatalogTotals,
  anyMessageBucketDepletedFor,
  MESSAGE_BUCKETS,
  ENDPOINT_ENTITLEMENTS,
  ENDPOINT_PLAN_CATALOG,
  SINGLE_ACCOUNT_LEDGER_ID,
  type SessionApi,
} from "../auth/accounts/plans.js";
import { feedPlanCatalogTotals } from "../auth/accounts/quota-tracker.js";
import { boxBurnBuckets } from "../auth/accounts/burn-ledger.js";
import {
  isBucketServedBy,
  servingFromActive,
  type ServingMap,
} from "../auth/accounts/serving.js";
import {
  QuotaReprobeScanner,
  type ProbeAccount,
} from "../auth/accounts/quota-reprobe.js";
import { installFetchAdapter } from "../shims/fetch-adapter.js";
import {
  startModelWindowRefresh,
  stopModelWindowRefresh,
} from "../api/model-windows.js";
import { suppressFullApiErrors } from "../shims/console.js";
import { errorMessage } from "./errors.js";

/** readManifest, but a broken manifest degrades to null instead of
 * throwing — the boot falls back to the legacy vault path. */
function safeReadManifest(manifestPath: string) {
  try {
    return readManifest(manifestPath);
  } catch {
    return null;
  }
}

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
  const msg = errorMessage(error);
  // Vault / session errors that mean "needs re-login" rather than fatal crash
  return (
    /Vault not found|No secure key storage|Cannot generate vault key|Failed to decrypt vault|Vault key file |Invalid vault key|Key file exists but is invalid|is a directory|Token file missing|wrong key or corrupted|Run: lumo_box auth/i.test(
      msg,
    ) || isRefreshDeadMessage(msg)
  );
}

export class Application {
  private lumoClient?: LumoClient;
  private authProvider?: AuthProvider;
  private authManager?: AuthManager;
  private protonApi?: ProtonApi;
  private uid?: string;
  private syncInitialized = false;
  /** Whether the plan-catalog explorer already fed the live signature
   * table this process (one GET per boot; account-independent data). */
  private catalogFed = false;
  private cleanupFetchAdapter?: () => void;
  private onSessionInvalidCb?: () => void;
  private onSessionRecoveredCb?: () => void;
  /** Server hook: re-activate a recovered account after a re-probe find. */
  onQuotaSwap?: (id: string) => Promise<void>;
  /** Server hook: a stored account's session was tombstoned (dead refresh
   * token) outside the booted session — drop its pooled client. */
  private accountDeadCb?: (accountId: string) => void;

  /** Reservation floors of the ACTIVE account from the live manifest
   * (floors decide depletion alongside the tracker snapshot). */
  private activeAccountFloors():
    { max?: number; lite?: number; images?: number } | undefined {
    try {
      const manifest = safeReadManifest(accountStorePaths().manifestPath);
      const meta = (manifest?.accounts ?? []).find(
        (a) => a.id === this.activeAccountId,
      );
      return meta?.floors;
    } catch {
      return undefined;
    }
  }
  private sessionNotice: string | null = null;
  private pendingProtonUserId?: Promise<void>;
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

  /**
   * The active account id as every route surface should read it: the
   * in-memory id first, the manifest's persisted activeId as fallback
   * (the legacy vault and a migrated slot hold the same tokens).
   *
   * Deliberately MEMORY-FIRST. getServingState() is manifest-first on
   * purpose (the persisted serving truth wins there while a switch is in
   * flight); do not "unify" the two orders.
   */
  async resolveActiveAccountId(): Promise<string | null> {
    return (
      this.getActiveAccountId() ??
      (await this.getAccountStore().getActiveAccountId())
    );
  }

  /** Serving map with lazy manifest derivation: absent/partial serving
   * keys collapse to activeId (account semantics). */
  async getServingState(): Promise<{
    serving: ServingMap;
    activeId: string | null;
  }> {
    const activeId = this.getActiveAccountId();
    if (!this.accountStore)
      return { serving: servingFromActive(activeId), activeId };
    const manifestActive = await this.accountStore.getActiveAccountId();
    const servingRaw = await this.accountStore.getServingMap();
    return {
      serving: servingRaw,
      activeId: manifestActive ?? activeId,
    };
  }

  /** Is this account currently serving requests (home or any per-tier
   * pointer)? Serving accounts own a live session and are skipped by the
   * inactive-refresh rotation (their tokens age under load, faster than
   * the idle horizon). Collapses to activeId under account routing. */
  async isServingAccount(accountId: string): Promise<boolean> {
    // The session's booted account is always serving: under bucket
    // routing its id can sit in activeId with every pointer moved to
    // another account, and the session's provider holds the tokens the
    // inactive rotation would race.
    if (accountId === this.activeAccountId) return true;
    const routing = getMultiAccountConfig().routing;
    const state = await this.getServingState();
    return MESSAGE_BUCKETS.some((b) =>
      isBucketServedBy(routing, b, accountId, state),
    );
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

  /** Wait for the boot-time Proton UserID backfill. */
  async ensureProtonUserId(): Promise<void> {
    await this.pendingProtonUserId;
    this.pendingProtonUserId = undefined;
  }

  /** Record the Proton UserID for a booted account once (best-effort). */
  private async backfillProtonUserId(
    accountId: string,
    api: ProtonApi,
  ): Promise<void> {
    try {
      const user = (await api({ url: "core/v4/users", method: "get" })) as {
        User?: { ID?: unknown };
      };
      const id = user?.User?.ID;
      if (typeof id !== "string" || !id) return;
      await this.multiAccountStore().setAccountProtonUserId(accountId, id);
      logger.info({ accountId }, "Proton user id recorded for account");
    } catch (error) {
      logger.debug(
        { accountId, error: String(error) },
        "Proton user id backfill failed",
      );
    }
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
        isRefreshDeadMessage(errorMessage(error));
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
    // vaultExists is sync by contract; probe the manifest on disk
    // without triggering the async migration. Even with multiAccount
    // off, a manifest may still point at a valid slot
    // (initializeAuth adopts it read-only) — count it here or the boot
    // drops a healthy session.
    //
    // Any account with a vault slot counts, not just activeId: the active
    // account's vault can be deleted (invalidateSession leaves the
    // manifest entry behind) while the other accounts are still healthy.
    // initializeAuth then falls back to the first readable slot and
    // tombstones the dead entry.
    const { manifestPath, accountsDir } = accountStorePaths();
    const manifest = safeReadManifest(manifestPath);
    if (manifest?.accounts?.length) {
      return manifest.accounts.some(
        (a) =>
          !isDeadAccount(a) && existsSync(join(accountsDir, a.id, "vault.enc")),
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
    stopModelWindowRefresh();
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
    // Manifest + vault are gone — the quota ledger entry must not
    // outlive the account either: orphan keys would pollute failover
    // walks, roster cards and statistics with phantom quota. The
    // tracker lives on the application layer (the store cannot reach
    // it), so the ledger cleanup is orchestrated here, right after the
    // store teardown, in the SAME code path as the manifest removal.
    this.quotaTracker?.removeAccount(id);
    // Conversations pinned to the removed account drop their binding now
    // instead of degrading lazily on next lookup.
    dropBindingsFor(id);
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

  /** Set callback for when another alive account took over after an
   * invalidated session (called from APIServer after the new session is
   * booted, so the routes follow the fresh AuthManager). */
  setOnSessionRecovered(cb: () => void): void {
    this.onSessionRecoveredCb = cb;
  }

  /** Tombstone the account whose session just died and, when another
   * alive account remains, boot it — the end state a restart reaches.
   * The server bindings are refreshed after the boot so /auth follows
   * the new session instead of the dead manager. */
  private async recoverAfterSessionInvalid(
    deadAccountId: string,
    reason?: string,
  ): Promise<void> {
    try {
      await this.multiAccountStore().markDead(
        deadAccountId,
        reason ?? SESSION_EXPIRED_NOTICE,
      );
      logger.info(
        { accountId: deadAccountId },
        "Account marked dead (session invalid)",
      );
      const alive = await this.multiAccountStore().listAlive();
      if (!alive.length) return;
      await this.applyVaultAuth();
      this.onSessionRecoveredCb?.();
    } catch (error) {
      logger.warn(
        { error, accountId: deadAccountId },
        "Could not mark the invalidated account dead",
      );
    }
  }

  /** Set callback for when a stored account is tombstoned as dead. */
  setOnAccountDead(cb: (accountId: string) => void): void {
    this.accountDeadCb = cb;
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
    let bootedSlotId: string | undefined;

    // Both modes read through the AccountStore (single-account mode:
    // sign-ins write slots, so the manifest's active entry IS the
    // login; reading through the store also runs the legacy migration
    // on the first boot after the multi-account flip).
    {
      const store = this.multiAccountStore();
      // Manifest entries without a vault slot file are stale (e.g. the
      // active account's vault was deleted on session invalidation and the
      // manifest was never updated). Tombstone them as dead before
      // choosing a target so a dead entry can neither block boot nor stay
      // routable — it remains on the board (with Relogin) until re-added.
      await store.pruneDeadAccounts();
      // Duplicate slots for one Proton identity (a re-login with a new
      // primary key lands a second entry) fold back into one.
      await store.reconcileIdentities().catch((error) => {
        logger.warn({ error }, "Account identity reconcile failed");
      });
      const requestedId = this.pendingAccountId;
      this.pendingAccountId = undefined;
      // A dead refresh token on the chosen slot must not strand the whole
      // roster: the helper tombstones that account (it keeps its board row
      // with Relogin) and boots the next alive one.
      const boot = await resolveBootSession(
        store,
        (t, path) => AuthProvider.createFromTokens(t, path),
        { requestedId },
      );
      if (boot) {
        tokens = boot.tokens;
        vaultPath = boot.vaultPath;
        this.activeAccountId = boot.accountId;
        bootedSlotId = boot.accountId;
        this.authProvider = boot.provider;
      }
    }

    if (!this.authProvider) {
      this.authProvider = tokens
        ? await AuthProvider.createFromTokens(tokens, vaultPath)
        : await createAuthProvider();
    }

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
        const deadAccountId = this.activeAccountId;
        this.clearAuth(reason ?? SESSION_EXPIRED_NOTICE);
        this.onSessionInvalidCb?.();
        // The vault file is kept (AuthManager.invalidateSession does not
        // delete it): mark the account dead so every routing, failover,
        // balance and polling path ignores it, while the board keeps it
        // visible with a Relogin button. Re-logging in with the same
        // account (id match) clears the tombstone via saveAccount.
        if (deadAccountId) {
          void this.recoverAfterSessionInvalid(deadAccountId, reason);
        }
      },
    });

    this.protonApi = this.authManager.createApi();
    this.uid = this.authProvider.getUid();
    // Backfill the Proton UserID for vaults that predate its capture; the
    // webapp switch reconciler compares on it. Best-effort, never blocks boot.
    if (bootedSlotId && tokens && !tokens.protonUserId) {
      this.pendingProtonUserId = this.backfillProtonUserId(
        bootedSlotId,
        this.protonApi,
      );
    }
    // Frozen per boot: a hot-swapped-away session may still stream
    // completions on the old transport; crediting those to the NEW
    // active account corrupts its ledger with the wrong account's usage.
    const bootedAccountId = this.activeAccountId;
    this.lumoClient = new LumoClient(this.protonApi, {
      // Quota sensors: every completion reports all-bucket
      // remaining_limits; a quota-dead request marks the billed bucket
      // depleted and kicks the re-probe hunt.
      onUsage: (usage) => {
        // Observe under the reserved pseudo-id when no manifest id
        // exists (single-account mode).
        const id = bootedAccountId ?? SINGLE_ACCOUNT_LEDGER_ID;
        // Exact box-attributed burn: the usage chunk names the billed buckets,
        // and this box routed the completion. No category → nothing recorded.
        this.quotaTracker?.recordBoxBurn(id, boxBurnBuckets(usage));
        if (!usage.remaining_limits) return;
        this.observeQuota(id, usage.remaining_limits);
      },
      onQuotaExhausted: (bucket) => {
        const id = bootedAccountId ?? SINGLE_ACCOUNT_LEDGER_ID;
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

    // Live context windows (single source for budgets and /v1/models): fetch
    // now, then keep polling. initializeAuth re-runs on every account switch,
    // so `force` drops the previous account's per-model numbers.
    if (fullApiSupported) startModelWindowRefresh(true);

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
    // Boot-amplification guard: an account SWITCH re-boots the session
    // and re-enters initializeAuth. Rebuilding tracker + scanner here
    // would re-seed (a free probe sweep per switch) and re-explore —
    // with several switches in quick succession that IS the failure
    // (a boot-storm against Proton). The 15-min idle poll covers
    // freshness once the infra exists.
    if (this.quotaTracker) {
      logger.debug("Quota infrastructure already initialized; keeping it");
      return;
    }
    this.quotaTracker = new QuotaTracker({
      manifestPath: accountStorePaths().manifestPath,
      accountsDir: "",
      legacyVaultPath: "",
    });
    // Boot-time ledger sweep (Fix for the manifest-vs-ledger drift):
    // entries whose account no longer exists in the manifest are
    // phantom-quota orphans (failover walks, cards, statistics). The
    // sweep runs on EVERY boot, is idempotent and cheap; the reserved
    // single-account pseudo-id survives by design (sweepOrphans).
    // The removeAccount path cleans the ledger itself; this sweep catches
    // anything that slipped through crashes.
    try {
      const manifest = safeReadManifest(accountStorePaths().manifestPath);
      const dropped = this.quotaTracker.sweepOrphans(
        (manifest?.accounts ?? []).map((a) => a.id),
      );
      if (dropped.length) {
        logger.info(
          { dropped },
          "Quota ledger swept (orphaned entries removed)",
        );
      }
    } catch (error) {
      // Bookkeeping hygiene must never block boot.
      logger.warn({ error }, "Quota ledger sweep failed");
    }
    // Single-account mode: the tracker observes the one booted account
    // (manifest id or reserved pseudo-id). No re-probe scanner, but the
    // boot seed fills the card before the first completion.
    if (!multiAccount.enabled) {
      logger.info("Quota tracker initialized (single-account mode)");
      void this.seedSingleAccountQuota();
      return;
    }
    const store = this.multiAccountStore();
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
      const metas: AccountMeta[] = [];
      // The store's enqueue is async-only; re-derive from disk on each
      // tick.
      try {
        const manifestPath = accountStorePaths().manifestPath;
        const manifest = safeReadManifest(manifestPath);
        if (manifest) metas.push(...(manifest.accounts ?? []));
      } catch (error) {
        logger.warn({ error }, "Re-probe: manifest read failed");
        return [];
      }
      // Failover opt-out: opted-out accounts never join the recovery
      // hunt either. Their quota still updates on idle probes + any
      // completion they serve while active.
      // Dead-vault breaker: a tripped account is OUT of the whole
      // roster (idle poll AND hunt) — its refresh token is declared
      // dead, and every probe through it is two wasted requests that
      // read as bot traffic. After the cooldown it re-enters via the
      // ONE half-open retry in the inactive refresh loop, not here.
      // Silent skip by design: the trip itself logged once (recordRefresh).
      return aliveAccounts(metas)
        .filter((meta) => meta.failover !== false)
        .filter((meta) => !isBreakerTripped(meta))
        .map((meta): ProbeAccount => ({
          meta,
          floors: meta.floors,
          isLocked: (bucket) =>
            this.quotaTracker?.isBucketLocked(meta.id, bucket) ?? false,
          probe: async () => {
            const limits = (await this.probeVaultAccount(meta.id, (api) =>
              fetchUsageLimits(api),
            )) as Record<string, number | null> | null;
            logger.info({ accountId: meta.id, limits }, "Quota probe result");
            return limits;
          },
        }));
    };
    this.reprobeScanner.onLimits = (accountId, limits) => {
      this.observeQuota(accountId, limits);
    };
    this.reprobeScanner.onRecovered = async (accountId) => {
      // Auto-swap instead of operator-notification: the active bucket
      // is walled (resume-locked or depleted) while this account just
      // proved recoverable via a LIVE probe — the hunt's whole purpose
      // is to get the box unstuck, so re-activate it and let the next
      // live request serve from it. Guards mirror attemptQuotaFailover:
      // never bounce onto the already-active account, and only swap
      // when the active one really is walled (otherwise a recovering
      // OTHER account must not preempt a healthy active one).
      // Returns false to keep the hunt alive when no swap happened.
      const activeId = this.activeAccountId;
      if (activeId && activeId !== accountId) {
        const tracker = this.getQuotaTracker();
        const snap = tracker?.snapshot(activeId);
        const activeFloors = this.activeAccountFloors();
        const activeWalled =
          Boolean(tracker?.isAnyBucketLocked(activeId)) ||
          anyMessageBucketDepletedFor(snap?.buckets, activeFloors);
        if (activeWalled && this.onQuotaSwap) {
          await this.onQuotaSwap(accountId);
          return true;
        }
        if (!activeWalled) return false;
        return false;
      }
      logger.info(
        { accountId, activeId: activeId ?? null },
        "Re-probe: quota recovered on an account — leaving the switch decision to the operator (or a live request will pick it up via the normal failover path)",
      );
      return true;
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
   * swap credentials constantly, caching here would leak stale ones.
   * With an accountId, the 401 heal re-reads the vault first: a pooled
   * client built before the last rotation would otherwise refresh with
   * the superseded refresh token and die on a live account. */
  private async sessionApiFor(
    tokens: StoredTokens,
    onStaleCredentials?: (fresh: StoredTokens) => Promise<void>,
    accountId?: string,
  ): Promise<SessionApi> {
    const { createProtonApi } = await import("../auth/api-factory.js");
    return createProtonApi({
      uid: tokens.uid,
      accessToken: tokens.accessToken,
      // 401 self-healing for stored-token probes: an idle account's
      // access token dies ~24h after its vault was last written; without
      // this hook the probe fails silently forever and the roster card
      // freezes on the last real observation. The factory swaps the
      // fresh credentials into THIS request; persisting them is the
      // caller's job (vault write, races concurrent probes are fine -
      // saveAccount is replace-by-id).
      ...((tokens.refreshToken || accountId) && onStaleCredentials
        ? {
            onAuthError: (used) =>
              this.healStoredTokens(
                accountId,
                used,
                tokens,
                onStaleCredentials,
              ),
          }
        : {}),
    });
  }

  /** 401 heal for a stored-token session: adopt the vault's freshest pair
   * when another rotation already replaced the rejected one, else refresh
   * and persist, and tombstone the account when Proton declares its
   * refresh token dead. Null means "no new credentials", leaving the 401
   * to surface. */
  private async healStoredTokens(
    accountId: string | undefined,
    used: { uid: string; accessToken: string },
    fallback: StoredTokens,
    onStaleCredentials: (fresh: StoredTokens) => Promise<void>,
  ): Promise<{ uid: string; accessToken: string } | null> {
    const { refreshStoredTokens, planStoredHeal } =
      await import("../auth/token-refresh.js");
    const current = accountId
      ? await this.multiAccountStore()
          .readVaultFor(accountId)
          .catch(() => null)
      : null;
    const plan = planStoredHeal(used, fallback, current);
    if (plan.kind === "none") return null;
    if (plan.kind === "adopt") {
      logger.info(
        { accountId, uid: used.uid.slice(0, 8) + "..." },
        "Stored session 401: adopted the vault's newer tokens",
      );
      return { uid: plan.uid, accessToken: plan.accessToken };
    }
    try {
      // Shared refresh+merge (refreshStoredTokens): same policy every
      // stored-token refresh site uses. The FULL merged tokens reach
      // the caller so the rotated refresh token gets persisted.
      const refreshed = await refreshStoredTokens(plan.tokens);
      const next = {
        uid: refreshed.uid ?? plan.tokens.uid,
        accessToken: refreshed.accessToken ?? "",
      };
      if (!next.accessToken) return null;
      await onStaleCredentials(refreshed);
      return next;
    } catch (error) {
      if (accountId && isPermanentRefreshFailure(error)) {
        await this.markAccountAuthDead(accountId, errorMessage(error));
      }
      return null;
    }
  }

  /** A stored session whose refresh token Proton rejected is unusable:
   * tombstone it so routing/failover stop choosing it (the serving
   * pointers drop off it with the tombstone) and the board shows Relogin.
   * The booted HOME account is left alone — its session heals through
   * AuthManager, whose onSessionInvalid owns tombstoning it. */
  private async markAccountAuthDead(
    accountId: string,
    reason: string,
  ): Promise<void> {
    if (accountId === this.activeAccountId) return;
    const label = `token refresh failed: ${reason.slice(0, 160)}`;
    try {
      await this.multiAccountStore().markDead(accountId, label);
      this.quotaTracker?.markCheckFailed(accountId, label);
      // Conversations pinned to the dead account must not keep degrading
      // through a stale binding on every future request.
      dropBindingsFor(accountId);
      logger.warn(
        { accountId, reason },
        "Stored session dead (refresh token rejected) — account marked dead",
      );
      this.accountDeadCb?.(accountId);
    } catch (error) {
      logger.warn({ error, accountId }, "Could not mark dead account");
    }
  }

  /**
   * The ONE vault-read + probe pipeline (SSOT): every stored-token GET
   * (idle poll, hunt, failover pre-check, entitlements explorer) goes
   * through here, so 401 self-healing and vault persistence exist once.
   * A rotated access token is saved back into the vault before the
   * caller sees limits - concurrent probes racing the same refresh are
   * benign (saveAccount is replace-by-id, Proton rotates refresh tokens
   * atomically, a loser just writes the slightly older pair).
   * Returns null when the vault is unreadable or the GET ultimately
   * fails; callers treat that as "unusable, retry later".
   */
  private async probeVaultAccount(
    accountId: string,
    request: (api: SessionApi) => Promise<unknown>,
  ): Promise<unknown | null> {
    const store = this.multiAccountStore();
    const tokens = await store.readVaultFor(accountId);
    if (!tokens) {
      logger.warn({ accountId }, "Stored vault unreadable");
      // Unreadable vault = no contact possible; surface it on the card
      // (a silently frozen roster entry is the dead-vault symptom).
      this.quotaTracker?.markCheckFailed(accountId, "vault unreadable");
      return null;
    }
    const persistFresh = (fresh: StoredTokens): Promise<void> =>
      this.persistFreshVault(accountId, fresh, tokens);
    const api = await this.sessionApiFor(tokens, persistFresh, accountId);
    try {
      return await request(api);
    } catch (error) {
      // Contact ATTEMPTED and failed (dead refresh token → 401 → heal
      // refused, network, upstream 5xx): record WHY on the card instead
      // of leaving it silently stale. observe()/a later success clears.
      const message = errorMessage(error);
      this.quotaTracker?.markCheckFailed(
        accountId,
        message.slice(0, 200) || "probe failed",
      );
      return null;
    }
  }

  /** Canonical persistence for a rotated token pair learned during a
   * stored-token request (probe or pooled session): merge over the
   * freshest vault state, keep the NEWEST refresh token any side holds,
   * never let a failed write kill the in-flight request. */
  async persistFreshVault(
    accountId: string,
    fresh: StoredTokens,
    tokens: StoredTokens,
  ): Promise<void> {
    const store = this.multiAccountStore();
    try {
      const current = await store.readVaultFor(accountId);
      await store.saveAccount({
        ...(current ?? tokens),
        ...fresh,
        // Rotating refresh tokens die otherwise: keep the newest one
        // the refresh flow handed back (fresh.refreshToken, merged by
        // refreshStoredTokens), fall back to what the vault/propose
        // already had.
        refreshToken:
          fresh.refreshToken ?? current?.refreshToken ?? tokens.refreshToken,
      });
      logger.info(
        { accountId },
        "Stale access token healed via refresh; vault updated",
      );
    } catch (error) {
      // Persistence failing must not kill the in-flight request - the
      // response is real either way; next refresh run rewrites the vault.
      logger.warn({ error, accountId }, "Vault update after heal failed");
    }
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
      const limits = (await this.probeVaultAccount(accountId, (api) =>
        fetchUsageLimits(api),
      )) as Record<string, number | null> | null;
      if (limits && Object.keys(limits).length > 0)
        this.observeQuota(accountId, limits);
      return limits;
    } catch (error) {
      // Contact failure already recorded by probeVaultAccount's shared
      // failure path (markCheckFailed with the reason); probeAccountQuota
      // never throws further — quota display must not break the caller.
      // only logs. Values stay as last seen; the next successful probe
      // clears the flag.
      logger.warn({ error, accountId }, "Account quota probe failed");
      return null;
    }
  }

  /** Explorer pass for ONE account, used by the add-flow: the boot
   * walk covers everything present at boot, but a mid-session login
   * misses it entirely — without this run the new account never gets
   * its plan detected nor its official totals fed, and percent falls
   * back to the seeded maxObserved high-water mark (fresh-login 100%
   * lie). Fire-and-forget like the boot walk; failures are logged by
   * the explorer body itself. */
  async runEntitlementsExplorerForAccount(accountId: string): Promise<void> {
    const store = this.multiAccountStore();
    const meta = (await store.list().catch(() => [])).find(
      (a) => a.id === accountId,
    );
    if (!meta) return;
    try {
      const api = (await this.probeVaultAccount(meta.id, (api) =>
        Promise.resolve(api),
      )) as SessionApi | null;
      if (!api) return;
      await this.runEntitlementsExplorer(meta.id, api);
    } catch (error) {
      logger.warn(
        { accountId, error },
        "Entitlements explorer: failed for this account",
      );
    }
  }

  /** Shared context for the quota wrappers: look up the account's manifest
   * floors and the configured resume percents (same source every time).
   * Null when the manifest lookup fails — callers degrade to floorless
   * accounting (classic behavior). */
  private async quotaLockContext(accountId: string): Promise<{
    floors?: Partial<Record<QuotaBucketName, number>>;
    resumePercent: Partial<Record<QuotaBucketName, number>>;
  } | null> {
    const store = this.multiAccountStore();
    const meta = (await store.list()).find((a) => a.id === accountId);
    const cfg = getMultiAccountConfig();
    return {
      floors: meta?.floors,
      resumePercent: {
        lite: cfg.resumeLitePercent,
        max: cfg.resumeMaxPercent,
        images: cfg.resumeImagesPercent,
      },
    };
  }

  /** Public seams over the private quota wrappers — consumed by the
   * session pool so pooled clients credit usage to their OWN frozen
   * account id (same machinery, no duplicated lock-context logic). */
  observePublicQuota(
    accountId: string,
    limits: Record<string, number | null>,
  ): void {
    this.observeQuota(accountId, limits);
  }

  /** Drop a stale failed-contact stamp (checkError/checkErrorAt) after a
   * fresh sign-in or re-login proved the account works again. */
  clearAccountCheckError(accountId: string): void {
    this.quotaTracker?.clearCheckFailed(accountId);
  }

  markDepletedWithLocksPublic(
    accountId: string,
    bucket: QuotaBucketName,
  ): void {
    this.markDepletedWithLocks(accountId, bucket);
  }

  /** Exact box-burn seam for the session pool (credits the account whose
   * vault the pooled client runs on). */
  recordBoxBurnPublic(
    accountId: string,
    buckets: QuotaBucketName[],
    options?: { count?: number },
  ): void {
    this.quotaTracker?.recordBoxBurn(accountId, buckets, options);
  }

  /** Stored-token SessionApi with 401 self-heal, public seam for the
   * session pool (same builder the probe pipeline uses). */
  sessionApiForStoredTokens(
    tokens: StoredTokens,
    onStaleCredentials?: (fresh: StoredTokens) => Promise<void>,
    accountId?: string,
  ): Promise<SessionApi> {
    return this.sessionApiFor(tokens, onStaleCredentials, accountId);
  }

  /** 429-path depletion with resume-lock context (floors + percents from
   * the manifest/config, same source as observeQuota). */
  private markDepletedWithLocks(
    accountId: string,
    bucket: QuotaBucketName,
  ): void {
    if (!this.quotaTracker) return;
    void (async () => {
      try {
        const ctx = await this.quotaLockContext(accountId);
        this.quotaTracker?.markDepleted(accountId, bucket, {
          floor: ctx?.floors?.[bucket],
          resumePercent: ctx?.resumePercent[bucket],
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
        const ctx = await this.quotaLockContext(accountId);
        this.quotaTracker?.observe(accountId, limits, {
          floors: ctx?.floors,
          resumePercent: ctx?.resumePercent,
        });
      } catch {
        this.quotaTracker?.observe(accountId, limits);
      }
    })();
  }

  /** Single-account boot seed + entitlements explorer (GET ai/v1/limits
   * and core/v5/entitlements through the booted session's tokens). Runs
   * once; failures are silent — the next boot retries. */
  private async seedSingleAccountQuota(): Promise<void> {
    const id = this.activeAccountId ?? SINGLE_ACCOUNT_LEDGER_ID;
    try {
      const uid = this.authProvider?.getUid?.();
      const accessToken = this.authProvider?.getAccessToken?.();
      if (!uid || !accessToken) return;
      // Minimal credential view: the booted session's tokens come from
      // the live auth manager, not a stored vault - no refreshToken to
      // self-heal with, so this stays a plain read (single-account mode
      // has no roster to keep fresh anyway).
      const api = await this.sessionApiFor({
        method: "login",
        uid,
        accessToken,
        extractedAt: new Date().toISOString(),
      });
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
    const metas = await store.listAlive().catch(() => []);
    for (const meta of metas) {
      try {
        const api = (await this.probeVaultAccount(meta.id, (api) =>
          Promise.resolve(api),
        )) as SessionApi | null;
        if (!api) continue;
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
      // One catalog fetch per process: account-independent pricing data
      // that feeds the live plan-signature table (rescale-proof
      // detection). Skipped silently once a previous explorer run fed it.
      if (!this.catalogFed) {
        const catalog = await fetchRaw(api, ENDPOINT_PLAN_CATALOG);
        const rows = extractCatalogTotals(catalog);
        if (Object.keys(rows).length > 0) {
          feedPlanCatalogTotals(rows);
          this.catalogFed = true;
          logger.info(
            { rows },
            "Plan catalog explorer: live plan totals fed to tracker",
          );
        }
      }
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
    // Idempotence: an account switch re-runs initializeAuth while the
    // previous loop's timer is STILL ALIVE (dropSession only stops it
    // later, and the boot kick below fires synchronously). Without this
    // guard every switch would stack another timer AND re-kick the whole
    // roster immediately (dozens of
    // token rotations within a minute of switches). One loop per process.
    if (this.inactiveRefreshTimer) {
      logger.debug("Inactive-account refresh loop already running");
      return;
    }
    const intervalMs = authConfig.autoRefresh.intervalHours * 60 * 60 * 1000;
    // Boot kick: a server that restarts more often than the interval
    // would NEVER rotate inactive refresh tokens on the timer alone.
    // The kick goes through refreshInactiveAccounts, whose freshness
    // guard skips anything already rotated inside the interval window.
    void this.refreshInactiveAccounts();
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
    const accounts = await store.listAlive();
    // Freshness horizon: anything rotated more recently than the loop
    // interval is skipped. Rapid boots / account switches re-enter this
    // walk constantly; without the guard each entry re-rotates every
    // vault in reach — rotation churn with zero information gain.
    const intervalMs = authConfig.autoRefresh.intervalHours * 60 * 60 * 1000;
    const freshHorizon = Date.now() - intervalMs;
    for (const account of accounts) {
      if (await this.isServingAccount(account.id)) continue;
      if (
        account.lastRefreshAt &&
        Date.parse(account.lastRefreshAt) > freshHorizon
      ) {
        continue;
      }
      // Dead-vault breaker: a tripped account gets NO roster ticker
      // (idle poll excludes it in getAccounts; this is the inactive
      // refresh leg). It gets exactly ONE half-open retry after the
      // cooldown; a miss re-trips (via recordRefresh), a hit resets.
      if (isBreakerTripped(account)) {
        if (
          !isBreakerCooldownElapsed(account) ||
          isHalfOpenRetryInFlight(account)
        ) {
          continue;
        }
        // Grant the single half-open retry NOW: stamp the lease so a
        // racing second walk cannot double-fire, then fall through to
        // the normal refresh below.
        await store.stampHalfOpenRetry(account.id).catch(() => {});
        logger.info(
          { accountId: account.id },
          "Dead-vault breaker half-open: single retry granted",
        );
      }
      const tokens = await store.readVaultFor(account.id);
      if (!tokens) {
        // No vault = nothing to refresh = nothing that could ever trip
        // or clear the breaker; clear the half-open lease so a later
        // appearing vault gets its retry instead of being locked out.
        if (isBreakerTripped(account)) {
          await store.clearRefreshBreaker(account.id).catch(() => {});
        }
        continue;
      }
      try {
        // Shared refresh+merge+save (refreshStoredTokens owns the
        // newest-refresh-token policy); recordRefresh bookkeeps after.
        // saveAccount (upsert) resets the breaker counter on success.
        await store.saveAccount(await refreshStoredTokens(tokens));
        await store.recordRefresh(account.id, true);
        logger.info({ accountId: account.id }, "Inactive account refreshed");
      } catch (error) {
        const reason = errorMessage(error);
        await store.recordRefresh(account.id, false, reason).catch(() => {});
        // Surface rotation deaths (Proton 400s the old refresh token
        // when the same account logs in elsewhere) on the card: the
        // roster is the operator's only probe of a dead vault.
        this.quotaTracker?.markCheckFailed(
          account.id,
          `token refresh failed: ${reason.slice(0, 160)}`,
        );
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
    stopModelWindowRefresh();
    this.cleanupFetchAdapter?.();
  }
}
