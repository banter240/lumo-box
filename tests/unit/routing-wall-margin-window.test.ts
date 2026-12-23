/**
 * Regression: the bucket-routing wall route's isWalled helper must read
 * the admission policy (isBucketAdmissible), not the loose servable
 * reading. A holder inside the floor margin window (remaining in (floor,
 * floor + margin]) is NOT admissible (the margin above the floor is
 * RESERVE for other clients, not serving headroom), so the wall-route
 * migration must fire.
 *
 * Scenario pinned here (bucket mode): a pinned conversation sits on a
 * holder whose max bucket carries remaining=170 with floor=160 (inside
 * the margin window — servable by the loose reading but NOT admissible)
 * while a survivor B holds max=500. The wall route MUST migrate the
 * binding + pointer to B; otherwise the request starves against the
 * reserve window.
 */

import { beforeEach, describe, it, expect, vi } from "vitest";
import type { AccountMeta } from "../../src/auth/accounts/manifest.js";
import {
  createApiServerHarness,
  failoverInc,
  makeFakeTracker,
  type SnapLike,
} from "../helpers/api-server-harness.js";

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
  resolve: (tier: string, conversationId: string | null) => Promise<unknown>;
  activateServing: ReturnType<typeof vi.fn>;
  migrateSpy: ReturnType<typeof vi.fn>;
}

function makeHarness(opts: {
  accounts: Partial<AccountMeta>[];
  snapshots: Record<string, SnapLike>;
  locks: Record<string, Array<"max" | "lite">>;
  serving: Record<"max" | "lite", string | null>;
  conversationId?: string;
}): Harness {
  const tracker = makeFakeTracker(opts.snapshots, opts.locks);
  const h = createApiServerHarness({
    accounts: opts.accounts,
    activeId: null,
    routing: "bucket",
    tracker,
    serving: opts.serving,
    liveServing: true,
    fakeClient: true,
    deepSeams: true,
  });
  return {
    resolve: (tier, conversationId) =>
      h.priv.resolveRequestAccount(tier, conversationId),
    activateServing: h.activateServing,
    migrateSpy: vi.fn(),
  };
}

const FLOORS = { max: 160, lite: 100 };

// failoverInc is a FILE-scoped mock: clear it between tests so the
// second scenario's "no migration" assertion sees only its own calls.
beforeEach(() => {
  failoverInc.mockClear();
});

describe("resolveRequestAccount — wall route fires in the margin window", () => {
  it("migrates a pinned conversation from a margin-window holder (170/160) to the fittest survivor (500)", async () => {
    // Holder "pinned": max 170 vs floor 160 — inside (160, 190], servable
    // by the loose reading but NOT admissible. lite 200 vs floor 100 is
    // fine on BOTH accounts (uncontested control). Survivor "b": max 500,
    // plain admissible. isWalled must read the admission policy here or
    // the holder counts as healthy, no migration fires, and the request
    // starves.
    const h = makeHarness({
      accounts: [
        { id: "pinned", floors: FLOORS },
        { id: "b", floors: FLOORS },
      ],
      snapshots: { pinned: snap(170, 200), b: snap(500, 200) },
      locks: {},
      serving: { max: "pinned", lite: "pinned" },
      conversationId: "conv-1",
    });

    const result = await h.resolve("lumo-max", "conv-1");

    expect(result).not.toBeNull();
    expect((result as { accountId: string }).accountId).toBe("b");
    // The migration commits the pointer to the survivor.
    expect(h.activateServing).toHaveBeenCalledWith("max", "b");
    expect(failoverInc).toHaveBeenCalledWith({
      from: "pinned",
      to: "b",
      reason: "bucket-wall-max",
    });
  });

  it("does NOT migrate when the holder is genuinely admissible (500 vs floor 160)", async () => {
    const h = makeHarness({
      accounts: [
        { id: "pinned", floors: FLOORS },
        { id: "b", floors: FLOORS },
      ],
      snapshots: { pinned: snap(500, 200), b: snap(400, 200) },
      locks: {},
      serving: { max: "pinned", lite: "pinned" },
      conversationId: "conv-2",
    });

    const result = await h.resolve("lumo-max", "conv-2");

    expect(result).not.toBeNull();
    expect((result as { accountId: string }).accountId).toBe("pinned");
    expect(h.activateServing).not.toHaveBeenCalled();
    expect(failoverInc).not.toHaveBeenCalled();
  });
});
