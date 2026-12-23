/**
 * Regression tests for the 2026-12-17 P1 review findings in the routing
 * pipeline (branch wt/p1-fixes).
 *
 * P1-1 — the bucket-routing wall route's isWalled helper used the LOOSE
 * servable reading, so a holder inside the floor margin window
 * (remaining in (floor, floor + margin]) counted as "not walled" and the
 * wall-route migration never fired, even though the bucket is NOT
 * admissible (the margin is reserve, not serving headroom). Fixed: the
 * helper reads THE admission policy (isBucketAdmissible).
 *
 * P1-2 — attemptQuotaFailover's walk admitted near-floor-trickle
 * candidates from round 1, but BOTH live gates refused them:
 * isAccountUsableNow vetoed via the margin window (no admitNearFloor)
 * and isAccountWritableNow required floor + UPSTREAM_WRITE_MARGIN — a
 * trickle candidate sits by definition inside that margin, so the round
 * escalation was dead code and the walk always ended null. Fixed: the
 * usable gate threads admitNearFloor: round >= 1 through to
 * isBucketAdmissible, and the write gate forgives the margin for
 * deliberately admitted trickle candidates (floor stays hard — the
 * margin mirrors UPSTREAM's post-wall refusal, but a reservation floor
 * is OUR construct, not a wall).
 *
 * NOTE: the behavioral tests pin the FIXED semantics; against the
 * pre-fix code they fail with null switches / no migration — that
 * failure IS the finding.
 */

import { describe, it, expect, vi } from "vitest";
import type { Application } from "../../src/app/index.js";
import type { AccountMeta } from "../../src/auth/accounts/manifest.js";
import type { QuotaTracker } from "../../src/auth/accounts/quota-tracker.js";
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

// Part 2 — P1-2 behavioral: attemptQuotaFailover commits a trickle
// candidate (walk admits round 1, BOTH live gates forgive it).
//
// Same harness pattern as tests/unit/failover-locked-resume.test.ts:
// config, metrics and the skill runtime are module-mocked; the
// Application is a fake exposing store/tracker/probe seams.

// Per-test mutable multi-account config; the hoisted mock reads these
// bindings at call time.
let maConfig: Record<string, unknown> = {
  enabled: true,
  maxAccounts: 3,
  failoverOnQuota: true,
  strategy: "sequential",
  balanceThreshold: 50,
  refreshInactive: true,
  resumeLitePercent: 40,
  resumeMaxPercent: 40,
  resumeImagesPercent: 10,
  reprobe: {
    intervalMs: 60_000,
    idleMinutesMin: 5,
    idleMinutesMax: 15,
    idlePollMinutes: 15,
  },
};

vi.mock("../../src/app/config.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../src/app/config.js")>();
  return {
    ...orig,
    getMultiAccountConfig: () => ({ ...maConfig }),
  };
});

const failoverInc = vi.fn();
vi.mock("../../src/app/metrics.js", async (importOriginal) => {
  const orig =
    await importOriginal<typeof import("../../src/app/metrics.js")>();
  return {
    ...orig,
    getMetrics: () => ({ accountFailoversTotal: { inc: failoverInc } }),
  };
});

vi.mock("../../src/skills/runtime.js", () => ({
  getSkillRuntime: () => ({
    cache: { activate: vi.fn(), syncOnce: vi.fn(async () => {}) },
    sync: { syncOnce: vi.fn(async () => {}) },
    refresh: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    account: () => null,
    registry: () => undefined,
  }),
  resetSkillRuntime: vi.fn(),
}));

const { APIServer } = await import("../../src/api/server.js");

type BucketLike = { remaining: number | null; refreshing?: boolean };
type SnapLike = {
  checkedAt: number;
  checkError: string | null;
  buckets: { lite: BucketLike; max: BucketLike; images: BucketLike };
};

function snap(
  max: number,
  lite: number,
  opts: { maxRefreshing?: boolean; liteRefreshing?: boolean } = {},
): SnapLike {
  return {
    checkedAt: Date.now(),
    checkError: null,
    buckets: {
      lite: { remaining: lite, refreshing: opts.liteRefreshing ?? false },
      max: { remaining: max, refreshing: opts.maxRefreshing ?? false },
      images: { remaining: null, refreshing: false },
    },
  };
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
  maConfig = {
    ...maConfig,
    enabled: true,
    failoverOnQuota: true,
    strategy: "sequential",
  };
  const accounts = opts.accounts.map((a) => ({
    id: "x",
    label: "",
    userId: "u",
    method: "password" as const,
    createdAt: "2026-01-01T00:00:00Z",
    lastRefreshAt: "2026-01-01T00:00:00Z",
    ...a,
  }));
  const locks = opts.locks;
  const probes: string[] = [];
  const activate = vi.fn(async () => {});
  const applyVaultAuth = vi.fn(async () => {});
  const probe = vi.fn(async (id: string) => {
    probes.push(id);
    return opts.probeResults[id] ?? null;
  });

  const tracker = {
    snapshot: (id: string) => opts.snapshots[id],
    isAnyBucketLocked: (id: string) => (locks[id]?.length ?? 0) > 0,
    isBucketLocked: (id: string, bucket: "max" | "lite") =>
      Boolean(locks[id]?.includes(bucket)),
    clearMessageResumeLocks: vi.fn(),
  } as unknown as QuotaTracker;

  const fakeApp = {
    getActiveAccountId: () => opts.activeId,
    getAccountStore: () => ({
      list: async () => accounts,
      activate,
      getActiveAccountId: async () => opts.activeId,
      manifestPath: () => "/nonexistent/manifest.json",
    }),
    getQuotaTracker: () => tracker,
    probeAccountQuota: probe,
    applyVaultAuth,
    getConversationStore: () => ({}),
    isAuthenticated: () => true,
    isSyncInitialized: () => false,
    getAuthManager: () => undefined,
    getSessionNotice: () => null,
    setOnSessionInvalid: () => {},
    getLumoClient: () => undefined,
    getQuotaReprobeScanner: () => undefined,
  };

  const server = new APIServer(fakeApp as unknown as Application);
  const priv = server as unknown as {
    attemptQuotaFailover: () => Promise<string | null>;
  };
  return {
    trigger: () => priv.attemptQuotaFailover(),
    probes,
    probe,
    activate,
  };
}

describe("attemptQuotaFailover — near-floor trickle admission (P1-2)", () => {
  it("trickle candidate (max=70, floor=50, refreshing) is committed in round 1 — pre-fix this returned null", async () => {
    // Current account: both buckets at 0. Candidate B: max 70 vs floor 50
    // — inside the margin window (70 <= 50 + 30), refreshing (the near-
    // floor trickle), unlocked. Pre-fix: the walk admitted B at round 1,
    // but the usable gate vetoed it (margin window) and the write gate
    // demanded floor + 30 (= 81) — double veto, excluded, walk null.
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
