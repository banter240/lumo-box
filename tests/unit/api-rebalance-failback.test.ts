/**
 * maybeRebalanceAfterTurn(): proactive failback to the primary/default.
 *
 * Strategy "sequential" must return home as soon as the primary has quota
 * again, not only at the next quota wall (decideFailover prefers the
 * primary there). The auth UI tooltip promises "every failover away routes
 * back here as soon as it has quota again" — these tests pin that contract
 * for sequential while guarding the balanced-default path the failback
 * branch is shared with.
 *
 * The APIServer is exercised directly: config and the skill runtime are
 * mocked (same module-override pattern as shared.test.ts), the
 * Application/store/tracker are fakes shaped like the real interfaces.
 * backoffSleep is a no-op under VITEST (src/lumo-client/pacer.ts), so
 * commitSwitch's human-pacing jitter costs nothing here.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { AccountMeta } from "../../src/auth/accounts/manifest.js";
import {
  createApiServerHarness,
  failoverInc,
  makeFakeTracker,
  setMaConfig,
  snap,
} from "../helpers/api-server-harness.js";

const PRIMARY = "acc-primary";
const OVERFLOW = "acc-overflow";

interface Harness {
  trigger: () => void;
  activate: ReturnType<typeof vi.fn>;
  applyVaultAuth: ReturnType<typeof vi.fn>;
  probe: ReturnType<typeof vi.fn>;
}

function makeHarness(opts: {
  strategy: "sequential" | "balanced";
  accounts: Partial<AccountMeta>[];
  activeId: string;
  snapshots: Record<string, ReturnType<typeof snap>>;
  locked?: string[];
  probeResult?: Record<string, number | null> | null;
}): Harness {
  const locks: Record<string, Array<"max" | "lite">> = {};
  for (const id of opts.locked ?? []) locks[id] = ["max", "lite"];
  const tracker = makeFakeTracker(opts.snapshots, locks);
  const h = createApiServerHarness({
    accounts: opts.accounts,
    activeId: opts.activeId,
    routing: "account",
    strategy: opts.strategy,
    tracker,
    probeResult: opts.probeResult,
  });
  return {
    trigger: () => h.priv.maybeRebalanceAfterTurn(),
    activate: h.activate,
    applyVaultAuth: h.applyVaultAuth,
    probe: h.probe,
  };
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

describe("balanced strategy in account routing: ignored, sequential applies", () => {
  it("routes home with the sequential live-probe path, not the removed balanced drain", async () => {
    // Account routing is one shared pointer = sequential everywhere, whatever
    // the (legacy) strategy value says.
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

    expect(h.probe).toHaveBeenCalledWith(PRIMARY);
    expect(h.activate).toHaveBeenCalledWith(PRIMARY);
    expect(failoverInc).toHaveBeenCalledWith({
      from: OVERFLOW,
      to: PRIMARY,
      reason: "sequential-default",
    });
  });

  it("account routing never chases another secondary's lead", async () => {
    const OTHER = "acc-other";
    const h = makeHarness({
      strategy: "balanced",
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
    setMaConfig({ enabled: false });

    h.trigger();
    await settle();

    expect(h.probe).not.toHaveBeenCalled();
    expect(h.activate).not.toHaveBeenCalled();
    expect(failoverInc).not.toHaveBeenCalled();
  });
});
