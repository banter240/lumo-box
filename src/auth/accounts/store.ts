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
import { authConfig } from "../../app/config.js";
import { resolveDataPath } from "../../app/paths.js";
import {
  readVault,
  writeVault,
  deleteVault,
  configuredVault,
} from "../vault/index.js";
import type { VaultKeyConfig } from "../vault/index.js";
import type { StoredTokens } from "../types.js";
import type { PlanName, QuotaBucketName } from "./plans.js";
import { QUOTA_BUCKETS } from "./plans.js";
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
        // First account ever stored must become the active one; the
        // boot path resolves the session through activeId.
        if (!manifest.activeId) {
          manifest.activeId = id;
        }
      } else {
        existing.method = tokens.method;
        existing.lastRefreshAt = tokens.extractedAt;
        delete existing.lastRefreshFailure;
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

  /**
   * Rename an account: cosmetic label only (ids/slots/vaults never
   * change — the id is directory name, key material and metric label).
   */
  async renameAccount(id: string, rawLabel: string): Promise<string> {
    return this.enqueue(async () => {
      await this.ensureMigrated();
      const manifest = readManifest(this.paths.manifestPath);
      const entry = manifest?.accounts.find((a) => a.id === id);
      if (!entry) throw new Error(`Unknown account: ${id}`);
      const label = rawLabel.trim().slice(0, 60);
      if (!label) throw new Error("Account label must not be empty");
      entry.label = label;
      writeManifest(this.paths.manifestPath, manifest!);
      logger.info({ accountId: id, label }, "Account renamed");
      return label;
    });
  }

  /** Set the plan on an account (manifest metadata only). Unknown ids
   * and invalid plan names are refused. */
  async setAccountPlan(id: string, plan: PlanName): Promise<void> {
    return this.enqueue(async () => {
      await this.ensureMigrated();
      const manifest = readManifest(this.paths.manifestPath);
      const entry = manifest?.accounts.find((a) => a.id === id);
      if (!entry) throw new Error(`Unknown account: ${id}`);
      entry.plan = plan;
      writeManifest(this.paths.manifestPath, manifest!);
      logger.info({ accountId: id, plan }, "Account plan set");
    });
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
    return this.enqueue(async () => {
      await this.ensureMigrated();
      const manifest = readManifest(this.paths.manifestPath);
      const entry = manifest?.accounts.find((a) => a.id === id);
      if (!entry) throw new Error(`Unknown account: ${id}`);
      entry.floors = clean;
      writeManifest(this.paths.manifestPath, manifest!);
      logger.info({ accountId: id, floors: clean }, "Account floors set");
    });
  }

  /** Failover opt-out: false excludes this account from the failover
   * rotation and the re-probe recovery hunt. undefined = enabled. */
  async setAccountFailover(id: string, enabled: boolean): Promise<void> {
    const flag = enabled === true;
    return this.enqueue(async () => {
      await this.ensureMigrated();
      const manifest = readManifest(this.paths.manifestPath);
      const entry = manifest?.accounts.find((a) => a.id === id);
      if (!entry) throw new Error(`Unknown account: ${id}`);
      // Drop the key when (re-)enabled so the manifest stays minimal.
      if (flag) delete entry.failover;
      else entry.failover = false;
      writeManifest(this.paths.manifestPath, manifest!);
      logger.info(
        { accountId: id, failover: flag },
        "Account failover participation set",
      );
    });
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
    return this.enqueue(async () => {
      await this.ensureMigrated();
      const manifest = readManifest(this.paths.manifestPath);
      const entry = manifest?.accounts.find((a) => a.id === id);
      if (!entry) throw new Error(`Unknown account: ${id}`);
      for (const a of manifest!.accounts) {
        if (a.id === id) a.primary = true;
        else delete a.primary;
      }
      writeManifest(this.paths.manifestPath, manifest!);
      logger.info(
        { accountId: id },
        "Account set as home (primary failover target)",
      );
    });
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

  /**
   * Record the outcome of a background refresh in manifest metadata.
   * Failures never delete an inactive account's vault; deletion only
   * happens on explicit user action.
   */
  async recordRefresh(
    id: string,
    ok: boolean,
    failure?: string,
  ): Promise<void> {
    await this.enqueue(async () => {
      const manifest = readManifest(this.paths.manifestPath);
      const entry = manifest?.accounts.find((a) => a.id === id);
      if (!entry) return;
      entry.lastRefreshAt = new Date().toISOString();
      if (ok) {
        delete entry.lastRefreshFailure;
      } else {
        entry.lastRefreshFailure = failure ?? "unknown error";
      }
      writeManifest(this.paths.manifestPath, manifest!);
    });
  }
}
