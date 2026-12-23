/**
 * maybeRebalanceAfterTurn(): proactive failback to the primary/default.
 *
 * Strategy "sequential" historically only returned home at the next quota
 * wall (decideFailover prefers the primary there), so an overflow account
 * stayed active long after the primary had recovered. The auth UI
 * tooltip promises "every failover away routes back here as soon as it
 * has quota again" — these tests pin that contract for sequential while
 * guarding the balanced-default path the failback branch was extracted
 * from (shared code path, DRY).
 *
 * The APIServer is exercised directly: config and the skill runtime are
 * mocked (same module-override pattern as shared.test.ts), the
 * Application/store/tracker are fakes shaped like the real interfaces.
 * backoffSleep is a no-op under VITEST (src/lumo-client/pacer.ts), so
 * commitSwitch's human-pacing jitter costs nothing here.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Application } from "../../src/app/index.js";
import type { AccountMeta } from "../../src/auth/accounts/manifest.js";
import type { QuotaTracker } from "../../src/auth/accounts/quota-tracker.js";

// Per-test mutable multi-account config; the mock is hoisted but the
// arrow bodies only read these bindings at call time (after init).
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

// Fake metrics: the real Counter declares labels [from,to] only, so
// asserting through a vi.fn keeps these tests decoupled from metrics.ts.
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

const PRIMARY = "acc-primary";
const OVERFLOW = "acc-overflow";

type BucketLike = {
  remaining: number | null;
  refreshing?: boolean;
};
type SnapLike = {
  checkedAt: number;
  checkError: string | null;
  buckets: {
    lite: BucketLike;
    max: BucketLike;
    images: BucketLike;
  };
};

function snap(
  max: number,
  lite: number | null,
  flags: {
    maxRefreshing?: boolean;
    liteRefreshing?: boolean;
  } = {},
): SnapLike {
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

interface Harness {
  trigger: () => void;
  activate: ReturnType<typeof vi.fn>;
  applyVaultAuth: ReturnType<typeof vi.fn>;
  probe: ReturnType<typeof vi.fn>;
}

/**
 * Fresh APIServer per scenario: a brand-new instance owns its own
 * RequestQueue and rebalanceRunning flag, so scenarios never leak into
 * each other.
 */
function makeHarness(opts: {
  strategy: "sequential" | "balanced";
  accounts: Partial<AccountMeta>[];
  activeId: string;
  snapshots: Record<string, SnapLike>;
  locked?: string[];
  probeResult?: Record<string, number | null> | null;
}): Harness {
  maConfig = {
    ...maConfig,
    enabled: true,
    strategy: opts.strategy,
    balanceThreshold: 50,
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
  const locked = new Set(opts.locked ?? []);
  const activate = vi.fn(async () => {});
  const applyVaultAuth = vi.fn(async () => {});
  const probe = vi.fn(
    async () =>
      (opts.probeResult === undefined ? null : opts.probeResult) as Record<
        string,
        number | null
      > | null,
  );

  const fakeApp = {
    getActiveAccountId: () => opts.activeId,
    getAccountStore: () => ({
      list: async () => accounts,
      activate,
      getActiveAccountId: async () => opts.activeId,
      manifestPath: () => "/nonexistent/manifest.json",
    }),
    getQuotaTracker: () =>
      ({
        snapshot: (id: string) => opts.snapshots[id],
        isAnyBucketLocked: (id: string) => locked.has(id),
      }) as unknown as QuotaTracker,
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
  const priv = server as unknown as { maybeRebalanceAfterTurn: () => void };
  const trigger = () => priv.maybeRebalanceAfterTurn();
  return { trigger, activate, applyVaultAuth, probe };
}

/** Let the fire-and-forget async chain run to completion. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setImmediate(r));
  }
}

beforeEach(() => {
  failoverInc.mockClear();
});

describe("sequential strategy: proactive failback to the primary", () => {
  it("switches home when the primary is recovered above the threshold", async () => {
    // Ledger: primary comfortably ahead (lead 900 vs. fuzzed threshold
    // 40-60); live probe confirms it.
    const h = makeHarness({
      strategy: "sequential",
      activeId: OVERFLOW,
      accounts: [{ id: PRIMARY, primary: true }, { id: OVERFLOW }],
      snapshots: {
        [OVERFLOW]: snap(100, null),
        [PRIMARY]: snap(1000, null),
      },
      probeResult: { max: 900, lite: null },
    });

    h.trigger();
    await settle();

    expect(h.probe).toHaveBeenCalledWith(PRIMARY);
    expect(h.activate).toHaveBeenCalledWith(PRIMARY);
    expect(h.applyVaultAuth).toHaveBeenCalledWith(PRIMARY);
    expect(failoverInc).toHaveBeenCalledWith({
      from: OVERFLOW,
      to: PRIMARY,
      reason: "sequential-default",
    });
  });

  it("does nothing when the primary is below the threshold (flap guard)", async () => {
    // Lead of 10 messages never clears the fuzzed threshold (>=40).
    const h = makeHarness({
      strategy: "sequential",
      activeId: OVERFLOW,
      accounts: [{ id: PRIMARY, primary: true }, { id: OVERFLOW }],
      snapshots: {
        [OVERFLOW]: snap(100, null),
        [PRIMARY]: snap(110, null),
      },
      probeResult: { max: 110, lite: null },
    });

    h.trigger();
    await settle();

    expect(h.probe).not.toHaveBeenCalled();
    expect(h.activate).not.toHaveBeenCalled();
    expect(failoverInc).not.toHaveBeenCalled();
  });

  it("does nothing when the primary is resume-locked", async () => {
    const h = makeHarness({
      strategy: "sequential",
      activeId: OVERFLOW,
      accounts: [{ id: PRIMARY, primary: true }, { id: OVERFLOW }],
      snapshots: {
        [OVERFLOW]: snap(100, null),
        [PRIMARY]: snap(1000, null),
      },
      locked: [PRIMARY],
      probeResult: { max: 900, lite: null },
    });

    h.trigger();
    await settle();

    expect(h.probe).not.toHaveBeenCalled();
    expect(h.activate).not.toHaveBeenCalled();
    expect(failoverInc).not.toHaveBeenCalled();
  });

  it("does nothing when the primary is visibly rebuilding near its floor (refreshing)", async () => {
    const h = makeHarness({
      strategy: "sequential",
      activeId: OVERFLOW,
      accounts: [
        { id: PRIMARY, primary: true, floors: { max: 1000 } },
        { id: OVERFLOW },
      ],
      snapshots: {
        [OVERFLOW]: snap(100, null),
        [PRIMARY]: snap(1010, null, { maxRefreshing: true }),
      },
      probeResult: { max: 900, lite: null },
    });

    h.trigger();
    await settle();

    expect(h.probe).not.toHaveBeenCalled();
    expect(h.activate).not.toHaveBeenCalled();
    expect(failoverInc).not.toHaveBeenCalled();
  });

  it("still fails back to a far-above-floor refreshing primary (full, not trickling)", async () => {
    const h = makeHarness({
      strategy: "sequential",
      activeId: OVERFLOW,
      accounts: [
        { id: PRIMARY, primary: true, floors: { max: 50 } },
        { id: OVERFLOW },
      ],
      snapshots: {
        [OVERFLOW]: snap(100, null),
        [PRIMARY]: snap(990, null, { maxRefreshing: true }),
      },
      probeResult: { max: 900, lite: null },
    });

    h.trigger();
    await settle();

    expect(h.activate).toHaveBeenCalledWith(PRIMARY);
    expect(failoverInc).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "sequential-default" }),
    );
  });

  it("keeps the overflow account when the live probe refutes the stale ledger", async () => {
    // Ledger claims the primary recovered; the probe says otherwise —
    // a stale ledger must not bounce the session onto a drained primary.
    const h = makeHarness({
      strategy: "sequential",
      activeId: OVERFLOW,
      accounts: [{ id: PRIMARY, primary: true }, { id: OVERFLOW }],
      snapshots: {
        [OVERFLOW]: snap(100, null),
        [PRIMARY]: snap(1000, null),
      },
      probeResult: { max: 20, lite: null },
    });

    h.trigger();
    await settle();

    expect(h.probe).toHaveBeenCalledWith(PRIMARY);
    expect(h.activate).not.toHaveBeenCalled();
    expect(failoverInc).not.toHaveBeenCalled();
  });

  it("keeps the overflow account when the probe fails outright", async () => {
    const h = makeHarness({
      strategy: "sequential",
      activeId: OVERFLOW,
      accounts: [{ id: PRIMARY, primary: true }, { id: OVERFLOW }],
      snapshots: {
        [OVERFLOW]: snap(100, null),
        [PRIMARY]: snap(1000, null),
      },
      probeResult: null,
    });

    h.trigger();
    await settle();

    expect(h.probe).toHaveBeenCalledWith(PRIMARY);
    expect(h.activate).not.toHaveBeenCalled();
    expect(failoverInc).not.toHaveBeenCalled();
  });

  it("does nothing when already on the primary", async () => {
    const h = makeHarness({
      strategy: "sequential",
      activeId: PRIMARY,
      accounts: [{ id: PRIMARY, primary: true }, { id: OVERFLOW }],
      snapshots: {
        [PRIMARY]: snap(1000, null),
        [OVERFLOW]: snap(100, null),
      },
      probeResult: { max: 1000, lite: null },
    });

    h.trigger();
    await settle();

    expect(h.probe).not.toHaveBeenCalled();
    expect(h.activate).not.toHaveBeenCalled();
    expect(failoverInc).not.toHaveBeenCalled();
  });

  it("never chases another secondary's lead under sequential", async () => {
    // Two secondaries; no primary flag. Even a huge lead must not tempt
    // the sequential strategy into an opportunistic drain switch.
    const OTHER = "acc-other";
    const h = makeHarness({
      strategy: "sequential",
      activeId: OVERFLOW,
      accounts: [{ id: OVERFLOW }, { id: OTHER }],
      snapshots: {
        [OVERFLOW]: snap(100, null),
        [OTHER]: snap(5000, null),
      },
      probeResult: { max: 5000, lite: null },
    });

    h.trigger();
    await settle();

    expect(h.probe).not.toHaveBeenCalled();
    expect(h.activate).not.toHaveBeenCalled();
    expect(failoverInc).not.toHaveBeenCalled();
  });
});

describe("balanced strategy: failback extraction regression guard", () => {
  it("still switches home to a recovered default without a live probe", async () => {
    // Historical balanced-default behavior: the active account was just
    // billed (freshly-fed ledger), so no probe fires before committing.
    const h = makeHarness({
      strategy: "balanced",
      activeId: OVERFLOW,
      accounts: [{ id: PRIMARY, primary: true }, { id: OVERFLOW }],
      snapshots: {
        [OVERFLOW]: snap(100, null),
        [PRIMARY]: snap(1000, null),
      },
      probeResult: { max: 900, lite: null },
    });

    h.trigger();
    await settle();

    expect(h.probe).not.toHaveBeenCalled();
    expect(h.activate).toHaveBeenCalledWith(PRIMARY);
    expect(failoverInc).toHaveBeenCalledWith({
      from: OVERFLOW,
      to: PRIMARY,
      reason: "balanced-default",
    });
  });

  it("does not enter the sequential path when multi-account is disabled", async () => {
    const h = makeHarness({
      strategy: "sequential",
      activeId: OVERFLOW,
      accounts: [{ id: PRIMARY, primary: true }, { id: OVERFLOW }],
      snapshots: {
        [OVERFLOW]: snap(100, null),
        [PRIMARY]: snap(1000, null),
      },
      probeResult: { max: 900, lite: null },
    });
    // Config is read at trigger time (makeHarness re-enabled it above).
    maConfig = { ...maConfig, enabled: false };

    h.trigger();
    await settle();

    expect(h.probe).not.toHaveBeenCalled();
    expect(h.activate).not.toHaveBeenCalled();
    expect(failoverInc).not.toHaveBeenCalled();
  });
});
