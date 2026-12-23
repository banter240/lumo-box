/**
 * P1-1 regression: the bucket-routing wall route's isWalled helper used
 * the LOOSE servable reading, so a holder inside the floor margin window
 * (remaining in (floor, floor + margin]) counted as "not walled" and the
 * wall-route migration never fired, even though the bucket is NOT
 * admissible (the margin above the floor is RESERVE for other clients,
 * not serving headroom). Fixed: the helper reads THE admission policy
 * (isBucketAdmissible).
 *
 * Scenario pinned here (bucket mode): a pinned conversation sits on a
 * holder whose max bucket carries remaining=170 with floor=160 (inside
 * the margin window — servable by the loose reading but NOT admissible)
 * while a survivor B holds max=500. The wall route MUST migrate the
 * binding + pointer to B; pre-fix it did nothing and the request starved
 * against the reserve window.
 */

import { beforeEach, describe, it, expect, vi } from "vitest";
import type { Application } from "../../src/app/index.js";
import type { AccountMeta } from "../../src/auth/accounts/manifest.js";
import type { QuotaTracker } from "../../src/auth/accounts/quota-tracker.js";
import type { LumoClient } from "../../src/lumo-client/index.js";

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
  routing: "bucket",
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
  maConfig = {
    ...maConfig,
    enabled: true,
    routing: "bucket",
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
  const serving = { ...opts.serving };
  const state = { serving };
  const activateServing = vi.fn(async (_bucket: string, id: string) => {
    serving[_bucket as "max" | "lite"] = id;
  });

  const tracker = {
    snapshot: (id: string) => opts.snapshots[id],
    isAnyBucketLocked: (id: string) => (locks[id]?.length ?? 0) > 0,
    isBucketLocked: (id: string, bucket: "max" | "lite") =>
      Boolean(locks[id]?.includes(bucket)),
    clearMessageResumeLocks: vi.fn(),
  } as unknown as QuotaTracker;

  const fakeClient = { __fake: true } as unknown as LumoClient;

  const fakeApp = {
    getActiveAccountId: () => null,
    getAccountStore: () => ({
      list: async () => accounts,
      activateServing,
      getActiveAccountId: async () => null,
      manifestPath: () => "/nonexistent/manifest.json",
      readVaultFor: async () => ({ accessToken: "t", refreshToken: "r" }),
    }),
    getQuotaTracker: () => tracker,
    getServingState: async () => state,
    getLumoClient: () => fakeClient,
    sessionApiForStoredTokens: vi.fn(async () => async () => ({})),
    observePublicQuota: vi.fn(),
    markDepletedWithLocksPublic: vi.fn(),
    probeAccountQuota: vi.fn(async () => null),
    persistFreshVault: vi.fn(),
    getConversationStore: () => ({}),
    isAuthenticated: () => true,
    isSyncInitialized: () => false,
    getAuthManager: () => undefined,
    getSessionNotice: () => null,
    setOnSessionInvalid: () => {},
    getQuotaReprobeScanner: () => undefined,
  };

  const server = new APIServer(fakeApp as unknown as Application);
  const priv = server as unknown as {
    resolveRequestAccount: (
      tier: string,
      conversationId: string | null | undefined,
    ) => Promise<{ accountId: string } | null>;
  };
  return {
    resolve: (tier, conversationId) =>
      priv.resolveRequestAccount(tier, conversationId),
    activateServing,
    migrateSpy: vi.fn(),
  };
}

const FLOORS = { max: 160, lite: 100 };

// failoverInc is a FILE-scoped mock: clear it between tests so the
// second scenario's "no migration" assertion sees only its own calls.
beforeEach(() => {
  failoverInc.mockClear();
});

describe("resolveRequestAccount — wall route fires in the margin window (P1-1)", () => {
  it("migrates a pinned conversation from a margin-window holder (170/160) to the fittest survivor (500)", async () => {
    // Holder "pinned": max 170 vs floor 160 — inside (160, 190], servable
    // by the loose reading but NOT admissible. lite 200 vs floor 100 is
    // fine on BOTH accounts (uncontested control). Survivor "b": max 500,
    // plain admissible. Pre-fix: isWalled used the servable reading, the
    // holder counted as healthy, no migration, request starved.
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
