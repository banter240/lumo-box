/**
 * Accounts manifest — typed read/write of accounts.json.
 *
 * Plaintext JSON, contains NO secrets: ids, labels, timestamps only.
 * Written atomically (temp file + rename) so a crash never leaves a
 * half-written manifest behind.
 */

import { existsSync, readFileSync } from "fs";
import { logger } from "../../app/logger.js";
import { writeJsonFileAtomic } from "../../app/json-file.js";
import type { AuthMethod } from "../types.js";
import type { PlanName, QuotaBucketName } from "./plans.js";
import { QUOTA_BUCKETS } from "./plans.js";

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
  /** Proton UserID (User.ID): the webapp's session identity. Distinct from
   * userId above, the pinned account identity (originally the primary PGP
   * key id, kept when a broken key is dropped). */
  protonUserId?: string;
  /** Per-bucket reservation floors: quota at or below these counts as
   * depleted for the box, reserving it for other clients. Zero is the
   * default; entries may be partial. Pure metadata — never auth-relevant. */
  floors?: Partial<Record<QuotaBucketName, number>>;
  /** Failover opt-out: when FALSE this account is never picked as a
   * failover target and the re-probe hunt skips it. The ACTIVE account
   * still serves normally. Undefined = enabled (default). */
  failover?: boolean;
  /** Consecutive background refresh failures (dead-vault circuit
   * breaker). Reset on any successful refresh or re-login; once it
   * reaches the trip threshold the background tickers (idle poll,
   * hunt, inactive refresh) stand down for this account. */
  refreshFailures?: number;
  /** When the breaker tripped (ISO timestamp). Anchors the cooldown
   * window; a failed half-open retry stamps it anew. */
  breakerTrippedAt?: string;
  /** Lease stamp for the single half-open retry granted after the
   * cooldown — prevents a roster sweep from probing repeatedly before
   * the outcome is recorded. */
  breakerRetryAt?: string;
  /** Default account: the FIRST failover target whenever it is viable.
   * A failover away from the default is temporary by construction — the
   * next quota wall routes back as soon as it has quota again.
   * Undefined on all accounts = classic behavior. At most ONE account
   * carries this flag. */
  primary?: boolean;
  /** Dead account tombstone: the refresh token / vault is gone and the
   * account cannot serve. Kept in the manifest so a re-login of the same
   * account (id match) revives the slot with its label/floors intact.
   * Every routing, failover, balance and polling path ignores dead
   * accounts; only the account board shows them (with Relogin). */
  dead?: boolean;
  /** When the account was marked dead (ISO timestamp). */
  deadAt?: string;
  /** Reason the account was marked dead (last refresh failure). */
  deadReason?: string;
}

export interface AccountsManifest {
  version: 1;
  activeId: string | null;
  /** Serving account per quota bucket (auth.multiAccount.routing:
   * "bucket"). Absent ⇒ account semantics: every bucket serves from
   * activeId. Written only by bucket-mode pointer moves, so default-mode
   * manifests are byte-identical to pre-feature files. */
  serving?: Partial<Record<QuotaBucketName, string>>;
  accounts: AccountMeta[];
}

export const MANIFEST_VERSION = 1;

export function emptyManifest(): AccountsManifest {
  return { version: MANIFEST_VERSION, activeId: null, accounts: [] };
}

/**
 * Drop per-tier serving pointers whose holder is no longer alive (deleted
 * or pruned account). A removed holder falls back to the (possibly
 * reassigned) home; when no pointer survives the whole `serving` key is
 * deleted so account-mode manifests stay byte-identical to pre-feature
 * files. Shared by AccountStore.deleteAccount and markDead.
 */
export function dropDanglingServingPointers(
  manifest: AccountsManifest,
  isAlive: (accountId: string) => boolean,
): void {
  if (!manifest.serving) return;
  for (const bucket of QUOTA_BUCKETS) {
    const holder = manifest.serving[bucket];
    if (holder !== undefined && !isAlive(holder)) {
      delete manifest.serving[bucket];
    }
  }
  if (Object.keys(manifest.serving).length === 0) delete manifest.serving;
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
  // 0o600: ids/labels only, but owner-private nonetheless.
  writeJsonFileAtomic(manifestPath, manifest, 0o600);
  logger.debug(
    { manifestPath, accounts: manifest.accounts.length },
    "Accounts manifest written",
  );
}
