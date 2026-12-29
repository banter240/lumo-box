/**
 * Cached user-key validation and the stable account identity.
 *
 * Proton can list a user key as Active whose PrivateKey carries no secret
 * key packet (public packets only); openpgp then fails with "No secret key
 * packet found" on every decrypt attempt. Such keys are dropped from the
 * cached list, but the account identity must survive their removal: the
 * slot id and the conversation database name were derived from the primary
 * key id. `identityId` keeps that value independent of the key list.
 */
import * as openpgp from "openpgp";
import { logger } from "../app/logger.js";
import type { CachedUserKey } from "../lumo-client/types.js";
import type { StoredTokens } from "./types.js";

/** Packet structure only — no passphrase needed to detect a public-only
 * block. */
export async function isImportablePrivateKey(
  armoredKey: string,
): Promise<boolean> {
  if (!armoredKey) return false;
  try {
    await openpgp.readPrivateKey({ armoredKey });
    return true;
  } catch {
    return false;
  }
}

/**
 * Mutates `tokens`. The identity is captured before any key is dropped, so
 * removing a broken primary key never renames the account.
 */
export async function sanitizeUserKeys(tokens: StoredTokens): Promise<{
  dropped: string[];
  changed: boolean;
}> {
  let changed = false;
  if (!tokens.identityId && tokens.userKeys?.[0]?.ID) {
    tokens.identityId = tokens.userKeys[0].ID;
    changed = true;
  }

  const kept: CachedUserKey[] = [];
  const dropped: string[] = [];
  for (const key of tokens.userKeys ?? []) {
    // An empty PrivateKey is unknown rather than known-bad: keep it so a
    // vault written without key material never loses its key list.
    if (!key.PrivateKey || (await isImportablePrivateKey(key.PrivateKey))) {
      kept.push(key);
      continue;
    }
    dropped.push(key.ID);
  }
  if (dropped.length) {
    tokens.userKeys = kept;
    changed = true;
    logger.warn(
      { dropped, identityId: tokens.identityId },
      "Dropped unusable cached user keys",
    );
  }
  return { dropped, changed };
}

/** Pinned identity or current primary key id — no uid fallback (use
 * accountIdentity for that). */
export function identityOf(
  tokens: Partial<Pick<StoredTokens, "identityId" | "userKeys">>,
): string | undefined {
  return tokens.identityId ?? tokens.userKeys?.[0]?.ID;
}

/** Account identity with the uid fallback every slot/id caller needs. */
export function accountIdentity(
  tokens: Pick<StoredTokens, "identityId" | "userKeys" | "uid">,
): string {
  return identityOf(tokens) ?? tokens.uid;
}
