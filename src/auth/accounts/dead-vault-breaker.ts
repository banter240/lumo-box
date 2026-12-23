/**
 * Dead-vault circuit breaker (broken refresh tokens).
 *
 * Pure predicates plus the two threshold constants the refresh loop
 * and the scanner roster compose.
 */

/** Consecutive background refresh failures that trip the dead-vault
 * circuit breaker. Two strikes: one can be a blip, two in a row while
 * rotating tokens mean the refresh token is rotting. */
export const DEAD_VAULT_TRIP_THRESHOLD = 2;
/** Cooldown after a trip: the account gets ONE half-open retry after
 * this window, then the breaker re-arms (or resets on success). */
export const DEAD_VAULT_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/** Dead-account tombstone predicate (ONE definition — every routing,
 * failover, balance and polling path excludes dead accounts with this). */
export function isDeadAccount(meta: { dead?: boolean }): boolean {
  return meta.dead === true;
}

/** Alive accounts only: the shared roster view for every consumer that
 * routes, polls or balances. UI listing uses store.list() directly so
 * dead accounts stay visible (with Relogin). */
export function aliveAccounts<T extends { dead?: boolean }>(accounts: T[]): T[] {
  return accounts.filter((a) => !isDeadAccount(a));
}

/** One error shape for "this account is dead — re-login required" (store
 * mutations and callers share it). */
export function deadAccountError(id: string): Error {
  return new Error(`Account ${id} is dead — re-login required`);
}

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
