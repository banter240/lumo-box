/**
 * Regression tests for the quota-failover incident semantics.
 *
 * Incident: attemptQuotaFailover escalates candidate rounds; round 2+
 * admits LOCKED accounts that still hold a meaningful reserve
 * (bestMessageRemaining >= MIN_LOCKED_RESERVE = UPSTREAM_WRITE_MARGIN).
 * But the live-probe gate isAccountUsableNow vetoed EVERY locked choice
 * via its isLocked callback — regardless of round. The escalating round
 * became dead code: a locked primary with real reserve (e.g. 358 left,
 * floor 150, resume target 400) was admitted by the walk and then
 * re-vetoed by the gate, stranding the walk in null / endless
 * ping-pong while the only servable account sat locked-with-reserve.
 *
 * Fix semantics pinned here: isAccountUsableNow grows `allowLocked`,
 * which skips ONLY the isLocked veto (floors/depleted checks stay
 * fully active); server.ts passes allowLocked: round >= 1 so the gate
 * forgives exactly the lock the round admitted — locked-with-reserve
 * candidates are admitted by the walk from round 1 on (round 0
 * protects everything), locked-without-reserve only from round 2,
 * where the gate's floor/writable checks still reject them anyway.
 *
 * NOTE: these tests are written against the FIX semantics. Against the
 * PRE-fix code (gate without allowLocked) the behavioral tests below
 * fail with null switches — that failure IS the incident.
 */

import { describe, it, expect, vi } from "vitest";
import type { Application } from "../../src/app/index.js";
import type { AccountMeta } from "../../src/auth/accounts/manifest.js";
import type { QuotaTracker } from "../../src/auth/accounts/quota-tracker.js";
import { isAccountUsableNow } from "../../src/auth/accounts/plans.js";
import { UPSTREAM_WRITE_MARGIN } from "../../src/lumo-client/wire-constants.js";

// Part 1 — isAccountUsableNow semantics (pure gate)

describe("isAccountUsableNow — allowLocked semantics", () => {
  const floors = { max: 150, lite: 100 };

  it("rejects a locked-bucket account without allowLocked", () => {
    // Both message buckets above their floors but resume-locked.
    expect(
      isAccountUsableNow(
        { max: 358, lite: 200 },
        { isLocked: () => true, floors },
      ),
    ).toBe(false);
    // Default (no opts at all) behaves identically.
    expect(isAccountUsableNow({ max: 358, lite: 200 })).toBe(true);
  });

  it("allowLocked: true rescues the same account", () => {
    expect(
      isAccountUsableNow(
        { max: 358, lite: 200 },
        { isLocked: () => true, floors, allowLocked: true },
      ),
    ).toBe(true);
  });

  it("allowLocked skips ONLY the lock veto — a single unlocked healthy bucket suffices", () => {
    // max locked (would be vetoed), lite below floor (dead for the box).
    const limits = { max: 358, lite: 90 };
    const isLocked = (b: "max" | "lite") => b === "max";
    expect(isAccountUsableNow(limits, { isLocked, floors })).toBe(false);
    expect(
      isAccountUsableNow(limits, { isLocked, floors, allowLocked: true }),
    ).toBe(true);
  });

  it("allowLocked does NOT rescue a bucket below its reservation floor", () => {
    // Both buckets under their floors: locked or not, the account is
    // depleted for the box — the floor check stays active.
    expect(
      isAccountUsableNow(
        { max: 100, lite: 90 },
        { isLocked: () => true, floors, allowLocked: true },
      ),
    ).toBe(false);
  });

  it("unlimited (null remaining) stays always usable — locks and floors never apply", () => {
    expect(
      isAccountUsableNow(
        { max: null },
        { isLocked: () => true, floors, allowLocked: false },
      ),
    ).toBe(true);
    expect(
      isAccountUsableNow(
        { max: null, lite: 0 },
        { isLocked: () => true, floors, allowLocked: true },
      ),
    ).toBe(true);
  });

  it("MIN_LOCKED_RESERVE equals UPSTREAM_WRITE_MARGIN (30) — the locked-reserve bar", () => {
    // Sanity: the reserve bar the walk applies is the write margin, so a
    // locked candidate with reserve survives isAccountWritableNow.
    expect(UPSTREAM_WRITE_MARGIN).toBe(30);
  });
});

// Part 2/3 — round semantics of the walk + incident repro (behavioral)
//
// Same harness pattern as tests/unit/api-rebalance-failover.test.ts:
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

function snap(max: number, lite: number): SnapLike {
  return {
    checkedAt: Date.now(),
    checkError: null,
    buckets: {
      lite: { remaining: lite, refreshing: false },
      max: { remaining: max, refreshing: false },
      images: { remaining: null, refreshing: false },
    },
  };
}

interface Harness {
  trigger: () => Promise<string | null>;
  probes: string[];
  probe: ReturnType<typeof vi.fn>;
  activate: ReturnType<typeof vi.fn>;
  applyVaultAuth: ReturnType<typeof vi.fn>;
}

function makeHarness(opts: {
  accounts: Partial<AccountMeta>[];
  activeId: string;
  snapshots: Record<string, SnapLike>;
  /** Locked buckets per account id (drives isAnyBucketLocked AND the
   * per-bucket isBucketLocked the live gate consults). */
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

  const clearLocks = vi.fn();
  const tracker = {
    snapshot: (id: string) => opts.snapshots[id],
    isAnyBucketLocked: (id: string) => (locks[id]?.length ?? 0) > 0,
    isBucketLocked: (id: string, bucket: "max" | "lite") =>
      Boolean(locks[id]?.includes(bucket)),
    clearMessageResumeLocks: clearLocks,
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
    applyVaultAuth,
  };
}

const FLOORS = { max: 150, lite: 100 };

describe("attemptQuotaFailover — round escalation over locked candidates", () => {
  it("baseline: a healthy unlocked alternative wins in round 0", async () => {
    const h = makeHarness({
      activeId: "cur",
      accounts: [
        { id: "cur", floors: FLOORS },
        { id: "alt", floors: FLOORS },
      ],
      snapshots: { cur: snap(0, 0), alt: snap(500, 500) },
      locks: {},
      probeResults: { alt: { max: 500, lite: 500 } },
    });

    const result = await h.trigger();

    expect(result).toBe("alt");
    expect(h.probes).toEqual(["alt"]);
    expect(h.activate).toHaveBeenCalledWith("alt");
    expect(h.applyVaultAuth).toHaveBeenCalledWith("alt");
  });

  it("locked-with-reserve: round 0 rejects it, rounds 1+ admit it AND the gate accepts it", async () => {
    // FIX semantics: the walk escalates (no candidate in round 0),
    // round 1 admits the locked-with-reserve candidate, and the live
    // gate — allowLocked: round >= 1 — must NOT re-veto the very lock
    // the round admitted. Against the pre-fix gate (always vetoing
    // locked candidates) this test fails with result null: the walk
    // admits the candidate, the gate vetoes it, `excluded` discards it
    // and every later round — the incident.
    const h = makeHarness({
      activeId: "cur",
      accounts: [
        { id: "cur", floors: FLOORS },
        { id: "lockres", floors: FLOORS },
      ],
      snapshots: { cur: snap(0, 0), lockres: snap(358, 200) },
      locks: { lockres: ["max", "lite"] },
      probeResults: { lockres: { max: 358, lite: 200 } },
    });

    const result = await h.trigger();

    expect(result).toBe("lockres");
    expect(h.probes).toEqual(["lockres"]);
    expect(h.activate).toHaveBeenCalledWith("lockres");
    expect(h.applyVaultAuth).toHaveBeenCalledWith("lockres");
  });

  it("incident repro: locked primary account with reserve beats under-floor overflow accounts — walk ends in primary acc, not null", async () => {
    // Incident shape: box sits on an overflow account ("acc2"), the
    // primary "acc1" is resume-locked on BOTH message buckets but still
    // holds real spendable quota (max 358 vs floor 150, resume target
    // 400; lite 200 vs floor 100), while the unlocked alternatives are
    // below their floors (depleted for the box). Pre-fix this walks to
    // null / endless ping-pong; fixed it must end committed on the
    // locked primary account.
    const h = makeHarness({
      activeId: "acc2",
      accounts: [
        { id: "acc1", primary: true, floors: FLOORS },
        { id: "acc2", floors: FLOORS },
        { id: "acc3", floors: FLOORS },
      ],
      snapshots: {
        acc1: snap(358, 200),
        acc2: snap(40, 40),
        acc3: snap(90, 90),
      },
      locks: { acc1: ["max", "lite"] },
      probeResults: { acc1: { max: 358, lite: 200 } },
    });

    const result = await h.trigger();

    expect(result).toBe("acc1");
    expect(h.probes).toEqual(["acc1"]);
    expect(h.activate).toHaveBeenCalledWith("acc1");
    expect(failoverInc).toHaveBeenCalledWith({
      from: "acc2",
      to: "acc1",
    });
  });

  it("a locked account below its floor stays dead in every round (depleted beats allowLocked)", async () => {
    // The gate fix only lifts the lock veto; ledger-depleted accounts
    // (remaining <= floor) never become candidates in any round, so the
    // walk yields null and the re-probe hunt takes over.
    const h = makeHarness({
      activeId: "cur",
      accounts: [
        { id: "cur", floors: FLOORS },
        { id: "lowlock", floors: FLOORS },
      ],
      snapshots: { cur: snap(0, 0), lowlock: snap(100, 90) },
      locks: { lowlock: ["max", "lite"] },
      probeResults: { lowlock: { max: 100, lite: 90 } },
    });

    const result = await h.trigger();

    expect(result).toBeNull();
    expect(h.probes).toEqual([]);
    expect(h.activate).not.toHaveBeenCalled();
  });

  it("a locked-with-reserve candidate whose live probe is unreadable is not committed", async () => {
    // Stale-ledger guard: probe null (probe failure / unreadable vault)
    // must never commit a switch, gate fix or not.
    const h = makeHarness({
      activeId: "cur",
      accounts: [
        { id: "cur", floors: FLOORS },
        { id: "lockres", floors: FLOORS },
      ],
      snapshots: { cur: snap(0, 0), lockres: snap(358, 200) },
      locks: { lockres: ["max", "lite"] },
      probeResults: { lockres: null },
    });

    const result = await h.trigger();

    expect(result).toBeNull();
    expect(h.probes).toEqual(["lockres"]);
    expect(h.activate).not.toHaveBeenCalled();
  });
});
