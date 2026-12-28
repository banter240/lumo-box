/**
 * Boot-session resolution for the account roster.
 *
 * The boot must never be stranded by one unusable slot: a vault whose
 * refresh token Proton rejects is tombstoned (it keeps its board row with
 * a Relogin button) and the next alive account is booted instead. Only
 * when nothing is left does the server come up unauthenticated.
 */

import { logger } from "../../app/logger.js";
import { errorMessage } from "../../app/errors.js";
import { isPermanentRefreshFailure } from "../token-refresh.js";
import type { StoredTokens } from "../types.js";
import { chooseBootAccountId, type AccountStore } from "./store.js";

export interface BootSession<T> {
  accountId: string;
  tokens: StoredTokens;
  vaultPath: string;
  provider: T;
}

/**
 * Pick the slot to boot, build its provider, and on a permanently
 * rejected refresh token tombstone that slot and retry with the next one.
 * Returns null when no slot is bootable.
 */
export async function resolveBootSession<T>(
  store: AccountStore,
  createProvider: (tokens: StoredTokens, vaultPath: string) => Promise<T>,
  options: {
    requestedId?: string;
    /** Called for each slot tombstoned during the fallback walk. */
    onDead?: (accountId: string, reason: string) => void | Promise<void>;
    /** A slot's vault could not be read (corrupt / undecryptable). */
    onVaultError?: (accountId: string, error: unknown) => void | Promise<void>;
  } = {},
): Promise<BootSession<T> | null> {
  const { requestedId, onDead, onVaultError } = options;
  let targetId = chooseBootAccountId(
    await store.listAlive(),
    await store.getActiveAccountId(),
    (id) => store.hasVault(id),
    requestedId,
  );
  if (requestedId && targetId !== requestedId) {
    logger.warn(
      { requestedId, targetId },
      "Requested account vault missing; falling back to the next readable slot",
    );
  }

  const tried = new Set<string>();
  while (targetId && !tried.has(targetId)) {
    tried.add(targetId);
    const vaultPath = store.vaultPathFor(targetId);
    let tokens: StoredTokens | null = null;
    try {
      tokens = await store.readVaultFor(targetId);
    } catch (error) {
      await onVaultError?.(targetId, error);
    }
    if (tokens) {
      try {
        const provider = await createProvider(tokens, vaultPath);
        if ((await store.getActiveAccountId()) !== targetId) {
          await store.activate(targetId);
        }
        return { accountId: targetId, tokens, vaultPath, provider };
      } catch (error) {
        if (!isPermanentRefreshFailure(error)) throw error;
        const reason = `token refresh failed: ${errorMessage(error).slice(0, 160)}`;
        await store.markDead(targetId, reason);
        await onDead?.(targetId, reason);
        logger.warn(
          { accountId: targetId },
          "Boot slot refresh token rejected; account marked dead",
        );
      }
    }
    targetId = chooseBootAccountId(
      (await store.listAlive()).filter((a) => !tried.has(a.id)),
      await store.getActiveAccountId(),
      (id) => store.hasVault(id) && !tried.has(id),
    );
  }
  return null;
}
