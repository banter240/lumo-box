/**
 * AccountStore — multi-account vault façade.
 *
 * Storage layout (auth.multiAccount.enabled):
 *   <sessions dir>/accounts.json          manifest (ids/labels only, no secrets)
 *   <sessions dir>/accounts/<id>/vault.enc per-account encrypted vault
 *
 * The vault key stays GLOBAL (encryption protects at rest; separation is
 * done by directory + manifest). All writes are serialized through a
 * promise chain so concurrent sign-ins can never interleave.
 */

import { existsSync, renameSync, mkdirSync, rmSync, readdirSync } from "fs";
import { dirname, join } from "path";
import { logger } from "../../app/logger.js";
import { authConfig, getMultiAccountConfig } from "../../app/config.js";
import { AUTH } from "../../app/const.js";
import { resolveDataPath } from "../../app/paths.js";
import {
  readVault,
  writeVault,
  deleteVault,
  configuredVault,
} from "../vault/index.js";
import type { VaultKeyConfig } from "../vault/index.js";
import { hasProtonSyncKeys } from "../sync-capability.js";
import type { StoredTokens } from "../types.js";
import type { PlanName, QuotaBucketName } from "./plans.js";
import { QUOTA_BUCKETS } from "./plans.js";
import { isPermanentRefreshFailure } from "../token-refresh.js";
/** Consecutive background refresh failures that trip the dead-vault
 * circuit breaker. Two strikes: one can be a blip, two in a row while
 * rotating tokens mean the refresh token is rotting. */
export const DEAD_VAULT_TRIP_THRESHOLD = 2;
/** Cooldown after a trip: the account gets ONE half-open retry after
 * this window, then the breaker re-arms (or resets on success). */
export const DEAD_VAULT_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/**
 * Dead-vault circuit breaker predicates (ONE definition — the refresh
 * loop and the scanner roster compose these instead of re-spelling the
 * manifest semantics).
 */
export function isBreakerTripped(meta: {
  refreshFailures?: number;
  breakerTrippedAt?: string;
}): boolean {
  // The timestamp IS the trip state: recordRefresh sets it when the
  // counter crosses the threshold OR a permanent failure strikes early
  // (count 1). Reset paths (success, re-login) delete it. Testing the
  // counter too would miss the permanent-failure early trip, where the
  // count legitimately sits below the threshold.
  return !!meta.breakerTrippedAt;
}

export function isBreakerCooldownElapsed(
  meta: {
    breakerTrippedAt?: string;
  },
  now: number = Date.now(),
): boolean {
  if (!meta.breakerTrippedAt) return false;
  const at = Date.parse(meta.breakerTrippedAt);
  if (Number.isNaN(at)) return false;
  return now - at >= DEAD_VAULT_COOLDOWN_MS;
}

export function isHalfOpenRetryInFlight(meta: {
  breakerRetryAt?: string;
}): boolean {
  return !!meta.breakerRetryAt;
}
import {
  moveServingPointer,
  resolveServingMap,
  type ServingMap,
} from "./serving.js";
import {
  readManifest,
  writeManifest,
  emptyManifest,
  type AccountMeta,
  type AccountsManifest,
} from "./manifest.js";

export class MaxAccountsError extends Error {
  readonly code = "MAX_ACCOUNTS_REACHED";
  constructor(maxAccounts: number, id: string) {
    super(
      `Account limit reached (${maxAccounts}). ` +
        `Remove an account before adding ${id}.`,
    );
    this.name = "MaxAccountsError";
  }
}

/** Derive the account id: userKeys[0].ID when present, else uid. */
export function accountIdFromTokens(tokens: StoredTokens): string {
  return sanitizeAccountId(tokens.userKeys?.[0]?.ID ?? tokens.uid);
}

/**
 * Pick the account to boot from: prefer the requested/active id when its
 * vault slot is readable, else the first readable slot in roster order.
 * Null when no account has a vault on disk. Pure so the boot-on-stale-
 * manifest fallback is testable without constructing an Application.
 */
export function chooseBootAccountId(
  accounts: Pick<AccountMeta, "id">[],
  activeId: string | null,
  hasVault: (id: string) => boolean,
  requestedId?: string,
): string | null {
  if (requestedId && hasVault(requestedId)) return requestedId;
  if (activeId && hasVault(activeId)) return activeId;
  for (const account of accounts) {
    if (hasVault(account.id)) return account.id;
  }
  return null;
}

/**
 * Account ids become directory names. Anything outside a conservative
 * safe set is hex-encoded with a prefix so collisions remain impossible.
 */
export function sanitizeAccountId(raw: string): string {
  if (/^[A-Za-z0-9_-]{1,64}$/.test(raw)) return raw;
  return `x-${Buffer.from(raw, "utf8").toString("hex").slice(0, 120)}`;
}

export function defaultLabelFor(id: string): string {
  return `Account ${id.slice(0, 8)}`;
}

/**
 * Finalize freshly extracted login tokens — the ONE home for the expiry
 * stamp + local-key fallback both login paths share (rclone paste and
 * the desktop fork flow):
 *
 * - stamps expiresAt with the conservative default TTL when missing
 *   (unified validity checking relies on it);
 * - when the tokens carry no usable keys but a keyPassword, generates
 *   local-only keys so persistence works without sync. Gate:
 *   `requireProtonSyncKeys` (desktop) regenerates whenever the keys are
 *   not REAL Proton sync keys; the default (rclone) regenerates only
 *   when there are no userKeys at all — regenerated keys carry fresh
 *   IDs, which would break rclone's userKey-ID lineage match.
 *
 * Mutates and returns the same object.
 */
export async function finalizeAuthTokens(
  tokens: StoredTokens,
  keyPassword?: string,
  opts: { requireProtonSyncKeys?: boolean } = {},
): Promise<StoredTokens> {
  if (!tokens.expiresAt) {
    tokens.expiresAt = new Date(
      Date.now() + AUTH.DEFAULT_ACCESS_TOKEN_TTL_SEC * 1000,
    ).toISOString();
  }
  const needsLocalKeys = opts.requireProtonSyncKeys
    ? !hasProtonSyncKeys(tokens)
    : !tokens.userKeys?.length;
  if (needsLocalKeys && keyPassword) {
    const { generateLocalKeys } = await import("../key-generator.js");
    const generated = await generateLocalKeys(keyPassword);
    tokens.userKeys = generated.userKeys;
    tokens.masterKeys = generated.masterKeys;
    logger.info("Generated local encryption keys (sync disabled)");
  }
  return tokens;
}

/**
 * Persist extracted tokens, routing through the AccountStore — ONE home
 * for the save+log tail every extraction path shares (rclone duplicated
 * it for multi/single-account; desktop-login ran the same store save).
 * Multi-account upserts into `reuseId` (rclone's uid churns per login);
 * `legacyVault` writes the legacy vault file instead of a slot (rclone
 * with multiAccount disabled). Disabled multi-account still routes
 * through the store otherwise (single-account mode = the multi-account
 * machinery with maxAccounts=1 in spirit) — the legacy vault stays a
 * pure migration input.
 */
export async function persistExtractedTokens(
  tokens: StoredTokens,
  options: {
    /** EXISTING account id to upsert into (uid-less methods). */
    reuseId?: string;
    /** Write the legacy vault file instead of a store slot. */
    legacyVault?: boolean;
    /** Extra structured fields for the save/complete log lines. */
    logFields?: Record<string, unknown>;
  } = {},
): Promise<SaveAccountResult | { vaultPath: string }> {
  const { reuseId, legacyVault, logFields } = options;
  if (legacyVault) {
    const { vaultPath, keyConfig } = configuredVault();
    await writeVault(vaultPath, tokens, keyConfig);
    logger.info({ vaultPath, ...logFields }, "Tokens saved to encrypted vault");
    logger.info(
      {
        uid: tokens.uid.slice(0, 12) + "...",
        hasKeyPassword: !!tokens.keyPassword,
        ...logFields,
      },
      "Extraction complete",
    );
    return { vaultPath };
  }
  const multiAccount = getMultiAccountConfig();
  const store = new AccountStore(
    multiAccount.enabled ? multiAccount.maxAccounts : 1,
  );
  const result = await store.saveAccount(tokens, reuseId);
  logger.info(
    { accountId: result.id, ...logFields },
    "Tokens saved to encrypted vault",
  );
  logger.info(
    {
      uid: tokens.uid.slice(0, 12) + "...",
      hasKeyPassword: !!tokens.keyPassword,
      ...logFields,
    },
    "Extraction complete",
  );
  return result;
}

export interface AccountStorePaths {
  manifestPath: string;
  accountsDir: string;
  legacyVaultPath: string;
}

/** Manifest + accounts dir sit next to the configured legacy vault. */
export function accountStorePaths(): AccountStorePaths {
  const legacyVaultPath = resolveDataPath(authConfig.vault.path);
  const accountsDir = join(dirname(legacyVaultPath), "accounts");
  return {
    manifestPath: join(dirname(legacyVaultPath), "accounts.json"),
    accountsDir,
    legacyVaultPath,
  };
}

export interface SaveAccountResult {
  id: string;
  isNew: boolean;
}

export class AccountStore {
  private readonly paths: AccountStorePaths;
  private readonly maxAccounts: number;
  private readonly keyConfigOverride?: VaultKeyConfig;
  private chain: Promise<unknown> = Promise.resolve();
  private migrated = false;

  constructor(maxAccounts: number, keyConfigOverride?: VaultKeyConfig) {
    this.paths = accountStorePaths();
    this.maxAccounts = maxAccounts;
    this.keyConfigOverride = keyConfigOverride;
  }

  /**
   * Serialize a write through the in-module promise chain so two
   * simultaneous sign-ins can never interleave manifest read/modify/write.
   */
  private enqueue<T>(op: () => Promise<T> | T): Promise<T> {
    const run = this.chain.then(op, op);
    // Errors must not poison the chain for later writers.
    this.chain = run.catch(() => {});
    return run;
  }

  private keyConfig(): VaultKeyConfig {
    return this.keyConfigOverride ?? configuredVault().keyConfig;
  }

  vaultPathFor(id: string): string {
    return resolveDataPath(join(this.paths.accountsDir, id, "vault.enc"));
  }

  manifestPath(): string {
    return this.paths.manifestPath;
  }

  /**
   * One-time legacy migration, run when the manifest is missing.
   * Crash-safe/idempotent; the manifest is written LAST so its presence
   * is the "migration done" marker.
   */
  private async ensureMigrated(): Promise<void> {
    if (this.migrated) return;
    this.migrated = true;
    const { manifestPath, legacyVaultPath } = this.paths;
    if (existsSync(manifestPath)) return;

    if (existsSync(legacyVaultPath)) {
      const tokens = await readVault(legacyVaultPath, this.keyConfig());
      const id = accountIdFromTokens(tokens);
      const slotPath = this.vaultPathFor(id);

      if (!existsSync(slotPath)) {
        const slotDir = dirname(slotPath);
        if (!existsSync(slotDir)) {
          mkdirSync(slotDir, { recursive: true });
        }
        renameSync(legacyVaultPath, slotPath);
        logger.info(
          { id, from: legacyVaultPath, to: slotPath },
          "Legacy vault migrated into account slot",
        );
      } else {
        // A previous run moved the file but crashed before the manifest.
        await deleteVault(legacyVaultPath);
      }

      writeManifest(manifestPath, this.manifestFromSlot(id, tokens));
      logger.info(
        { activeId: id },
        "Multi-account manifest created from legacy vault",
      );
      return;
    }

    // Crash recovery: slots exist but no manifest — adopt every vault
    // found on disk.
    const accounts: AccountsManifest["accounts"] = [];
    if (existsSync(this.paths.accountsDir)) {
      for (const id of readdirSync(this.paths.accountsDir)) {
        const slotPath = this.vaultPathFor(id);
        if (!existsSync(slotPath)) continue;
        const tokens = await readVault(slotPath, this.keyConfig());
        accounts.push(this.manifestEntryFromTokens(id, tokens));
      }
    }
    if (!accounts.length) return;
    writeManifest(manifestPath, {
      ...emptyManifest(),
      activeId: accounts[0].id,
      accounts,
    });
    logger.info(
      { count: accounts.length },
      "Multi-account manifest rebuilt from account slots",
    );
  }

  private manifestEntryFromTokens(
    id: string,
    tokens: StoredTokens,
  ): AccountMeta {
    return {
      id,
      label: defaultLabelFor(id),
      userId: tokens.userKeys?.[0]?.ID ?? tokens.uid,
      protonUserId: tokens.protonUserId,
      method: tokens.method,
      createdAt: tokens.extractedAt,
      lastRefreshAt: tokens.extractedAt,
    };
  }

  private manifestFromSlot(id: string, tokens: StoredTokens): AccountsManifest {
    return {
      ...emptyManifest(),
      activeId: id,
      accounts: [this.manifestEntryFromTokens(id, tokens)],
    };
  }

  async list(): Promise<AccountMeta[]> {
    await this.ensureMigrated();
    const manifest = readManifest(this.paths.manifestPath) ?? emptyManifest();
    return manifest.accounts;
  }

  async getActiveAccountId(): Promise<string | null> {
    await this.ensureMigrated();
    const manifest = readManifest(this.paths.manifestPath) ?? emptyManifest();
    return manifest.activeId;
  }

  /** Fully derived serving map (absent/partial keys collapse to activeId —
   * account semantics). One read point for pointer resolution. */
  async getServingMap(): Promise<ServingMap> {
    await this.ensureMigrated();
    const manifest = readManifest(this.paths.manifestPath) ?? emptyManifest();
    return resolveServingMap(manifest.serving, manifest.activeId);
  }

  /**
   * Upsert by account id: a re-login of the same account rotates its
   * tokens in place, never duplicates. New account + full cap ->
   * MaxAccountsError.
   *
   * reuseId: an EXISTING account id to upsert into when the tokens carry
   * no stable id of their own (rclone: the uid changes every login).
   *
   * First-ever account becomes the active one so the boot path finds a
   * vault on a fresh install.
   */
  async saveAccount(
    tokens: StoredTokens,
    reuseId?: string,
  ): Promise<SaveAccountResult> {
    return this.enqueue(async () => {
      await this.ensureMigrated();
      const id = reuseId
        ? sanitizeAccountId(reuseId)
        : accountIdFromTokens(tokens);
      const manifest = readManifest(this.paths.manifestPath) ?? emptyManifest();
      const existing = manifest.accounts.find((a) => a.id === id);

      if (
        !existing &&
        this.maxAccounts > 0 &&
        manifest.accounts.length >= this.maxAccounts
      ) {
        throw new MaxAccountsError(this.maxAccounts, id);
      }

      if (!existing) {
        manifest.accounts.push(this.manifestEntryFromTokens(id, tokens));
        if (!manifest.activeId) {
          manifest.activeId = id;
        }
      } else {
        existing.method = tokens.method;
        existing.lastRefreshAt = tokens.extractedAt;
        if (tokens.protonUserId) existing.protonUserId = tokens.protonUserId;
        delete existing.lastRefreshFailure;
        // Re-login (upsert path): fresh tokens prove the vault is alive.
        // The dead-vault breaker resets IMMEDIATELY — the counter must
        // never outlive its evidence.
        delete existing.refreshFailures;
        delete existing.breakerTrippedAt;
        delete existing.breakerRetryAt;
      }

      const slotPath = this.vaultPathFor(id);
      await writeVault(slotPath, tokens, this.keyConfig());
      writeManifest(this.paths.manifestPath, manifest);
      logger.info(
        { accountId: id, isNew: !existing, slotPath },
        "Account tokens saved",
      );
      return { id, isNew: !existing };
    });
  }

  async deleteAccount(id: string): Promise<void> {
    await this.enqueue(async () => {
      await this.ensureMigrated();
      const manifest = readManifest(this.paths.manifestPath);
      if (!manifest) return;
      const remaining = manifest.accounts.filter((a) => a.id !== id);
      if (remaining.length === manifest.accounts.length) return;

      await deleteVault(this.vaultPathFor(id));
      const slotDir = join(this.paths.accountsDir, id);
      try {
        rmSync(slotDir, { recursive: true });
      } catch (error) {
        logger.warn({ error, slotDir }, "Could not remove account directory");
      }
      manifest.accounts = remaining;
      if (manifest.activeId === id) {
        manifest.activeId = remaining[0]?.id ?? null;
      }
      // Per-tier pointers must never dangle on a removed account; a
      // removed holder falls back to the (possibly reassigned) home.
      if (manifest.serving) {
        for (const bucket of QUOTA_BUCKETS) {
          if (manifest.serving[bucket] === id) delete manifest.serving[bucket];
        }
        if (Object.keys(manifest.serving).length === 0) delete manifest.serving;
      }
      writeManifest(this.paths.manifestPath, manifest);
      logger.info({ accountId: id }, "Account deleted");
    });
  }

  async activate(id: string): Promise<void> {
    await this.enqueue(async () => {
      await this.ensureMigrated();
      const manifest = readManifest(this.paths.manifestPath);
      if (!manifest || !manifest.accounts.some((a) => a.id === id)) {
        throw new Error(`Unknown account: ${id}`);
      }
      manifest.activeId = id;
      writeManifest(this.paths.manifestPath, manifest);
      logger.info({ accountId: id }, "Account activated");
    });
  }

  /** Move the per-tier serving pointer for one bucket. Single mutation
   * path for bucket routing (auth.multiAccount.routing: "bucket") — the
   * pure reducer decides what the move means; persistence and logging
   * live here. Account-mode callers never invoke this (their activate()
   * write keeps the all-equal invariant automatically). */
  async activateServing(bucket: QuotaBucketName, id: string): Promise<void> {
    await this.enqueue(async () => {
      await this.ensureMigrated();
      const manifest = readManifest(this.paths.manifestPath);
      if (!manifest || !manifest.accounts.some((a) => a.id === id)) {
        throw new Error(`Unknown account: ${id}`);
      }
      const next = moveServingPointer("bucket", bucket, id, {
        serving: resolveServingMap(manifest.serving, manifest.activeId),
        activeId: manifest.activeId,
      });
      manifest.serving = next.serving as Partial<
        Record<QuotaBucketName, string>
      >;
      if (manifest.activeId === null && next.serving[bucket] === null) {
        manifest.activeId = id;
      }
      writeManifest(this.paths.manifestPath, manifest);
      logger.info({ bucket, accountId: id }, "Serving pointer moved");
    });
  }

  /**
   * Shared manifest-mutation skeleton: serialize → migrate → read → find
   * the entry (throw on unknown id unless `missingOk`) → mutate → write
   * back → optional log. Every single-field manifest mutation goes
   * through here.
   */
  private async withManifestEntry<T>(
    id: string,
    mutate: (entry: AccountMeta, manifest: AccountsManifest) => T,
    log?: (result: T) => { message: string; fields: Record<string, unknown> },
    opts: { missingOk?: boolean; skipMigration?: boolean } = {},
  ): Promise<T> {
    return this.enqueue(async () => {
      if (!opts.skipMigration) await this.ensureMigrated();
      const manifest = readManifest(this.paths.manifestPath);
      const entry = manifest?.accounts.find((a) => a.id === id);
      if (!entry) {
        if (opts.missingOk) return undefined as T;
        throw new Error(`Unknown account: ${id}`);
      }
      const result = mutate(entry, manifest!);
      writeManifest(this.paths.manifestPath, manifest!);
      if (log) {
        const { message, fields } = log(result);
        logger.info({ accountId: id, ...fields }, message);
      }
      return result;
    });
  }

  /**
   * Rename an account: cosmetic label only (ids/slots/vaults never
   * change — the id is directory name, key material and metric label).
   */
  async renameAccount(id: string, rawLabel: string): Promise<string> {
    return this.withManifestEntry(
      id,
      (entry) => {
        const label = rawLabel.trim().slice(0, 60);
        if (!label) throw new Error("Account label must not be empty");
        entry.label = label;
        return label;
      },
      (label) => ({ message: "Account renamed", fields: { label } }),
    );
  }

  /** Set the Proton UserID on an account (manifest metadata only). */
  async setAccountProtonUserId(id: string, protonUserId: string): Promise<void> {
    await this.withManifestEntry(
      id,
      (entry) => {
        entry.protonUserId = protonUserId;
      },
      () => ({ message: "Account Proton user id recorded", fields: {} }),
    );
  }

  /** Set the plan on an account (manifest metadata only). Unknown ids
   * and invalid plan names are refused. */
  async setAccountPlan(id: string, plan: PlanName): Promise<void> {
    await this.withManifestEntry(
      id,
      (entry) => {
        entry.plan = plan;
      },
      () => ({ message: "Account plan set", fields: { plan } }),
    );
  }

  /** Set per-bucket reservation floors: quota at or below these counts as
   * depleted for the box, keeping the remainder for other clients. Zero
   * is the default; partial records override only the named buckets.
   * Values are sanitized to integers >= 0. */
  async setAccountFloors(
    id: string,
    floors: Partial<Record<QuotaBucketName, number>>,
  ): Promise<void> {
    const clean: Partial<Record<QuotaBucketName, number>> = {};
    for (const bucket of QUOTA_BUCKETS) {
      const value = floors[bucket];
      if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
        clean[bucket] = value;
      }
    }
    await this.withManifestEntry(
      id,
      (entry) => {
        entry.floors = clean;
      },
      () => ({ message: "Account floors set", fields: { floors: clean } }),
    );
  }

  /** Failover opt-out: false excludes this account from the failover
   * rotation and the re-probe recovery hunt. undefined = enabled. */
  async setAccountFailover(id: string, enabled: boolean): Promise<void> {
    const flag = enabled === true;
    await this.withManifestEntry(
      id,
      (entry) => {
        // Drop the key when (re-)enabled so the manifest stays minimal.
        if (flag) delete entry.failover;
        else entry.failover = false;
      },
      () => ({
        message: "Account failover participation set",
        fields: { failover: flag },
      }),
    );
  }

  /** Move an account within the roster; the order decides which account
   * the quota failover picks next. Bounds-clamped, no-op at the edges. */
  async reorderAccount(id: string, delta: -1 | 1): Promise<void> {
    return this.enqueue(async () => {
      await this.ensureMigrated();
      const manifest = readManifest(this.paths.manifestPath);
      if (!manifest) return;
      const at = manifest.accounts.findIndex((a) => a.id === id);
      if (at === -1) return;
      const to = at + delta;
      if (to < 0 || to >= manifest.accounts.length) return;
      const [moved] = manifest.accounts.splice(at, 1);
      manifest.accounts.splice(to, 0, moved);
      writeManifest(this.paths.manifestPath, manifest);
      logger.info(
        { accountId: id, from: at, to },
        "Account reordered (roster position)",
      );
    });
  }

  /** Make this account the DEFAULT account: the first failover target
   * and the balanced drain's endpoint. Exactly one account may carry
   * the flag — setting it clears the previous holder. */
  async setAccountPrimary(id: string): Promise<void> {
    await this.withManifestEntry(
      id,
      (entry, manifest) => {
        for (const a of manifest.accounts) {
          if (a.id === id) a.primary = true;
          else delete a.primary;
        }
        void entry;
      },
      () => ({
        message: "Account set as home (primary failover target)",
        fields: {},
      }),
    );
  }

  async activeVaultPath(): Promise<string | null> {
    await this.ensureMigrated();
    const manifest = readManifest(this.paths.manifestPath);
    if (!manifest?.activeId) return null;
    return this.vaultPathFor(manifest.activeId);
  }

  async readActiveVault(): Promise<StoredTokens | null> {
    const path = await this.activeVaultPath();
    if (!path || !existsSync(path)) return null;
    return readVault(path, this.keyConfig());
  }

  async readVaultFor(id: string): Promise<StoredTokens | null> {
    const path = this.vaultPathFor(id);
    if (!existsSync(path)) return null;
    return readVault(path, this.keyConfig());
  }

  /** True when the account's vault slot file exists on disk. */
  hasVault(id: string): boolean {
    return existsSync(this.vaultPathFor(id));
  }

  /**
   * Drop manifest entries whose vault slot file is gone (e.g. the active
   * account's vault was deleted by invalidateSession, or a slot dir was
   * removed by hand). Keeps activeId on a remaining account and clears
   * per-tier serving pointers that would dangle. Returns removed ids.
   */
  async pruneDeadAccounts(): Promise<string[]> {
    return this.enqueue(async () => {
      await this.ensureMigrated();
      const manifest = readManifest(this.paths.manifestPath);
      if (!manifest) return [];
      const alive = manifest.accounts.filter((a) =>
        existsSync(this.vaultPathFor(a.id)),
      );
      const dead = manifest.accounts.filter(
        (a) => !existsSync(this.vaultPathFor(a.id)),
      );
      if (dead.length === 0) return [];
      manifest.accounts = alive;
      if (manifest.activeId && !alive.some((a) => a.id === manifest.activeId)) {
        manifest.activeId = alive[0]?.id ?? null;
      }
      if (manifest.serving) {
        for (const bucket of QUOTA_BUCKETS) {
          const holder = manifest.serving[bucket];
          if (holder && !alive.some((a) => a.id === holder)) {
            delete manifest.serving[bucket];
          }
        }
        if (Object.keys(manifest.serving).length === 0) delete manifest.serving;
      }
      writeManifest(this.paths.manifestPath, manifest);
      logger.warn(
        { removed: dead.map((a) => a.id), activeId: manifest.activeId },
        "Pruned accounts with missing vault slots",
      );
      return dead.map((a) => a.id);
    });
  }

  /**
   * Record the outcome of a background refresh in manifest metadata.
   * Failures never delete an inactive account's vault; deletion only
   * happens on explicit user action.
   *
   * Dead-vault circuit breaker bookkeeping: consecutive failures count
   * up (trip at DEAD_VAULT_TRIP_THRESHOLD), success resets everything.
   * A permanent-failure signal trips EARLY — Proton already declared
   * the token unusable, waiting for the second strike is theater.
   */
  async recordRefresh(
    id: string,
    ok: boolean,
    failure?: string,
  ): Promise<void> {
    const permanentlyDead =
      !ok &&
      failure !== undefined &&
      isPermanentRefreshFailure(new Error(failure));
    await this.withManifestEntry(
      id,
      (entry) => {
        entry.lastRefreshAt = new Date().toISOString();
        if (ok) {
          delete entry.lastRefreshFailure;
          delete entry.refreshFailures;
          delete entry.breakerTrippedAt;
          delete entry.breakerRetryAt;
        } else {
          entry.lastRefreshFailure = failure ?? "unknown error";
          entry.refreshFailures = (entry.refreshFailures ?? 0) + 1;
          delete entry.breakerRetryAt;
          if (
            permanentlyDead ||
            entry.refreshFailures >= DEAD_VAULT_TRIP_THRESHOLD
          ) {
            // A failed half-open retry re-trips with a FRESH cooldown:
            // the old breakerTrippedAt is already cooldown-elapsed, so
            // keeping it would immediately grant the next half-open
            // probe and the breaker would never actually hold. Guarantee
            // strict monotonicity: when Date.now() yields the same
            // millisecond as the previous trip, bump by 1ms so the new
            // stamp always lands after the old one.
            const now = Date.now();
            const prevAt = Date.parse(entry.breakerTrippedAt ?? "");
            entry.breakerTrippedAt = new Date(
              Math.max(now, Number.isNaN(prevAt) ? now : prevAt + 1),
            ).toISOString();
            logger.warn(
              { accountId: id, failures: entry.refreshFailures },
              permanentlyDead
                ? "Circuit breaker tripped (permanent refresh failure)"
                : "Circuit breaker tripped (consecutive refresh failures)",
            );
          }
        }
      },
      undefined,
      // Background refresh bookkeeping predates the migration gate and
      // tolerates a missing entry/manifest; keep that leniency.
      { missingOk: true, skipMigration: true },
    );
  }

  /** Stamp the single half-open retry lease (breaker cooldown elapsed):
   * one probe is granted, no second one before its outcome lands. */
  async stampHalfOpenRetry(id: string): Promise<void> {
    await this.withManifestEntry(
      id,
      (entry) => {
        entry.breakerRetryAt = new Date().toISOString();
      },
      undefined,
      { missingOk: true, skipMigration: true },
    );
  }

  /** Clear the dead-vault breaker state for one account. The re-login
   * path (saveAccount upsert) calls this: fresh tokens prove the vault
   * is alive, the counter must never outlive its evidence. */
  async clearRefreshBreaker(id: string): Promise<void> {
    await this.withManifestEntry(
      id,
      (entry) => {
        delete entry.refreshFailures;
        delete entry.breakerTrippedAt;
        delete entry.breakerRetryAt;
      },
      undefined,
      { missingOk: true, skipMigration: true },
    );
  }
}
