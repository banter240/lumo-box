/**
 * Quota failover decision (pure, dependency-free; side effects live in
 * the API routes). Sequential walk: the roster round-robin after the
 * current one, skipping known-depleted and opted-out accounts, with the
 * primary account preferred. Null when failover does not apply.
 * 
 * Account routing is always sequential — the per-bucket `strategies`
 * only apply to bucket routing, so this decision no longer reads a
 * strategy field.
 */

import type { AccountMeta } from "./manifest.js";
import { aliveAccounts } from "./dead-vault-breaker.js";

export interface FailoverCandidate {
  id: string;
  /** True when this account's billed bucket is known-depleted. */
  depleted?: boolean;
}

export interface FailoverDecision {
  config: {
    enabled: boolean;
    failoverOnQuota: boolean;
  };
  accounts: Pick<AccountMeta, "id" | "failover" | "primary" | "dead">[];
  currentId: string | null;
  /** Optional live view (QuotaTracker); callers without a tracker pass
   * nothing and the plain round-robin applies. */
  candidates?: FailoverCandidate[];
}

/**
 * Next viable account. Null when: multi-account disabled, failoverOnQuota
 * off, fewer than two accounts, no quota signal, or the current id is
 * unknown to the manifest. Depleted and opted-out accounts are skipped —
 * switching into a known-dead account just moves the 429 one hop.
 */
export function decideFailover(
  quotaSignal: boolean,
  decision: FailoverDecision,
): string | null {
  if (!quotaSignal) return null;
  if (!decision.config.enabled || !decision.config.failoverOnQuota) {
    return null;
  }
  const ids = aliveAccounts(decision.accounts).map((a) => a.id);
  if (ids.length < 2 || !decision.currentId) return null;
  const at = ids.indexOf(decision.currentId);
  if (at === -1) return null;
  const candidates = new Map((decision.candidates ?? []).map((c) => [c.id, c]));
  // Opted-out accounts never serve as a failover target.
  const optedOut = new Set(
    decision.accounts.filter((a) => a.failover === false).map((a) => a.id),
  );
  const viable = ids.filter(
    (id) =>
      id !== decision.currentId &&
      !optedOut.has(id) &&
      !candidates.get(id)?.depleted,
  );
  if (viable.length === 0) return null;
  // The default account beats every strategy: whatever the box
  // switched to after a quota wall, the next failover routes back to
  // the default as soon as it is viable again.
  const primary = decision.accounts.find((a) => a.primary)?.id;
  if (primary && viable.includes(primary)) return primary;
  // Sequential: roster order after the active one.
  for (let step = 1; step < ids.length; step++) {
    const candidate = ids[(at + step) % ids.length];
    if (viable.includes(candidate)) return candidate;
  }
  return null;
}
