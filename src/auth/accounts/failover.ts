/**
 * Quota failover decision (pure, testable).
 *
 * Given the upstream quota signal, the stored accounts and the active
 * account id, decide which account to switch to (round-robin after the
 * active one, skipping accounts whose ledger says the billed bucket is
 * depleted), or null when failover does not apply. Side effects
 * (activation, broadcast, retry) live in the API routes; this module
 * stays dependency-free so the policy is unit-testable in isolation.
 */

import type { AccountMeta } from "./manifest.js";

export interface FailoverCandidate {
  id: string;
  /** True when this account's billed bucket is known-depleted. */
  depleted?: boolean;
}

export interface FailoverDecision {
  config: { enabled: boolean; failoverOnQuota: boolean };
  accounts: Pick<AccountMeta, "id">[];
  currentId: string | null;
  /** Optional depleted view (QuotaTracker); callers without a tracker
   * pass nothing and the plain round-robin applies. */
  candidates?: FailoverCandidate[];
}

/**
 * Next viable account after the current one, wrapping around
 * (round-robin). Null when: multi-account disabled, failoverOnQuota
 * off, fewer than two accounts, the signal is not quota exhaustion, or
 * the current id is unknown to the manifest (defensive; failover must
 * never switch to an account the manifest does not know). Accounts the
 * ledger marks depleted for the billed bucket are skipped — switching
 * into a known-dead account just moves the 429 one hop.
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
  // Round-robin after the active one, skipping known-depleted accounts.
  for (let step = 1; step <= ids.length; step++) {
    const candidate = ids[(at + step) % ids.length];
    if (!depleted.has(candidate)) return candidate;
  }
  return null;
}
