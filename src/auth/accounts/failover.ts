/**
 * Quota failover decision (pure, dependency-free; side effects live in
 * the API routes). Round-robin after the active one, skipping
 * known-depleted and opted-out accounts; null when failover does not
 * apply.
 */

import type { AccountMeta } from "./manifest.js";

export interface FailoverCandidate {
  id: string;
  /** True when this account's billed bucket is known-depleted. */
  depleted?: boolean;
}

export interface FailoverDecision {
  config: { enabled: boolean; failoverOnQuota: boolean };
  accounts: Pick<AccountMeta, "id" | "failover">[];
  currentId: string | null;
  /** Optional depleted view (QuotaTracker); callers without a tracker
   * pass nothing and the plain round-robin applies. */
  candidates?: FailoverCandidate[];
}

/**
 * Next viable account after the current one (round-robin). Null when:
 * multi-account disabled, failoverOnQuota off, fewer than two accounts,
 * no quota signal, or the current id is unknown to the manifest.
 * Depleted accounts are skipped — switching into a known-dead account
 * just moves the 429 one hop.
 */
export function decideFailover(
  quotaSignal: boolean,
  decision: FailoverDecision,
): string | null {
  if (!quotaSignal) return null;
  if (!decision.config.enabled || !decision.config.failoverOnQuota) {
    return null;
  }
  const ids = decision.accounts.map((a) => a.id);
  if (ids.length < 2 || !decision.currentId) return null;
  const at = ids.indexOf(decision.currentId);
  if (at === -1) return null;
  const depleted = new Set(
    (decision.candidates ?? []).filter((c) => c.depleted).map((c) => c.id),
  );
  // Opted-out accounts never serve as a failover target.
  const optedOut = new Set(
    decision.accounts.filter((a) => a.failover === false).map((a) => a.id),
  );
  // The ACTIVE account itself is never a target: swallowing it here
  // would starve the caller of the null signal that starts the
  // re-probe hunt.
  for (let step = 1; step < ids.length; step++) {
    const candidate = ids[(at + step) % ids.length];
    if (candidate === decision.currentId) return null;
    if (optedOut.has(candidate)) continue;
    if (!depleted.has(candidate)) return candidate;
  }
  return null;
}
