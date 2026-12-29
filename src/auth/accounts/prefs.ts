/**
 * Per-identity account preferences (label, floors, failover opt-out).
 *
 * Users expect that settings they gave an account (name, reservation
 * floors, failover toggle) survive removing + re-adding the same Proton
 * account — and equally expect that DELETING an account deletes them
 * (delete is delete: no leftovers). Both hold here: prefs are keyed by a
 * salted SHA-256 of the stable Proton identity (no raw uid is ever
 * written) and the entry is removed in the same step as the account.
 *
 * Storage: <sessions dir>/account-prefs.json — plaintext JSON, no
 * secrets (labels / numbers / booleans only, owner-private 0o600).
 */

import { createHash } from "node:crypto";
import type { QuotaBucketName } from "./plans.js";
import { QUOTA_BUCKETS } from "./plans.js";

export interface AccountPrefs {
  label?: string;
  floors?: Partial<Record<QuotaBucketName, number>>;
  failover?: boolean;
}

export interface AccountPrefsFile {
  version: 1;
  /** Hash key → preferences. The key is a one-way digest of the Proton
   * identity; nothing identifying is stored. */
  entries: Record<string, AccountPrefs>;
}

export const PREFS_VERSION = 1;
const HASH_DOMAIN = "lumo-box:account-prefs:v1:";

export function emptyPrefsFile(): AccountPrefsFile {
  return { version: PREFS_VERSION, entries: {} };
}

/** Every identity source an account entry or token set can carry. */
export interface IdentitySource {
  protonUserId?: string;
  userId?: string;
  uid?: string;
  identityId?: string;
  userKeys?: { ID?: string }[];
}

/**
 * Every stable identity an account carries, most authoritative first.
 * Proton UserID when known, the pinned identity, the PGP key id
 * (`userId` in the manifest / `userKeys[0].ID` in the tokens), else the
 * uid. Matches what accountIdFromTokens dedupes on.
 */
export function identitiesOf(source: IdentitySource): string[] {
  const ids = [
    source.protonUserId,
    source.userId,
    source.identityId,
    source.userKeys?.[0]?.ID,
    source.uid,
  ];
  return [
    ...new Set(
      ids.filter((v): v is string => typeof v === "string" && v.length > 0),
    ),
  ];
}

/** One-way, domain-separated key for the prefs map — the raw identity
 * never lands on disk. */
export function prefsKeyFor(identity: string | null): string | null {
  if (!identity) return null;
  return createHash("sha256")
    .update(`${HASH_DOMAIN}${identity}`)
    .digest("hex")
    .slice(0, 32);
}

/** All prefs keys an account can be found under (hashed identities). */
export function prefsKeysFor(source: IdentitySource): string[] {
  return identitiesOf(source)
    .map((id) => prefsKeyFor(id))
    .filter((k): k is string => k !== null);
}

export function sanitizePrefs(raw: Partial<AccountPrefs>): AccountPrefs {
  const clean: AccountPrefs = {};
  if (typeof raw.label === "string") {
    const label = raw.label.trim().slice(0, 60);
    if (label) clean.label = label;
  }
  if (raw.floors && typeof raw.floors === "object") {
    const floors: Partial<Record<QuotaBucketName, number>> = {};
    for (const bucket of QUOTA_BUCKETS) {
      const value = raw.floors[bucket];
      if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
        floors[bucket] = value;
      }
    }
    if (Object.keys(floors).length) clean.floors = floors;
  }
  if (typeof raw.failover === "boolean") clean.failover = raw.failover;
  return clean;
}
