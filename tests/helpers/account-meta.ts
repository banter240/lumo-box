/**
 * Shared account-roster fixture for tests.
 *
 * Four test files grew byte-identical copies of an `account(id)` builder
 * for AccountMeta rosters (API-route harnesses and wiring tests). Kept
 * intentionally minimal — neutral ids/labels, fresh timestamps, no
 * floors/plan/failover so callers opt into extras via the `extra`
 * spread, exactly like the inlined originals.
 */

import type { AccountMeta } from "../../src/auth/accounts/manifest.js";

/** Neutral roster entry: unique label per id, no policy flags set. */
export function testAccount(
  id: string,
  extra: Partial<AccountMeta> = {},
): AccountMeta {
  return {
    id,
    label: `Account ${id}`,
    userId: id,
    method: "login",
    createdAt: new Date().toISOString(),
    lastRefreshAt: new Date().toISOString(),
    ...extra,
  };
}
