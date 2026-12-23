/**
 * isBucketAdmissible — THE admission policy (SSOT, plans.ts) behind
 * every lock/floor decision: the bucket-routing pre-flight gate
 * (checkQuotaFloor), the bucket-routing survivor pick
 * (resolveRequestAccount wall route), and the account-mode gate
 * (isAccountUsableNow). All three consume this one function, so account
 * mode and bucket mode behave IDENTICALLY — the only difference between
 * routing modes is WHO compares (a whole account vs. a single bucket
 * pool), never WHAT qualifies.
 *
 * Layers, stated exactly once: floors are hard in every tier; the
 * lock is refused in the plain tier; the escalation tier admits
 * locked-with-reserve candidates (>= UPSTREAM_WRITE_MARGIN).
 */

import { describe, it, expect } from "vitest";
import {
  isBucketAdmissible,
  RESUME_LOCK_MIN_RESERVE,
} from "../../src/auth/accounts/plans.js";
import { UPSTREAM_WRITE_MARGIN } from "../../src/lumo-client/wire-constants.js";

describe("RESUME_LOCK_MIN_RESERVE wiring", () => {
  it("equals the upstream write margin", () => {
    expect(RESUME_LOCK_MIN_RESERVE).toBe(UPSTREAM_WRITE_MARGIN);
  });
});

describe("isBucketAdmissible — plain tier (admitLocked: false)", () => {
  it("admits an unlocked bucket with remaining", () => {
    expect(isBucketAdmissible({ remaining: 10 }, {})).toBe(true);
  });

  it("admits an unlimited bucket (null remaining, not locked)", () => {
    expect(isBucketAdmissible({ remaining: null }, {})).toBe(true);
  });

  it("rejects a missing bucket view", () => {
    expect(isBucketAdmissible(undefined, {})).toBe(false);
    expect(isBucketAdmissible(null, {})).toBe(false);
  });

  it("rejects a locked bucket in the plain tier — even with reserve", () => {
    expect(isBucketAdmissible({ remaining: 500 }, { locked: true })).toBe(
      false,
    );
  });

  it("rejects a floor-depleted bucket — floors are HARD in every tier", () => {
    expect(isBucketAdmissible({ remaining: 5 }, { floor: 50 })).toBe(false);
    expect(
      isBucketAdmissible(
        { remaining: 500 },
        { floor: 600, locked: true, admitLocked: true },
      ),
    ).toBe(false);
  });
});

describe("isBucketAdmissible — escalation tier (admitLocked: true)", () => {
  it("admits a locked-with-reserve candidate at exactly the margin", () => {
    expect(
      isBucketAdmissible(
        { remaining: UPSTREAM_WRITE_MARGIN },
        { locked: true, admitLocked: true },
      ),
    ).toBe(true);
  });

  it("admits a locked candidate comfortably above the margin", () => {
    // The production case: 304 remaining, floor absent, resume target 400.
    expect(
      isBucketAdmissible(
        { remaining: 304 },
        { locked: true, admitLocked: true },
      ),
    ).toBe(true);
  });

  it("rejects a locked candidate below the margin (real wall, not hysteresis)", () => {
    expect(
      isBucketAdmissible(
        { remaining: UPSTREAM_WRITE_MARGIN - 1 },
        { locked: true, admitLocked: true },
      ),
    ).toBe(false);
  });

  it("rejects a locked candidate with zero remaining", () => {
    expect(
      isBucketAdmissible({ remaining: 0 }, { locked: true, admitLocked: true }),
    ).toBe(false);
  });

  it("a floor-depleted locked-with-reserve candidate stays rejected — floors win", () => {
    expect(
      isBucketAdmissible(
        { remaining: 500 },
        { floor: 600, locked: true, admitLocked: true },
      ),
    ).toBe(false);
  });
});
