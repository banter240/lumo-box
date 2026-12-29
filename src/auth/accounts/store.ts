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
import { accountIdentity, sanitizeUserKeys } from "../user-key-health.js";
import type { StoredTokens } from "../types.js";
import type { PlanName, QuotaBucketName } from "./plans.js";
import { QUOTA_BUCKETS } from "./plans.js";
import { isPermanentRefreshFailure } from "../token-refresh.js";
import {
  moveServingPointer,
  resolveServingMap,
  type ServingMap,
} from "./serving.js";
import { readJsonFile, writeJsonFileAtomic } from "../../app/json-file.js";
import {
  emptyPrefsFile,
  prefsKeysFor,
  sanitizePrefs,
  type AccountPrefs,
  type AccountPrefsFile,
  type IdentitySource,
} from "./prefs.js";
import {
  readManifest,
  writeManifest,
  emptyManifest,
  dropDanglingServingPointers,
  type AccountMeta,
  type AccountsManifest,
} from "./manifest.js";

import {
  DEAD_VAULT_TRIP_THRESHOLD,
  aliveAccounts,
  deadAccountError,
  isDeadAccount,
} from "./dead-vault-breaker.js";

export {
  DEAD_VAULT_TRIP_THRESHOLD,
  DEAD_VAULT_COOLDOWN_MS,
  isBreakerTripped,
  isBreakerCooldownElapsed,
  isHalfOpenRetryInFlight,
  isDeadAccount,
  aliveAccounts,
  deadAccountError,
} from "./dead-vault-breaker.js";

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

/** Derive the account id: the pinned identity, else userKeys[0].ID, else uid. */
export function accountIdFromTokens(tokens: StoredTokens): string {
  return sanitizeAccountId(accountIdentity(tokens));
}

/** Identities a set of tokens proves: Proton UserID, the pinned identity,
 * EVERY PGP key id the login returned (a re-login can add a new primary
 * key, so only the first is not enough) and the session uid. */
export function tokenIdentities(tokens: StoredTokens): Set<string> {
  const ids = [
    tokens.protonUserId,
    tokens.identityId,
    ...(tokens.userKeys ?? []).map((k) => k.ID),
    tokens.uid,
  ];
  return new Set(
    ids.filter((v): v is string => typeof v === "string" && v.length > 0),
  );
}

/** Narrow a manifest entry to identities it can prove on its own. */
function entryIdentities(entry: {
  protonUserId?: string;
  userId?: string;
}): string[] {
  return [entry.protonUserId, entry.userId].filter(
    (v): v is string => typeof v === "string" && v.length > 0,
  );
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
  // Pin the identity from the primary key id and drop unusable user keys
  // before local-key fallback can replace the list.
  await sanitizeUserKeys(tokens);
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
  /** Hashed-identity preference store (account-prefs.json). */
  prefsPath?: string;
  accountsDir: string;
  legacyVaultPath: string;
}

/** Manifest + accounts dir sit next to the configured legacy vault. */
export function accountStorePaths(): AccountStorePaths {
  const legacyVaultPath = resolveDataPath(authConfig.vault.path);
  const accountsDir = join(dirname(legacyVaultPath), "accounts");
  return {
    manifestPath: join(dirname(legacyVaultPath), "accounts.json"),
    prefsPath: join(dirname(legacyVaultPath), "account-prefs.json"),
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

  /** Per-identity preferences (hashed identity key). Deleted accounts
   * lose their entry in deleteAccount — delete means delete. */
  private readPrefsFile(): AccountPrefsFile {
    const prefsPath = this.paths.prefsPath;
    if (!prefsPath) return emptyPrefsFile();
    const raw = readJsonFile<AccountPrefsFile | null>(prefsPath, null);
    if (!raw || raw.version !== 1 || typeof raw.entries !== "object") {
      return emptyPrefsFile();
    }
    return raw;
  }

  private writePrefsFile(file: AccountPrefsFile): void {
    if (this.paths.prefsPath) {
      writeJsonFileAtomic(this.paths.prefsPath, file, 0o600);
    }
  }

  /** Persist an account's current prefs under every hashed identity it
   * carries, so a later re-add (or re-login after a tombstone) restores
   * them even when only one identity is known at that point. */
  private rememberPrefs(entry: AccountMeta & Partial<IdentitySource>): void {
    const keys = prefsKeysFor(entry);
    if (!keys.length) return;
    const file = this.readPrefsFile();
    for (const key of keys) {
      const merged = sanitizePrefs({
        ...file.entries[key],
        ...(entry.label ? { label: entry.label } : {}),
        ...(entry.floors ? { floors: entry.floors } : {}),
        ...(entry.failover === false ? { failover: false } : {}),
      });
      // An enabled failover is the default: never store `true` (keeps the
      // file minimal and lets a default always win).
      if (entry.failover !== false) delete merged.failover;
      if (!Object.keys(merged).length) {
        delete file.entries[key];
      } else {
        file.entries[key] = merged;
      }
    }
    this.writePrefsFile(file);
  }

  /** First stored prefs matching any of the account's hashed identities. */
  private savedPrefsFor(
    source: AccountMeta & Partial<IdentitySource>,
  ): AccountPrefs | undefined {
    const file = this.readPrefsFile();
    for (const key of prefsKeysFor(source)) {
      const hit = file.entries[key];
      if (hit) return sanitizePrefs(hit);
    }
    return undefined;
  }

  private forgetPrefs(entry: AccountMeta & Partial<IdentitySource>): void {
    const file = this.readPrefsFile();
    let changed = false;
    for (const key of prefsKeysFor(entry)) {
      if (key in file.entries) {
        delete file.entries[key];
        changed = true;
      }
    }
    if (changed) this.writePrefsFile(file);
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
      userId: accountIdentity(tokens),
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

  /** Alive (non-dead) accounts only — the roster view every routing,
   * failover, balance and polling path consumes. Dead tombstones stay
   * out of it; the account board reads list() to show them. */
  async listAlive(): Promise<AccountMeta[]> {
    return aliveAccounts(await this.list());
  }

  /** Mark one manifest entry dead in place and hand the active/serving
   * pointers to the next alive account. Shared by markDead and the
   * missing-vault sweep. Returns true when the entry was not dead yet. */
  private tombstoneEntry(
    manifest: AccountsManifest,
    entry: AccountMeta,
    reason?: string,
  ): boolean {
    const wasDead = isDeadAccount(entry);
    entry.dead = true;
    entry.deadAt = entry.deadAt ?? new Date().toISOString();
    if (reason) entry.deadReason = reason.slice(0, 200);
    const isAlive = (candidate: string) =>
      candidate !== entry.id &&
      manifest.accounts.some((a) => a.id === candidate && !isDeadAccount(a));
    const nextAlive =
      manifest.accounts.find((a) => a.id !== entry.id && !isDeadAccount(a))
        ?.id ?? null;
    if (manifest.activeId === entry.id) manifest.activeId = nextAlive;
    if (manifest.activeId && !isAlive(manifest.activeId)) {
      manifest.activeId = nextAlive;
    }
    dropDanglingServingPointers(manifest, (holder) => isAlive(holder));
    return !wasDead;
  }

  /** Mark an account dead (vault/session unusable). The tombstone stays
   * in the manifest so the account board can offer Relogin; re-login of
   * the same account id (saveAccount upsert) clears it. */
  async markDead(id: string, reason?: string): Promise<void> {
    await this.enqueue(async () => {
      await this.ensureMigrated();
      const manifest = readManifest(this.paths.manifestPath);
      const entry = manifest?.accounts.find((a) => a.id === id);
      if (!manifest || !entry) return;
      this.tombstoneEntry(manifest, entry, reason);
      writeManifest(this.paths.manifestPath, manifest);
      logger.warn(
        { accountId: id, activeId: manifest.activeId },
        "Account marked dead",
      );
    });
  }

  /** Clear the dead tombstone (re-login / successful heal). */
  async clearDead(id: string): Promise<void> {
    await this.withManifestEntry(
      id,
      (entry) => {
        delete entry.dead;
        delete entry.deadAt;
        delete entry.deadReason;
      },
      undefined,
      { missingOk: true, skipMigration: true },
    );
  }

  async getActiveAccountId(): Promise<string | null> {
    await this.ensureMigrated();
    const manifest = readManifest(this.paths.manifestPath) ?? emptyManifest();
    const active = manifest.accounts.find((a) => a.id === manifest.activeId);
    if (active && !isDeadAccount(active)) return active.id;
    // Dead or dangling active pointer: the first alive account is the
    // active one (a dead account never holds the home pointer).
    return manifest.accounts.find((a) => !isDeadAccount(a))?.id ?? null;
  }

  /** Fully derived serving map (absent/partial keys collapse to activeId —
   * account semantics). One read point for pointer resolution.
   * Dead holders are replaced by the first alive account — a dead
   * account never serves any bucket. */
  async getServingMap(): Promise<ServingMap> {
    await this.ensureMigrated();
    const manifest = readManifest(this.paths.manifestPath) ?? emptyManifest();
    const map = resolveServingMap(manifest.serving, manifest.activeId);
    const aliveId =
      manifest.accounts.find((a) => !isDeadAccount(a))?.id ?? null;
    for (const bucket of QUOTA_BUCKETS) {
      const holder = map[bucket];
      const meta = manifest.accounts.find((a) => a.id === holder);
      if (!meta || isDeadAccount(meta)) map[bucket] = aliveId;
    }
    return map;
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
      const manifest = readManifest(this.paths.manifestPath) ?? emptyManifest();
      const id = reuseId
        ? sanitizeAccountId(reuseId)
        : accountIdFromTokens(tokens);
      // A login is the same account when ANY identity matches (Proton
      // UserID, any PGP key id, uid), not only when the derived directory
      // id collides: Proton hands out a fresh primary key on re-login, which
      // would otherwise land a second slot for the same account.
      const matches = reuseId
        ? manifest.accounts.filter((a) => a.id === id)
        : manifest.accounts.filter(
            (a) => a.id === id || this.tokenMatchesEntry(a, tokens),
          );
      const existing = this.pickIdentityOwner(matches, id);
      const duplicates = matches.filter((a) => a !== existing);
      const targetId = existing?.id ?? id;

      if (
        !existing &&
        this.maxAccounts > 0 &&
        manifest.accounts.length >= this.maxAccounts
      ) {
        throw new MaxAccountsError(this.maxAccounts, id);
      }

      if (!existing) {
        const entry = this.manifestEntryFromTokens(targetId, tokens);
        // Re-adding a previously removed account (same Proton identity):
        // restore label / floors / failover from the hashed prefs file.
        const saved = this.savedPrefsFor({
          ...entry,
          uid: tokens.uid,
          identityId: tokens.identityId,
          userKeys: tokens.userKeys,
        });
        if (saved) {
          if (saved.label) entry.label = saved.label;
          if (saved.floors) entry.floors = saved.floors;
          if (saved.failover === false) entry.failover = false;
        }
        manifest.accounts.push(entry);
        if (!manifest.activeId) {
          manifest.activeId = targetId;
        }
      } else {
        existing.method = tokens.method;
        existing.lastRefreshAt = tokens.extractedAt;
        if (tokens.protonUserId) existing.protonUserId = tokens.protonUserId;
        if (!existing.userId) {
          const identity = accountIdentity(tokens);
          if (identity) existing.userId = identity;
        }
        delete existing.lastRefreshFailure;
        // Re-login (upsert path): fresh tokens revive the account — the
        // dead tombstone and the dead-vault breaker reset IMMEDIATELY.
        delete existing.dead;
        delete existing.deadAt;
        delete existing.deadReason;
        delete existing.refreshFailures;
        delete existing.breakerTrippedAt;
        delete existing.breakerRetryAt;
      }

      // Identity-matched duplicates are the same Proton account (an older
      // login whose derived id drifted from the current key id): fold them
      // into the surviving entry and delete their slots so the roster never
      // shows one account twice.
      let folded = false;
      for (const dup of duplicates) {
        await this.foldIdentityDuplicate(manifest, existing!, dup);
        folded = true;
      }

      await sanitizeUserKeys(tokens);
      const slotPath = this.vaultPathFor(targetId);
      await writeVault(slotPath, tokens, this.keyConfig());
      writeManifest(this.paths.manifestPath, manifest);
      logger.info(
        { accountId: targetId, isNew: !existing, folded, slotPath },
        "Account tokens saved",
      );
      return { id: targetId, isNew: !existing };
    });
  }

  /** True when the tokens prove an identity the entry carries. */
  private tokenMatchesEntry(entry: AccountMeta, tokens: StoredTokens): boolean {
    const ids = tokenIdentities(tokens);
    return entryIdentities(entry).some((id) => ids.has(id));
  }

  /** Which of several identity matches keeps the entry: the default
   * account, then a user-given label, then floors, then the id the login
   * derives today, then the oldest slot. Metadata outranks the id so a
   * re-login with a fresh key does not bury the labelled entry. */
  private pickIdentityOwner<T extends AccountMeta>(
    matches: T[],
    preferredId: string,
  ): T | undefined {
    if (matches.length <= 1) return matches[0];
    const score = (a: T): number =>
      (a.primary ? 8 : 0) +
      (a.label && a.label !== defaultLabelFor(a.id) ? 4 : 0) +
      (a.floors ? 2 : 0) +
      (a.id === preferredId ? 1 : 0);
    return [...matches].sort(
      (a, b) => score(b) - score(a) || a.createdAt.localeCompare(b.createdAt),
    )[0];
  }

  /**
   * Boot-time heal for duplicate entries of one Proton identity (a
   * re-login that issued a new primary PGP key lands a second slot).
   * Entries are grouped by every identity they carry — manifest
   * fields plus the user keys inside their vault — and each group folds
   * into one winner: the preferred entry keeps its label/floors/primary,
   * the freshest login's tokens win; the loser's slot is deleted.
   */
  async reconcileIdentities(): Promise<string[]> {
    return this.enqueue(async () => {
      await this.ensureMigrated();
      const manifest = readManifest(this.paths.manifestPath);
      if (!manifest || manifest.accounts.length < 2) return [];

      const identitiesOfEntry = async (
        entry: AccountMeta,
      ): Promise<Set<string>> => {
        const ids = new Set(entryIdentities(entry));
        const tokens = await this.readVaultFor(entry.id).catch(() => null);
        if (tokens) for (const id of tokenIdentities(tokens)) ids.add(id);
        return ids;
      };

      const identities = await Promise.all(
        manifest.accounts.map((entry) => identitiesOfEntry(entry)),
      );
      // Group entries that share any identity (transitive via union-find).
      const parent = manifest.accounts.map((_, i) => i);
      const find = (i: number): number =>
        parent[i] === i ? i : (parent[i] = find(parent[i]));
      for (let i = 0; i < manifest.accounts.length; i++) {
        for (let j = i + 1; j < manifest.accounts.length; j++) {
          if ([...identities[i]].some((id) => identities[j].has(id))) {
            parent[find(j)] = find(i);
          }
        }
      }
      const groups = new Map<number, AccountMeta[]>();
      manifest.accounts.forEach((entry, i) => {
        const root = find(i);
        groups.set(root, [...(groups.get(root) ?? []), entry]);
      });
      const folded: string[] = [];
      for (const group of groups.values()) {
        if (group.length < 2) continue;
        const winner = this.pickIdentityOwner(group, group[0].id)!;
        // The winner's metadata survives; the freshest ALIVE login's tokens
        // win. A dead winner does not outrank a live sibling's session.
        const freshest = [...group].sort(
          (a, b) =>
            Number(isDeadAccount(a)) - Number(isDeadAccount(b)) ||
            b.lastRefreshAt.localeCompare(a.lastRefreshAt),
        )[0];
        const winnerTokens = await this.readVaultFor(winner.id).catch(
          () => null,
        );
        const freshTokens =
          freshest === winner
            ? null
            : await this.readVaultFor(freshest.id).catch(() => null);
        if (freshTokens && (!winnerTokens || isDeadAccount(winner))) {
          await writeVault(
            this.vaultPathFor(winner.id),
            freshTokens,
            this.keyConfig(),
          );
          if (!isDeadAccount(freshest)) {
            delete winner.dead;
            delete winner.deadAt;
            delete winner.deadReason;
          }
        }
        for (const loser of group.filter((a) => a !== winner)) {
          await this.foldIdentityDuplicate(manifest, winner, loser);
          folded.push(loser.id);
        }
      }
      if (!folded.length) return [];
      writeManifest(this.paths.manifestPath, manifest);
      return folded;
    });
  }

  /** Fold a duplicate slot into the entry that keeps one Proton identity:
   * migrate the pointers and metadata the survivor lacks, then delete the
   * duplicate's vault and directory. */
  private async foldIdentityDuplicate(
    manifest: AccountsManifest,
    winner: AccountMeta,
    loser: AccountMeta,
  ): Promise<void> {
    winner.floors ??= loser.floors;
    winner.primary = winner.primary || loser.primary;
    winner.plan ??= loser.plan;
    winner.protonUserId ??= loser.protonUserId;
    if (
      winner.label === defaultLabelFor(winner.id) &&
      loser.label !== defaultLabelFor(loser.id)
    ) {
      winner.label = loser.label;
    }
    manifest.accounts = manifest.accounts.filter((a) => a !== loser);
    if (manifest.activeId === loser.id) manifest.activeId = winner.id;
    if (manifest.serving) {
      for (const bucket of QUOTA_BUCKETS) {
        if (manifest.serving[bucket] === loser.id) {
          manifest.serving[bucket] = winner.id;
        }
      }
    }
    await deleteVault(this.vaultPathFor(loser.id));
    rmSync(join(this.paths.accountsDir, loser.id), {
      recursive: true,
      force: true,
    });
    logger.warn(
      { accountId: loser.id, mergedInto: winner.id },
      "Duplicate account slot folded into the same Proton identity",
    );
  }

  async deleteAccount(id: string): Promise<void> {
    await this.enqueue(async () => {
      await this.ensureMigrated();
      const manifest = readManifest(this.paths.manifestPath);
      if (!manifest) return;
      const removed = manifest.accounts.find((a) => a.id === id);
      const remaining = manifest.accounts.filter((a) => a.id !== id);
      if (remaining.length === manifest.accounts.length) return;
      // Delete means delete: the account's remembered prefs go too.
      if (removed) this.forgetPrefs(removed);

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
      dropDanglingServingPointers(manifest, (holder) => holder !== id);
      writeManifest(this.paths.manifestPath, manifest);
      logger.info({ accountId: id }, "Account deleted");
    });
  }

  async activate(id: string): Promise<void> {
    await this.enqueue(async () => {
      await this.ensureMigrated();
      const manifest = readManifest(this.paths.manifestPath);
      const entry = manifest?.accounts.find((a) => a.id === id);
      if (!manifest || !entry) {
        throw new Error(`Unknown account: ${id}`);
      }
      if (isDeadAccount(entry)) {
        throw deadAccountError(id);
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
      const entry = manifest?.accounts.find((a) => a.id === id);
      if (!manifest || !entry) {
        throw new Error(`Unknown account: ${id}`);
      }
      if (isDeadAccount(entry)) {
        throw deadAccountError(id);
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
        this.rememberPrefs(entry);
        return label;
      },
      (label) => ({ message: "Account renamed", fields: { label } }),
    );
  }

  /** Set the Proton UserID on an account (manifest metadata only). */
  async setAccountProtonUserId(
    id: string,
    protonUserId: string,
  ): Promise<void> {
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
        this.rememberPrefs(entry);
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
        this.rememberPrefs(entry);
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
    const target = (await this.list()).find((a) => a.id === id);
    if (target && isDeadAccount(target)) {
      throw deadAccountError(id);
    }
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
   * Tombstone manifest entries whose vault slot file is gone (e.g. the
   * active account's vault was deleted by invalidateSession, or a slot dir
   * was removed by hand). They stay in the roster as dead so the account
   * board shows them with Relogin (the fix needs no restart); re-login of
   * the same account revives them. Hands the active/serving pointers to a
   * live account. Returns newly marked ids.
   */
  async pruneDeadAccounts(): Promise<string[]> {
    return this.enqueue(async () => {
      await this.ensureMigrated();
      const manifest = readManifest(this.paths.manifestPath);
      if (!manifest) return [];
      const newlyDead: string[] = [];
      for (const entry of manifest.accounts) {
        if (existsSync(this.vaultPathFor(entry.id))) continue;
        if (this.tombstoneEntry(manifest, entry, "vault missing")) {
          newlyDead.push(entry.id);
        }
      }
      if (newlyDead.length === 0) return [];
      writeManifest(this.paths.manifestPath, manifest);
      logger.warn(
        { markedDead: newlyDead, activeId: manifest.activeId },
        "Accounts with missing vault slots marked dead",
      );
      return newlyDead;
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
