import { describe, it, expect } from "vitest";
import {
  decideFailover,
  type FailoverDecision,
} from "../../src/auth/accounts/failover.js";

/**
 * Pure failover policy: round-robin to the next stored account on a
 * quota-exhausted finish state, gated on multi-account config.
 */

const accounts = [{ id: "a" }, { id: "b" }, { id: "c" }];
const on: FailoverDecision = {
  config: { enabled: true, failoverOnQuota: true },
  accounts,
  currentId: "a",
};

describe("decideFailover", () => {
  it("moves to the NEXT account after the active one (round-robin)", () => {
    expect(decideFailover(true, on)).toBe("b");
  });

  it("wraps around at the end of the roster", () => {
    expect(decideFailover(true, { ...on, currentId: "c" })).toBe("a");
  });

  it("returns null without a quota signal", () => {
    expect(decideFailover(false, on)).toBeNull();
  });

  it("returns null when multi-account is disabled", () => {
    expect(
      decideFailover(true, {
        ...on,
        config: { enabled: false, failoverOnQuota: true },
      }),
    ).toBeNull();
  });

  it("returns null when failoverOnQuota is off", () => {
    expect(
      decideFailover(true, {
        ...on,
        config: { enabled: true, failoverOnQuota: false },
      }),
    ).toBeNull();
  });

  it("returns null with fewer than two accounts", () => {
    expect(decideFailover(true, { ...on, accounts: [{ id: "a" }] })).toBeNull();
    expect(decideFailover(true, { ...on, accounts: [] })).toBeNull();
  });

  it("returns null when the active id is unknown to the manifest", () => {
    expect(decideFailover(true, { ...on, currentId: "ghost" })).toBeNull();
    expect(decideFailover(true, { ...on, currentId: null })).toBeNull();
  });

  it("skips accounts opted OUT of the failover rotation", () => {
    expect(
      decideFailover(true, {
        ...on,
        accounts: [{ id: "a" }, { id: "b", failover: false }, { id: "c" }],
      }),
    ).toBe("c");
  });

  it("routes HOME first: the primary account beats roster order", () => {
    expect(
      decideFailover(true, {
        ...on,
        currentId: "c",
        accounts: [{ id: "a", primary: true }, { id: "b" }, { id: "c" }],
      }),
    ).toBe("a");
  });

  it("does not route home while the home account IS the active one", () => {
    expect(
      decideFailover(true, {
        ...on,
        accounts: [{ id: "a", primary: true }, { id: "b" }, { id: "c" }],
      }),
    ).toBe("b");
  });

  it("falls back to the normal strategy when home is not viable", () => {
    expect(
      decideFailover(true, {
        ...on,
        currentId: "b",
        accounts: [{ id: "a", primary: true }, { id: "b" }, { id: "c" }],
        candidates: [{ id: "a", depleted: true }],
      }),
    ).toBe("c");
  });

  it("skips opted-out AND wrap-around corner cases", () => {
    // b is opted out: a -> c.
    const roster = [{ id: "a" }, { id: "b", failover: false }, { id: "c" }];
    expect(decideFailover(true, { ...on, accounts: roster })).toBe("c");
    // Wrap-around: from c the next viable is a.
    expect(
      decideFailover(true, { ...on, accounts: roster, currentId: "c" }),
    ).toBe("a");
    // ALL others opted out → nowhere to go.
    const solo = [{ id: "a" }, { id: "b", failover: false }];
    expect(
      decideFailover(true, { ...on, accounts: solo, currentId: "a" }),
    ).toBeNull();
    // The ACTIVE account's own flag does not disqualify the decision.
    expect(
      decideFailover(true, {
        ...on,
        accounts: [{ id: "a", failover: false }, { id: "b" }],
        currentId: "a",
      }),
    ).toBe("b");
  });

  it("still skips opted-out accounts that are ALSO depleted", () => {
    const roster = [{ id: "a" }, { id: "b", failover: false }, { id: "c" }];
    expect(
      decideFailover(true, {
        ...on,
        accounts: roster,
        candidates: [
          { id: "c", depleted: true },
          { id: "a", depleted: true },
        ],
      }),
    ).toBeNull(); // b opted out, c depleted → nobody left
  });

  it("skips depleted accounts (the classic case)", () => {
    const roster = [{ id: "a" }, { id: "b" }, { id: "c" }];
    expect(
      decideFailover(true, {
        ...on,
        accounts: roster,
        candidates: [{ id: "b", depleted: true }],
      }),
    ).toBe("c");
    expect(
      decideFailover(true, {
        ...on,
        accounts: roster,
        candidates: [
          { id: "b", depleted: true },
          { id: "c", depleted: true },
        ],
      }),
    ).toBeNull();
  });
});

describe("decideFailover — balanced strategy", () => {
  const balanced: FailoverDecision = {
    ...on,
    config: { enabled: true, failoverOnQuota: true, strategy: "balanced" },
  };

  it("picks the account with the most remaining quota", () => {
    expect(
      decideFailover(true, {
        ...balanced,
        candidates: [
          { id: "b", remaining: 120 },
          { id: "c", remaining: 900 },
        ],
      }),
    ).toBe("c");
  });

  it("ignores remaining data for depleted or opted-out accounts", () => {
    expect(
      decideFailover(true, {
        ...balanced,
        accounts: [{ id: "a" }, { id: "b", failover: false }, { id: "c" }],
        candidates: [
          { id: "b", remaining: 999 },
          { id: "c", remaining: 10, depleted: true },
        ],
      }),
    ).toBeNull();
  });

  it("breaks exact ties randomly, never outside the tied set", () => {
    const picks = new Set<string>();
    for (let i = 0; i < 200 && picks.size < 2; i++) {
      picks.add(
        decideFailover(true, {
          ...balanced,
          candidates: [
            { id: "b", remaining: 500 },
            { id: "c", remaining: 500 },
          ],
        }) ?? "",
      );
    }
    expect([...picks].every((p) => p === "b" || p === "c")).toBe(true);
    expect(picks.size).toBe(2); // randomness exercised both options
  });

  it("falls back to roster order without remaining data", () => {
    expect(decideFailover(true, balanced)).toBe("b");
  });

  it("HOME beats the balanced leader when home is viable", () => {
    expect(
      decideFailover(true, {
        ...balanced,
        currentId: "b",
        accounts: [{ id: "a", primary: true }, { id: "b" }, { id: "c" }],
        candidates: [
          { id: "a", remaining: 100 },
          { id: "c", remaining: 900 },
        ],
      }),
    ).toBe("a");
  });

  it("unknown remaining never beats a known value", () => {
    expect(
      decideFailover(true, {
        ...balanced,
        candidates: [
          { id: "b", remaining: null },
          { id: "c", remaining: 1 },
        ],
      }),
    ).toBe("c");
  });
});
