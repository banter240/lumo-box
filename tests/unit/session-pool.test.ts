import { describe, it, expect, vi } from "vitest";
import { AccountSessionPool } from "../../src/auth/accounts/session-pool.js";
import type { StoredTokens } from "../../src/auth/types.js";

const tokens: StoredTokens = {
  method: "login",
  uid: "uid-1",
  accessToken: "at-1",
  refreshToken: "rt-1",
  extractedAt: "2026-01-01T00:00:00.000Z",
};

function makePool() {
  const sessionApiFor = vi.fn(async () => (async () => ({})) as never);
  const pool = new AccountSessionPool({
    store: {
      readVaultFor: vi.fn(async () => tokens),
    } as never,
    sessionApiFor,
    observeQuota: vi.fn(),
    markDepletedWithLocks: vi.fn(),
    probeAccountQuota: vi.fn(async () => null),
    persistFreshVault: vi.fn(async () => {}),
  });
  return { pool, sessionApiFor };
}

describe("AccountSessionPool", () => {
  it("builds the session api with the account id so the 401 heal can re-read the vault", async () => {
    const { pool, sessionApiFor } = makePool();
    await pool.clientFor("acc-1");
    expect(sessionApiFor).toHaveBeenCalledWith(
      tokens,
      expect.any(Function),
      "acc-1",
    );
  });

  it("caches the client until evict", async () => {
    const { pool, sessionApiFor } = makePool();
    const first = await pool.clientFor("acc-1");
    expect(await pool.clientFor("acc-1")).toBe(first);
    expect(sessionApiFor).toHaveBeenCalledTimes(1);

    pool.evict("acc-1");
    const second = await pool.clientFor("acc-1");
    expect(second).not.toBe(first);
    expect(sessionApiFor).toHaveBeenCalledTimes(2);
  });
});
