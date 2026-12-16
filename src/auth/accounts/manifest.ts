/**
 * Accounts manifest — typed read/write of accounts.json.
 *
 * Plaintext JSON, contains NO secrets: ids, labels, timestamps only.
 * Written atomically (temp file + rename) so a crash never leaves a
 * half-written manifest behind.
 */

import {
  existsSync,
  readFileSync,
  writeFileSync,
  renameSync,
  mkdirSync,
} from "fs";
import { dirname } from "path";
import { logger } from "../../app/logger.js";
import type { AuthMethod } from "../types.js";
import type { PlanName, QuotaBucketName } from "./plans.js";

export interface AccountMeta {
  id: string;
  label: string;
  userId: string;
  method: AuthMethod;
  createdAt: string;
  lastRefreshAt: string;
  lastRefreshFailure?: string;
  /** Detected Proton plan; powers the percent denominator in the quota
   * UI. Pure metadata — never auth-relevant. */
  plan?: PlanName;
  /** Per-bucket reservation floors: quota at or below these counts as
   * depleted for the box, reserving it for other clients. Zero is the
   * default; entries may be partial. Pure metadata — never auth-relevant. */
  floors?: Partial<Record<QuotaBucketName, number>>;
  /** Failover opt-out: when FALSE this account is never picked as a
   * failover target and the re-probe hunt skips it. The ACTIVE account
   * still serves normally. Undefined = enabled (default). */
  failover?: boolean;
  /** Home account: the FIRST failover target whenever it is viable.
   * A failover away from home is temporary by construction — the next
   * quota wall routes back as soon as the home account has quota again.
   * Undefined on all accounts = classic behavior. At most ONE account
   * carries this flag. */
  primary?: boolean;
}

export interface AccountsManifest {
  version: 1;
  activeId: string | null;
  accounts: AccountMeta[];
}

export const MANIFEST_VERSION = 1;

export function emptyManifest(): AccountsManifest {
  return { version: MANIFEST_VERSION, activeId: null, accounts: [] };
}

/**
 * Read the manifest. Returns null when the file does not exist so
 * callers can distinguish "fresh install" from corruption.
 */
export function readManifest(manifestPath: string): AccountsManifest | null {
  if (!existsSync(manifestPath)) return null;
  const raw = JSON.parse(
    readFileSync(manifestPath, "utf8"),
  ) as AccountsManifest;
  if (raw.version !== MANIFEST_VERSION) {
    throw new Error(`Unsupported accounts manifest version: ${raw.version}`);
  }
  return raw;
}

/**
 * Atomic manifest write: temp file + rename. During migrations the
 * manifest is written LAST — its presence is the "migration done"
 * marker.
 */
export function writeManifest(
  manifestPath: string,
  manifest: AccountsManifest,
): void {
  const dir = dirname(manifestPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const tempPath = `${manifestPath}.tmp`;
  writeFileSync(tempPath, JSON.stringify(manifest, null, 2), { mode: 0o600 });
  renameSync(tempPath, manifestPath);
  logger.debug(
    { manifestPath, accounts: manifest.accounts.length },
    "Accounts manifest written",
  );
}
