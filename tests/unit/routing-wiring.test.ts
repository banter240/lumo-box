/**
 * End-to-end WIRING tests for the bucket-routing/floor policy on
 * APIServer (src/api/server.ts). The policy unit tests
 * (bucket-admission-policy.test.ts) pin plans.ts in isolation — but the
 * recurring bug family of this sprint was "locked candidates are
 * re-vetoed IN THE WIRING": the SSOT admitted a locked-with-reserve
 * candidate while the call site in server.ts silently refused it again.
 * These tests exercise the private wiring methods directly so that
 * class of regression fails here, not in production:
 *
 *   - pickBucketSurvivor(): the SSOT survivor pick shared by the wall
 *     route and the pre-flight gate's wall-lookahead (round 0 plain /
 *     round 2 locked-with-reserve, floors hard, excludeId, ordering).
 *   - checkQuotaFloor(): the pre-flight gate — bucket mode must do the
 *     wall LOOKAHEAD (a surviving candidate means "not depleted, let
 *     routing migrate"); account mode keeps the hard refusal.
 *   - bucketRebalanceAfterTurn() (via maybeRebalanceAfterTurn, queue
 *     idle): per-pool balanced drain with primary tiebreak and the
 *     sequential unlock-triggered failback.
 *
 * The APIServer is instantiated directly; config, metrics and the skill
 * runtime are mocked (same module-override pattern as
 * api-rebalance-failback.test.ts), Application/store/tracker are fakes
 * shaped like the real interfaces. Private methods are reached through
 * a `server as unknown as {...}` cast.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Application } from "../../src/app/index.js";
import type { AccountMeta } from "../../src/auth/accounts/manifest.js";
import { testAccount } from "../helpers/account-meta.js";
import type { QuotaBucketName } from "../../src/auth/accounts/plans.js";
import type { QuotaTracker } from "../../src/auth/accounts/quota-tracker.js";
import {
  resetAffinity,
  bindConversation,
  lookupBinding,
} from "../../src/conversations/affinity.js";

// Per-test mutable multi-account config; the mock is hoisted but the
// arrow bodies only read these bindings at call time (after init).
let maConfig: Record<string, unknown> = {
  enabled: true,
  maxAccounts: 3,
  failoverOnQuota: true,
  strategy: "balanced",
  routing: "bucket",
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

// Fake metrics: asserting through a vi.fn keeps these tests decoupled
// from metrics.ts (same as api-rebalance-failback.test.ts).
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

const ACC_HOLDER = "acc-holder";
const ACC_SURVIVOR = "acc-survivor";
const ACC_LEADER = "acc-leader";
const ACC_PRIMARY = "acc-primary";

type FakeBucket = { remaining: number | null; refreshing?: boolean };
type FakeSnap = {
  checkedAt: number;
  checkError: string | null;
  buckets: { lite: FakeBucket; max: FakeBucket; images: FakeBucket };
};

function snap(
  max: number | null,
  lite: number | null = null,
  flags: { maxRefreshing?: boolean; liteRefreshing?: boolean } = {},
): FakeSnap {
  return {
    checkedAt: Date.now(),
    checkError: null,
    buckets: {
      lite: { remaining: lite, refreshing: flags.liteRefreshing ?? false },
      max: { remaining: max, refreshing: flags.maxRefreshing ?? false },
      images: { remaining: null, refreshing: false },
    },
  };
}

interface FakeTrackerEntry {
  snap: FakeSnap;
  lockedMax?: boolean;
  lockedLite?: boolean;
}

/** Minimal fake shaped like the tracker surface the wiring touches. */
function makeTracker(entries: Record<string, FakeTrackerEntry>): QuotaTracker {
  return {
    snapshot: (id: string) => entries[id]?.snap,
    isBucketLocked: (id: string, bucket: QuotaBucketName): boolean =>
      bucket === "max"
        ? Boolean(entries[id]?.lockedMax)
        : bucket === "lite"
          ? Boolean(entries[id]?.lockedLite)
          : false,
    isAnyBucketLocked: (id: string): boolean =>
      Boolean(entries[id]?.lockedMax || entries[id]?.lockedLite),
    clearMessageResumeLocks: (id: string): void => {
      const e = entries[id];
      if (!e) return;
      e.lockedMax = false;
      e.lockedLite = false;
    },
  } as unknown as QuotaTracker;
}

const account = testAccount;

interface WiringHarness {
  priv: {
    pickBucketSurvivor: (
      accounts: AccountMeta[],
      tracker: QuotaTracker | null,
      opts: {
        excludeId: string | null;
        bucket: QuotaBucketName;
        round: number;
        preferPrimaryWithin?: number;
      },
    ) => AccountMeta | undefined;
    checkQuotaFloor: (
      tier: string,
      conversationId: string | null | undefined,
    ) => Promise<{
      depleted: boolean;
      bucket: string;
      remaining: number | null;
    } | null>;
    maybeRebalanceAfterTurn: (tier?: string) => void;
  };
  activateServing: ReturnType<typeof vi.fn>;
  probe: ReturnType<typeof vi.fn>;
}

/**
 * Fresh APIServer per scenario: a brand-new instance owns its own
 * RequestQueue (idle unless a test queues work) and its
 * rebalanceRunning flag, so scenarios never leak into each other.
 */
function makeHarness(opts: {
  routing?: "bucket" | "account";
  strategy?: "sequential" | "balanced";
  balanceThreshold?: number;
  accounts: Partial<AccountMeta>[];
  activeId?: string | null;
  serving?: {
    lite?: string | null;
    max?: string | null;
    images?: string | null;
  };
  tracker: QuotaTracker;
  probeResult?: Record<string, number | null> | null;
  /** Pre-satisfy the balance hold counter (bucket keys + __account)
   * with the initial holders, so a test exercises the DRAIN decision
   * itself rather than the anti-ping-pong hold. Default ON. */
  primeHold?: boolean;
}): WiringHarness {
  maConfig = {
    ...maConfig,
    enabled: true,
    routing: opts.routing ?? "bucket",
    strategy: opts.strategy ?? "balanced",
    balanceThreshold: opts.balanceThreshold ?? 50,
  };
  const accounts = opts.accounts.map((a) => account(a.id ?? "x", a));
  const activateServing = vi.fn(async () => {});
  const probe = vi.fn(
    async () =>
      (opts.probeResult === undefined ? null : opts.probeResult) as Record<
        string,
        number | null
      > | null,
  );

  const fakeApp = {
    getActiveAccountId: () => opts.activeId ?? null,
    getAccountStore: () => ({
      list: async () => accounts,
      activate: vi.fn(async () => {}),
      activateServing,
      getActiveAccountId: async () => opts.activeId ?? null,
      manifestPath: () => "/nonexistent/manifest.json",
    }),
    getQuotaTracker: () => opts.tracker,
    getServingState: async () => ({
      serving: {
        lite: opts.serving?.lite ?? null,
        max: opts.serving?.max ?? null,
        images: opts.serving?.images ?? null,
      },
      activeId: opts.activeId ?? null,
    }),
    probeAccountQuota: probe,
    applyVaultAuth: vi.fn(async () => {}),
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
  if (opts.primeHold !== false) {
    const m = new Map<string, { id: string; served: number }>();
    for (const [b, id] of Object.entries({
      max: opts.serving?.max ?? null,
      lite: opts.serving?.lite ?? null,
      images: opts.serving?.images ?? null,
      __account: opts.activeId ?? null,
    })) {
      if (id) m.set(b, { id, served: 10_000 });
    }
    (
      server as unknown as { balanceServedBy: Map<string, { id: string; served: number }> }
    ).balanceServedBy = m;
  }
  const priv = server as unknown as WiringHarness["priv"];
  return { priv, activateServing, probe };
}

/** Let the fire-and-forget async chain run to completion. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setImmediate(r));
  }
}

beforeEach(() => {
  failoverInc.mockClear();
  resetAffinity();
});

describe("pickBucketSurvivor: SSOT survivor pick (wall route + gate lookahead)", () => {
  it("round 0 admits unlocked survivors clearing floor + UPSTREAM_WRITE_MARGIN and ignores locked candidates entirely", () => {
    // ACC_SURVIVOR is locked WITH reserve (180 >= floor 100 + 30): the
    // exact candidate the sprint's bug family re-vetoed. Round 0 must
    // still refuse it — the lock alone is the round policy's call.
    const tracker = makeTracker({
      [ACC_HOLDER]: { snap: snap(400), lockedMax: true },
      [ACC_SURVIVOR]: { snap: snap(180) },
    });
    const accounts = [
      account(ACC_HOLDER, { floors: { max: 100 } }),
      account(ACC_SURVIVOR, { floors: { max: 100 } }),
    ];
    const picked = makeHarness({ accounts, tracker }).priv.pickBucketSurvivor(
      accounts,
      tracker,
      { excludeId: null, bucket: "max", round: 0 },
    );
    expect(picked?.id).toBe(ACC_SURVIVOR);
  });

  it("round 0 enforces the floor margin window: floor+29 is refused, floor+30 is admitted", () => {
    const tracker = makeTracker({
      [ACC_HOLDER]: { snap: snap(129) },
      [ACC_SURVIVOR]: { snap: snap(130) },
    });
    const accounts = [
      account(ACC_HOLDER, { floors: { max: 100 } }),
      account(ACC_SURVIVOR, { floors: { max: 100 } }),
    ];
    const h = makeHarness({ accounts, tracker });
    const near = h.priv.pickBucketSurvivor([accounts[0]], tracker, {
      excludeId: null,
      bucket: "max",
      round: 0,
    });
    expect(near).toBeUndefined();
    const cleared = h.priv.pickBucketSurvivor(accounts, tracker, {
      excludeId: null,
      bucket: "max",
      round: 0,
    });
    expect(cleared?.id).toBe(ACC_SURVIVOR);
  });

  it("round 2 ADMITS a locked candidate with reserve (remaining 180, floor 100) — THE regression guard", () => {
    // This is the 3x-broken case: an escalation round that reaches the
    // lock decision and admits locked-with-reserve instead of silently
    // re-vetoing every locked candidate. If this fails, the bug is back.
    const tracker = makeTracker({
      [ACC_SURVIVOR]: { snap: snap(180), lockedMax: true },
    });
    const accounts = [account(ACC_SURVIVOR, { floors: { max: 100 } })];
    const h = makeHarness({ accounts, tracker });
    const picked = h.priv.pickBucketSurvivor(accounts, tracker, {
      excludeId: null,
      bucket: "max",
      round: 2,
    });
    expect(picked?.id).toBe(ACC_SURVIVOR);
  });

  it("round 2 still refuses a locked candidate WITHOUT reserve (remaining < RESUME_LOCK_MIN_RESERVE)", () => {
    const tracker = makeTracker({
      [ACC_SURVIVOR]: { snap: snap(20), lockedMax: true },
    });
    const accounts = [account(ACC_SURVIVOR)]; // no floors
    const h = makeHarness({ accounts, tracker });
    const picked = h.priv.pickBucketSurvivor(accounts, tracker, {
      excludeId: null,
      bucket: "max",
      round: 2,
    });
    expect(picked).toBeUndefined();
  });

  it("never picks failover:false accounts, even the fittest one", () => {
    const tracker = makeTracker({
      [ACC_HOLDER]: { snap: snap(900) },
      [ACC_SURVIVOR]: { snap: snap(200) },
    });
    const accounts = [
      account(ACC_HOLDER, { failover: false }),
      account(ACC_SURVIVOR),
    ];
    const h = makeHarness({ accounts, tracker });
    const picked = h.priv.pickBucketSurvivor(accounts, tracker, {
      excludeId: null,
      bucket: "max",
      round: 0,
    });
    expect(picked?.id).toBe(ACC_SURVIVOR);
  });

  it("never picks excludeId (the walled holder walks its own funeral)", () => {
    const tracker = makeTracker({
      [ACC_HOLDER]: { snap: snap(900) },
      [ACC_SURVIVOR]: { snap: snap(200) },
    });
    const accounts = [account(ACC_HOLDER), account(ACC_SURVIVOR)];
    const h = makeHarness({ accounts, tracker });
    const picked = h.priv.pickBucketSurvivor(accounts, tracker, {
      excludeId: ACC_HOLDER,
      bucket: "max",
      round: 0,
    });
    expect(picked?.id).toBe(ACC_SURVIVOR);
  });

  it("sorts by remaining, best first", () => {
    const tracker = makeTracker({
      [ACC_HOLDER]: { snap: snap(400) },
      [ACC_SURVIVOR]: { snap: snap(800) },
      [ACC_LEADER]: { snap: snap(600) },
    });
    const accounts = [
      account(ACC_HOLDER),
      account(ACC_SURVIVOR),
      account(ACC_LEADER),
    ];
    const h = makeHarness({ accounts, tracker });
    const picked = h.priv.pickBucketSurvivor(accounts, tracker, {
      excludeId: null,
      bucket: "max",
      round: 0,
    });
    expect(picked?.id).toBe(ACC_SURVIVOR);
  });
});

describe("checkQuotaFloor: pre-flight gate and the bucket-mode wall lookahead", () => {
  it("bucket mode: bound account floor-depleted but an admissible survivor exists → null (routing migrates)", async () => {
    const tracker = makeTracker({
      [ACC_HOLDER]: { snap: snap(50) }, // floor 100 → depleted
      [ACC_SURVIVOR]: { snap: snap(400) },
    });
    const accounts = [
      account(ACC_HOLDER, { floors: { max: 100 } }),
      account(ACC_SURVIVOR),
    ];
    const h = makeHarness({
      accounts,
      tracker,
      serving: { max: ACC_HOLDER },
    });
    const result = await h.priv.checkQuotaFloor("lumo-max", null);
    expect(result).toBeNull();
    // The gate must not probe: the wall route owns the migration.
    expect(h.probe).not.toHaveBeenCalled();
  });

  it("bucket mode: bound account depleted and NO survivor → depleted:true with the holder's remaining", async () => {
    const tracker = makeTracker({
      [ACC_HOLDER]: { snap: snap(50) }, // floor 100 → depleted
      [ACC_SURVIVOR]: { snap: snap(900) }, // failover:false → no survivor
    });
    const accounts = [
      account(ACC_HOLDER, { floors: { max: 100 } }),
      account(ACC_SURVIVOR, { failover: false }),
    ];
    const h = makeHarness({
      accounts,
      tracker,
      serving: { max: ACC_HOLDER },
    });
    const result = await h.priv.checkQuotaFloor("lumo-max", null);
    expect(result).toEqual({ depleted: true, bucket: "max", remaining: 50 });
  });

  it("bucket mode: the ONLY survivor is locked-with-reserve → null via the round-2 lookahead (no silent re-veto)", async () => {
    // The heart of the bug family: the gate's lookahead escalates to
    // round 2 and must find the locked-with-reserve survivor — refusing
    // here would bypass the wall route entirely.
    const tracker = makeTracker({
      [ACC_HOLDER]: { snap: snap(50) }, // floor 100 → depleted
      [ACC_SURVIVOR]: { snap: snap(180), lockedMax: true },
    });
    const accounts = [
      account(ACC_HOLDER, { floors: { max: 100 } }),
      account(ACC_SURVIVOR, { floors: { max: 100 } }),
    ];
    const h = makeHarness({
      accounts,
      tracker,
      serving: { max: ACC_HOLDER },
    });
    const result = await h.priv.checkQuotaFloor("lumo-max", null);
    expect(result).toBeNull();
  });

  it("account mode: locked account → hard depleted refusal, no lookahead, regardless of remaining", async () => {
    const tracker = makeTracker({
      [ACC_HOLDER]: { snap: snap(500), lockedMax: true },
    });
    const accounts = [account(ACC_HOLDER, { floors: { max: 100 } })];
    const h = makeHarness({
      routing: "account",
      accounts,
      tracker,
      activeId: ACC_HOLDER,
    });
    const result = await h.priv.checkQuotaFloor("lumo-max", null);
    expect(result).toEqual({ depleted: true, bucket: "max", remaining: 500 });
    expect(h.probe).not.toHaveBeenCalled();
  });
});

describe("bucketRebalanceAfterTurn (via maybeRebalanceAfterTurn, queue idle)", () => {
  it("balanced without primary: leader-drain — a candidate leading the holder by the threshold moves the pointer", async () => {
    const tracker = makeTracker({
      [ACC_HOLDER]: { snap: snap(100) },
      [ACC_LEADER]: { snap: snap(800) },
    });
    const accounts = [account(ACC_HOLDER), account(ACC_LEADER)];
    const h = makeHarness({
      strategy: "balanced",
      accounts,
      tracker,
      serving: { max: ACC_HOLDER },
    });

    h.priv.maybeRebalanceAfterTurn();
    await settle();

    expect(h.activateServing).toHaveBeenCalledWith("max", ACC_LEADER);
    expect(failoverInc).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "bucket-balanced-max" }),
    );
  });

  it("balanced: a sub-threshold lead does not switch, not even for the primary (no flap guard exceptions)", async () => {
    // Holder 100, primary 135: a 35-lead is below EVERY fuzzed
    // threshold draw (40–60) AND above the widest home tiebreak window
    // (30), so the pointer must stay — the old primary exception
    // (topRem >= holderRem - threshold) admitted lead-0/5/6 hops and
    // caused the observed flapping. Gone.
    const tracker = makeTracker({
      [ACC_HOLDER]: { snap: snap(100) },
      [ACC_PRIMARY]: { snap: snap(135) },
    });
    const accounts = [
      account(ACC_HOLDER),
      account(ACC_PRIMARY, { primary: true }),
    ];
    const h = makeHarness({
      strategy: "balanced",
      accounts,
      tracker,
      serving: { max: ACC_HOLDER },
    });

    h.priv.maybeRebalanceAfterTurn();
    await settle();

    expect(h.activateServing).not.toHaveBeenCalled();
  });

  it("balanced with primary tiebreak: primary within one threshold window below the leader AND beating the holder → primary wins", async () => {
    // Ledger: holder 100, primary 500, leader 520. The leader is the
    // fittest survivor, but the default sits within one threshold
    // window (20 ≤ threshold ≤ 60) of the top AND clears the holder by
    // the threshold — the balanced drain routes home, not to 520.
    const tracker = makeTracker({
      [ACC_HOLDER]: { snap: snap(100) },
      [ACC_PRIMARY]: { snap: snap(500) },
      [ACC_LEADER]: { snap: snap(520) },
    });
    const accounts = [
      account(ACC_HOLDER),
      account(ACC_PRIMARY, { primary: true }),
      account(ACC_LEADER),
    ];
    const h = makeHarness({
      strategy: "balanced",
      accounts,
      tracker,
      serving: { max: ACC_HOLDER },
    });

    h.priv.maybeRebalanceAfterTurn();
    await settle();

    expect(h.activateServing).toHaveBeenCalledWith("max", ACC_PRIMARY);
    expect(h.activateServing).not.toHaveBeenCalledWith("max", ACC_LEADER);
  });

  it("balanced same-range: primary slightly BELOW the top secondary wins the pool (LU 1913, SE 1914, RA 1912 -> RA)", async () => {
    // The user's canonical scenario: three accounts in the same range
    // — the window (balanceThreshold/2, 20–30) swallows the 1-2
    // message differences, and the default takes the pool instead of
    // the pool drifting to whichever secondary is momentarily max.
    const tracker = makeTracker({
      [ACC_HOLDER]: { snap: snap(100) },
      [ACC_LEADER]: { snap: snap(1914) },
      [ACC_SURVIVOR]: { snap: snap(1913) },
      [ACC_PRIMARY]: { snap: snap(1912) },
    });
    const accounts = [
      account(ACC_HOLDER),
      account(ACC_LEADER),
      account(ACC_SURVIVOR),
      account(ACC_PRIMARY, { primary: true }),
    ];
    const h = makeHarness({
      strategy: "balanced",
      accounts,
      tracker,
      serving: { max: ACC_HOLDER },
    });

    h.priv.maybeRebalanceAfterTurn();
    await settle();

    expect(h.activateServing).toHaveBeenCalledWith("max", ACC_PRIMARY);
    expect(h.activateServing).not.toHaveBeenCalledWith("max", ACC_LEADER);
  });

  it("anti ping-pong: a freshly moved bucket pointer must serve MIN_BALANCE_HOLD_TURNS before the next balanced drain", async () => {
    // Unprimed harness: the holder starts at served=1 (first observed
    // turn). Even a huge lead (800 vs 100) must NOT move the pointer —
    // the hold outranks the threshold lead.
    const tracker = makeTracker({
      [ACC_HOLDER]: { snap: snap(100) },
      [ACC_LEADER]: { snap: snap(800) },
    });
    const accounts = [account(ACC_HOLDER), account(ACC_LEADER)];
    const h = makeHarness({
      strategy: "balanced",
      accounts,
      tracker,
      serving: { max: ACC_HOLDER },
      primeHold: false,
    });

    // Turn 1 already counted by the constructor-less boot: simulate the
    // served turns the holder needs (9 more to reach MIN_BALANCE_HOLD_TURNS=10).
    for (let i = 0; i < 9; i++) {
      h.priv.maybeRebalanceAfterTurn("lumo-max");
      await settle();
    }
    // Still holding: every drain attempt inside the hold window is a no-op.
    expect(h.activateServing).not.toHaveBeenCalled();

    // Turn 10 crosses the threshold: the drain fires.
    h.priv.maybeRebalanceAfterTurn("lumo-max");
    await settle();
    expect(h.activateServing).toHaveBeenCalledWith("max", ACC_LEADER);
  });

  it("anti ping-pong: wall migrations are exempt — the counter resets, not blocks", async () => {
    // After a pointer move the counter restarts for the NEW holder;
    // here we verify the flip side: a NEW holder (post-wall, emulated
    // by pointing serving straight at the survivor) is back at 1 and
    // cannot be drained again immediately, but sequential-style
    // UNLOCK failback ignores the counter entirely.
    const tracker = makeTracker({
      [ACC_HOLDER]: { snap: snap(100) },
      [ACC_LEADER]: { snap: snap(800) },
    });
    const accounts = [account(ACC_HOLDER), account(ACC_LEADER)];
    const h = makeHarness({
      strategy: "balanced",
      accounts,
      tracker,
      serving: { max: ACC_LEADER }, // pointer already migrated (wall)
      primeHold: false,
    });

    h.priv.maybeRebalanceAfterTurn("lumo-max");
    await settle();

    // Fresh holder observed with served=1: no drain back to the drained
    // old holder even though it is now "leading" by nothing — and none
    // anywhere: the LEADER keeps the pool.
    expect(h.activateServing).not.toHaveBeenCalled();
  });

  it("balanced same-range: primary outside the window loses to the strict leader", async () => {
    // Leader 900, primary 850: the gap (50) exceeds EVERY fuzzed
    // window draw (20–30) — the strict leader keeps the pool.
    const tracker = makeTracker({
      [ACC_HOLDER]: { snap: snap(100) },
      [ACC_LEADER]: { snap: snap(900) },
      [ACC_PRIMARY]: { snap: snap(850) },
    });
    const accounts = [
      account(ACC_HOLDER),
      account(ACC_LEADER),
      account(ACC_PRIMARY, { primary: true }),
    ];
    const h = makeHarness({
      strategy: "balanced",
      accounts,
      tracker,
      serving: { max: ACC_HOLDER },
    });

    h.priv.maybeRebalanceAfterTurn();
    await settle();

    expect(h.activateServing).toHaveBeenCalledWith("max", ACC_LEADER);
  });

  it("sequential: unlocked primary fails back without any threshold difference to the holder (unlock-triggered)", async () => {
    // The primary leads by only 10 messages — far below any fuzzed
    // threshold (40-60) — yet the failback commits: the lock's absence
    // IS the recovery signal, no holder-difference gate.
    const tracker = makeTracker({
      [ACC_HOLDER]: { snap: snap(100) },
      [ACC_PRIMARY]: { snap: snap(110) },
    });
    const accounts = [
      account(ACC_HOLDER),
      account(ACC_PRIMARY, { primary: true }),
    ];
    const h = makeHarness({
      strategy: "sequential",
      accounts,
      tracker,
      serving: { max: ACC_HOLDER },
      probeResult: { max: 110, lite: null },
    });

    h.priv.maybeRebalanceAfterTurn();
    await settle();

    expect(h.probe).toHaveBeenCalledWith(ACC_PRIMARY);
    expect(h.activateServing).toHaveBeenCalledWith("max", ACC_PRIMARY);
    expect(failoverInc).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "bucket-failback-max" }),
    );
  });

  it("sequential: locked primary → no failback while the lock stands", async () => {
    const tracker = makeTracker({
      [ACC_HOLDER]: { snap: snap(100) },
      [ACC_PRIMARY]: { snap: snap(1000), lockedMax: true },
    });
    const accounts = [
      account(ACC_HOLDER),
      account(ACC_PRIMARY, { primary: true }),
    ];
    const h = makeHarness({
      strategy: "sequential",
      accounts,
      tracker,
      serving: { max: ACC_HOLDER },
      probeResult: { max: 1000, lite: null },
    });

    h.priv.maybeRebalanceAfterTurn();
    await settle();

    expect(h.probe).not.toHaveBeenCalled();
    expect(h.activateServing).not.toHaveBeenCalled();
    expect(failoverInc).not.toHaveBeenCalled();
  });

  it("balanced drain re-points bound conversations with the pointer (no resolver snap-back)", async () => {
    // The regression this pins: the drain moved the pointer to the
    // leader, but a conversation bound to the OLD holder kept resolving
    // there — and the manifest catch-up sync reverted the pointer one
    // request later (the 13-switches-then-snap-back log). The drain must
    // migrate the bindings WITH the pointer.
    bindConversation("conv-drain", { max: ACC_HOLDER, lite: ACC_HOLDER });
    const tracker = makeTracker({
      [ACC_HOLDER]: { snap: snap(100) },
      [ACC_LEADER]: { snap: snap(800) },
    });
    const accounts = [account(ACC_HOLDER), account(ACC_LEADER)];
    const h = makeHarness({
      strategy: "balanced",
      accounts,
      tracker,
      serving: { max: ACC_HOLDER },
    });

    h.priv.maybeRebalanceAfterTurn();
    await settle();

    expect(h.activateServing).toHaveBeenCalledWith("max", ACC_LEADER);
    expect(lookupBinding("conv-drain")?.max).toBe(ACC_LEADER);
    // The untouched pool keeps its binding — migrations are per bucket.
    expect(lookupBinding("conv-drain")?.lite).toBe(ACC_HOLDER);
  });

  it("sequential failback re-points bound conversations home with the pointer", async () => {
    bindConversation("conv-failback", { max: ACC_HOLDER, lite: ACC_HOLDER });
    const tracker = makeTracker({
      [ACC_HOLDER]: { snap: snap(100) },
      [ACC_PRIMARY]: { snap: snap(110) },
    });
    const accounts = [
      account(ACC_HOLDER),
      account(ACC_PRIMARY, { primary: true }),
    ];
    const h = makeHarness({
      strategy: "sequential",
      accounts,
      tracker,
      serving: { max: ACC_HOLDER },
      probeResult: { max: 110, lite: null },
    });

    h.priv.maybeRebalanceAfterTurn();
    await settle();

    expect(h.activateServing).toHaveBeenCalledWith("max", ACC_PRIMARY);
    expect(lookupBinding("conv-failback")?.max).toBe(ACC_PRIMARY);
  });
});
