import { describe, it, expect } from "vitest";
import {
  decideFailover,
  type FailoverDecision,
} from "../../src/auth/accounts/failover.js";

/**
 * Pure failover policy (tranche 2): round-robin to the next stored account
 * on a quota-exhausted finish state, gated on multi-account config.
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
});
