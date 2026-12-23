/**
 * Regression tests for the near-floor trickle routing semantics.
 *
 * 1. The bucket-routing wall route's isWalled helper reads the admission
 *    policy (isBucketAdmissible), not the loose servable reading. A holder
 *    inside the floor margin window (remaining in (floor, floor + margin])
 *    is NOT admissible (the margin is reserve, not serving headroom), so
 *    the wall-route migration fires.
 *
 * 2. attemptQuotaFailover's walk admits near-floor-trickle candidates from
 *    round 1, and BOTH live gates must forgive them: isAccountUsableNow
 *    threads admitNearFloor: round >= 1 through to isBucketAdmissible, and
 *    isAccountWritableNow forgives the margin for deliberately admitted
 *    trickle candidates (floor stays hard — the margin mirrors UPSTREAM's
 *    post-wall refusal, but a reservation floor is OUR construct, not a
 *    wall).
 */

import { describe, it, expect, vi } from "vitest";
import type { AccountMeta } from "../../src/auth/accounts/manifest.js";
import {
  createApiServerHarness,
  failoverInc,
  makeFakeTracker,
  snap as baseSnap,
  type SnapLike,
} from "../helpers/api-server-harness.js";
import {
  isAccountUsableNow,
  isAccountWritableNow,
  isAccountWritableNowTrickle,
  isBucketAdmissible,
  isCandidateAdmissibleInRound,
} from "../../src/auth/accounts/plans.js";
import { UPSTREAM_WRITE_MARGIN } from "../../src/lumo-client/wire-constants.js";

// Part 1 — gate semantics (pure functions)

describe("isAccountUsableNow — admitNearFloor semantics", () => {
  // BOTH buckets in the margin window (any single admissible bucket
  // qualifies the account — the loop is an OR):
  //   max: floor 160, remaining 170 → inside (160, 190]
  //   lite: floor 100, remaining 110 → inside (100, 130]
  const floors = { max: 160, lite: 100 };
  const trickle = { max: 170, lite: 110 };

  it("margin-window trickle stays refused without admitNearFloor", () => {
    // Both remainings sit inside their margin windows: servable by the
    // loose reading, but NOT admissible (reserve, not headroom).
    expect(UPSTREAM_WRITE_MARGIN).toBe(30);
    expect(isAccountUsableNow(trickle, { floors })).toBe(false);
  });

  it("admitNearFloor rescues the same trickle account", () => {
    expect(isAccountUsableNow(trickle, { floors, admitNearFloor: true })).toBe(
      true,
    );
  });

  it("admitNearFloor does NOT lift the floor itself", () => {
    expect(
      isAccountUsableNow(
        { max: 160, lite: 100 },
        { floors, admitNearFloor: true },
      ),
    ).toBe(false);
    expect(
      isAccountUsableNow(
        { max: 100, lite: 90 },
        { floors, admitNearFloor: true },
      ),
    ).toBe(false);
  });

  it("a trickle candidate admitted by round 1 policy is round-admissible", () => {
    expect(
      isCandidateAdmissibleInRound({
        round: 0,
        locked: false,
        depleted: false,
        nearFloorTrickle: true,
        lockedWithReserve: false,
      }),
    ).toBe(false);
    expect(
      isCandidateAdmissibleInRound({
        round: 1,
        locked: false,
        depleted: false,
        nearFloorTrickle: true,
        lockedWithReserve: false,
      }),
    ).toBe(true);
  });
});

describe("write gates — margin is for real walls, floors are ours", () => {
  const floors = { max: 50, lite: 40 };
  const limits = { max: 70, lite: 70 };

  it("isAccountWritableNow keeps floor + margin (post-wall hysteresis)", () => {
    // 70 is above the floor but inside floor + margin: refused.
    expect(isAccountWritableNow(limits, { floors })).toBe(false);
    // 81 clears floor 50 + margin 30: accepted.
    expect(isAccountWritableNow({ max: 81, lite: 81 }, { floors })).toBe(true);
  });

  it("isAccountWritableNowTrickle requires only remaining > floor", () => {
    expect(isAccountWritableNowTrickle(limits, { floors })).toBe(true);
    expect(isAccountWritableNowTrickle({ max: 51, lite: 51 }, { floors })).toBe(
      true,
    );
    // Floor stays HARD: at/below it never qualifies, margin tier or not
    // (BOTH buckets at/below — any single bucket above its floor is
    // enough, the loop is an OR).
    expect(isAccountWritableNowTrickle({ max: 50, lite: 40 }, { floors })).toBe(
      false,
    );
    expect(isAccountWritableNowTrickle({ max: 45, lite: 40 }, { floors })).toBe(
      false,
    );
    // A single above-floor bucket suffices (lite 41 > 40).
    expect(isAccountWritableNowTrickle({ max: 40, lite: 41 }, { floors })).toBe(
      true,
    );
  });

  it("isBucketAdmissible stays the SSOT: margin window refused, admitNearFloor admits, floor never", () => {
    expect(isBucketAdmissible({ remaining: 70 }, { floor: 50 })).toBe(false);
    expect(
      isBucketAdmissible(
        { remaining: 70 },
        { floor: 50, admitNearFloor: true },
      ),
    ).toBe(true);
    expect(
      isBucketAdmissible(
        { remaining: 50 },
        { floor: 50, admitNearFloor: true },
      ),
    ).toBe(false);
  });
});

// Part 2 — attemptQuotaFailover commits a trickle candidate (walk admits
// round 1, both live gates forgive it).

function snap(
  max: number,
  lite: number,
  opts: { maxRefreshing?: boolean; liteRefreshing?: boolean } = {},
): SnapLike {
  return baseSnap(max, lite, opts);
}

interface Harness {
  trigger: () => Promise<string | null>;
  probes: string[];
  probe: ReturnType<typeof vi.fn>;
  activate: ReturnType<typeof vi.fn>;
}

function makeHarness(opts: {
  accounts: Partial<AccountMeta>[];
  activeId: string;
  snapshots: Record<string, SnapLike>;
  locks: Record<string, Array<"max" | "lite">>;
  probeResults: Record<string, Record<string, number | null> | null>;
}): Harness {
  const tracker = makeFakeTracker(opts.snapshots, opts.locks);
  const h = createApiServerHarness({
    accounts: opts.accounts,
    activeId: opts.activeId,
    routing: "account",
    strategy: "sequential",
    tracker,
    probeResults: opts.probeResults,
  });
  return {
    trigger: () => h.priv.attemptQuotaFailover(),
    probes: h.probes,
    probe: h.probe,
    activate: h.activate,
  };
}

describe("attemptQuotaFailover — near-floor trickle admission", () => {
  it("trickle candidate (max=70, floor=50, refreshing) is committed in round 1", async () => {
    // Current account: both buckets at 0. Candidate B: max 70 vs floor 50
    // — inside the margin window (70 <= 50 + 30), refreshing (the near-
    // floor trickle), unlocked. The walk admits B at round 1 and both
    // live gates must forgive it: the usable gate via admitNearFloor and
    // the write gate via the trickle path (plain writable needs floor + 30).
    const h = makeHarness({
      activeId: "cur",
      accounts: [
        { id: "cur", floors: { max: 50, lite: 40 } },
        { id: "trickle", floors: { max: 50, lite: 40 } },
      ],
      snapshots: {
        cur: snap(0, 0),
        trickle: snap(70, 70, { maxRefreshing: true, liteRefreshing: true }),
      },
      locks: {},
      probeResults: { trickle: { max: 70, lite: 70 } },
    });

    const result = await h.trigger();

    expect(result).toBe("trickle");
    expect(h.probes).toEqual(["trickle"]);
    expect(h.activate).toHaveBeenCalledWith("trickle");
    expect(failoverInc).toHaveBeenCalledWith({
      from: "cur",
      to: "trickle",
    });
  });

  it("trickle stays floor-hard: remaining 45 below floor 50 is never admitted in any round", async () => {
    const h = makeHarness({
      activeId: "cur",
      accounts: [
        { id: "cur", floors: { max: 50, lite: 40 } },
        { id: "subfloor", floors: { max: 50, lite: 40 } },
      ],
      snapshots: {
        cur: snap(0, 0),
        subfloor: snap(45, 45, { maxRefreshing: true, liteRefreshing: true }),
      },
      locks: {},
      probeResults: { subfloor: { max: 45, lite: 45 } },
    });

    const result = await h.trigger();

    expect(result).toBeNull();
    expect(h.probes).toEqual([]);
    expect(h.activate).not.toHaveBeenCalled();
  });

  it("a trickle candidate whose live probe hits the margin is committed via the trickle write tier only", async () => {
    // Same shape as the first test, but assert the gate split directly:
    // the strict write gate refuses (inside floor + margin), the trickle
    // tier forgives the margin, the floor stays hard.
    const limits = { max: 70, lite: 70 };
    const floors = { max: 50, lite: 40 };
    expect(isAccountWritableNow(limits, { floors })).toBe(false);
    expect(isAccountWritableNowTrickle(limits, { floors })).toBe(true);
    expect(isAccountUsableNow(limits, { floors, admitNearFloor: true })).toBe(
      true,
    );
  });
});
