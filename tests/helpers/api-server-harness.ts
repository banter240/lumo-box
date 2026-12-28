/**
 * Shared APIServer harness for the routing-wiring test family
 * (routing-wiring, routing-wall-margin-window, api-rebalance-failback,
 * failover-nearfloor-trickle, failover-locked-resume).
 *
 * Single copy of the mutable multi-account config + hoisted module
 * mocks (config/metrics/skills-runtime), the snap() builder, a
 * QuotaTracker fake and the fakeApp that instantiates APIServer.
 *
 * The config binding lives in `vi.hoisted` state: the vi.mock factories
 * are hoisted above imports, so they can only close over hoisted
 * bindings and read `state.maConfig` at call time (after test setup
 * mutates it via setMaConfig).
 */

import { vi } from "vitest";
import type { Application } from "../../src/app/index.js";
import type { AccountMeta } from "../../src/auth/accounts/manifest.js";
import type { QuotaBucketName } from "../../src/auth/accounts/plans.js";
import type { QuotaTracker } from "../../src/auth/accounts/quota-tracker.js";
import type { LumoClient } from "../../src/lumo-client/index.js";
import { testAccount } from "./account-meta.js";

const state = vi.hoisted(() => {
  const defaults: Record<string, unknown> = {
    enabled: true,
    maxAccounts: 3,
    failoverOnQuota: true,
    strategies: { lite: "sequential", max: "sequential" },
    routing: "account",
    balanceThreshold: 50,
    balanceBreakThreshold: 100,
    refreshInactive: true,
    resumeLitePercent: 40,
    resumeMaxPercent: 40,
    resumeImagesPercent: 10,
    reprobe: {
      intervalMs: 60_000,
      idleMinutesMin: 5,
      idleMinutesMax: 15,
      idlePollMinutes: 10,
    },
  };
  return {
    defaults,
    maConfig: { ...defaults } as Record<string, unknown>,
    failoverInc: vi.fn(),
  };
});

/** Merge fields into the per-test multi-account config. */
export function setMaConfig(patch: Record<string, unknown>): void {
  state.maConfig = { ...state.maConfig, ...patch };
}

/** Restore the default multi-account config. */
export function resetMaConfig(): void {
  state.maConfig = { ...state.defaults };
}

/** Fake metrics counter; clear with `failoverInc.mockClear()` in beforeEach. */
export const failoverInc = state.failoverInc;

vi.mock("../../src/app/config.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../src/app/config.js")>();
  return {
    ...orig,
    getMultiAccountConfig: () => ({ ...state.maConfig }),
  };
});

// Fake metrics: asserting through a vi.fn keeps these tests decoupled
// from metrics.ts.
vi.mock("../../src/app/metrics.js", async (importOriginal) => {
  const orig =
    await importOriginal<typeof import("../../src/app/metrics.js")>();
  return {
    ...orig,
    getMetrics: () => ({ accountFailoversTotal: { inc: state.failoverInc } }),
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

export type BucketLike = { remaining: number | null; refreshing?: boolean };
export type SnapLike = {
  checkedAt: number;
  checkError: string | null;
  buckets: { lite: BucketLike; max: BucketLike; images: BucketLike };
};

export function snap(
  max: number | null,
  lite: number | null = null,
  flags: { maxRefreshing?: boolean; liteRefreshing?: boolean } = {},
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

/** Minimal QuotaTracker fake for the routing wiring tests. `locks` is
 * mutable: clearMessageResumeLocks() empties the account's array. */
export function makeFakeTracker(
  snapshots: Record<string, SnapLike | undefined>,
  locks: Record<string, Array<"max" | "lite">> = {},
): QuotaTracker {
  return {
    snapshot: (id: string) => snapshots[id],
    isBucketLocked: (id: string, bucket: QuotaBucketName): boolean =>
      bucket === "max" || bucket === "lite"
        ? Boolean(locks[id]?.includes(bucket))
        : false,
    isAnyBucketLocked: (id: string): boolean => (locks[id]?.length ?? 0) > 0,
    clearMessageResumeLocks: (id: string): void => {
      const l = locks[id];
      if (l) l.length = 0;
    },
  } as unknown as QuotaTracker;
}

export interface ApiServerPrivates {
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
  attemptQuotaFailover: () => Promise<string | null>;
  resolveRequestAccount: (
    tier: string,
    conversationId: string | null | undefined,
  ) => Promise<{ accountId: string } | null>;
}

export interface ApiServerHarnessOptions {
  accounts?: Partial<AccountMeta>[];
  activeId?: string | null;
  routing?: "bucket" | "account";
  strategy?: "sequential" | "balanced";
  strategies?: {
    lite?: "sequential" | "balanced";
    max?: "sequential" | "balanced";
  };
  balanceThreshold?: number;
  balanceBreakThreshold?: number;
  tracker?: QuotaTracker;
  snapshots?: Record<string, SnapLike>;
  locks?: Record<string, Array<"max" | "lite">>;
  serving?: { lite?: string | null; max?: string | null; images?: string | null };
  /** activateServing() updates the serving state getServingState() reports. */
  liveServing?: boolean;
  /** Constant per-account probe result; undefined probe result → null. */
  probeResult?: Record<string, number | null> | null;
  /** Per-account probe results (keyed by account id); missing id → null. */
  probeResults?: Record<string, Record<string, number | null> | null>;
  /** Pre-satisfy the balance hold counter so drain decisions are exercised. */
  primeHold?: boolean;
  /** Return a fake LumoClient from getLumoClient(). */
  fakeClient?: boolean;
  /** Extra app seams some deep routing paths call. */
  deepSeams?: boolean;
  /** Make one request-queue task that never resolves (queue.idle() false). */
  occupyQueue?: boolean;
}

export interface ApiServerHarness {
  server: unknown;
  priv: ApiServerPrivates;
  app: Record<string, unknown>;
  accounts: AccountMeta[];
  activateServing: ReturnType<typeof vi.fn>;
  probe: ReturnType<typeof vi.fn>;
  probes: string[];
  activate: ReturnType<typeof vi.fn>;
  applyVaultAuth: ReturnType<typeof vi.fn>;
  occupyQueue: () => void;
}

export function createApiServerHarness(
  opts: ApiServerHarnessOptions = {},
): ApiServerHarness {
  const activeId = opts.activeId ?? null;
  setMaConfig({
    enabled: true,
    routing: opts.routing ?? "bucket",
    strategies: opts.strategies ?? {
      lite: opts.strategy ?? "sequential",
      max: opts.strategy ?? "sequential",
    },
    balanceThreshold: opts.balanceThreshold ?? 50,
    balanceBreakThreshold: opts.balanceBreakThreshold ?? 100,
  });
  const accounts = (opts.accounts ?? []).map((a) =>
    testAccount(a.id ?? "x", a),
  );
  const serving = {
    lite: opts.serving?.lite ?? null,
    max: opts.serving?.max ?? null,
    images: opts.serving?.images ?? null,
  };
  const activateServing = opts.liveServing
    ? vi.fn(async (bucket: keyof typeof serving, id: string) => {
        serving[bucket] = id;
      })
    : vi.fn(async () => {});
  const activate = vi.fn(async () => {});
  const applyVaultAuth = vi.fn(async () => {});

  const probes: string[] = [];
  const probe = vi.fn(async (id: string) => {
    probes.push(id);
    if (opts.probeResults) return opts.probeResults[id] ?? null;
    return opts.probeResult === undefined ? null : opts.probeResult;
  });

  const tracker =
    opts.tracker ??
    makeFakeTracker(opts.snapshots ?? {}, opts.locks ?? {});

  const fakeApp: Record<string, unknown> = {
    getActiveAccountId: () => activeId,
    resolveActiveAccountId: async () => activeId,
    getAccountStore: () => ({
      list: async () => accounts,
      listAlive: async () => accounts.filter((a: { dead?: boolean }) => !a.dead),
      activate,
      activateServing,
      getActiveAccountId: async () => activeId,
      manifestPath: () => "/nonexistent/manifest.json",
    }),
    getQuotaTracker: () => tracker,
    getServingState: async () => ({ serving, activeId }),
    probeAccountQuota: probe,
    applyVaultAuth,
    getConversationStore: () => ({}),
    isAuthenticated: () => true,
    isSyncInitialized: () => false,
    getAuthManager: () => undefined,
    getSessionNotice: () => null,
    setOnSessionInvalid: () => {},
    setOnSessionRecovered: () => {},
    setOnAccountDead: () => {},
    getLumoClient: () =>
      opts.fakeClient ? ({ __fake: true } as unknown as LumoClient) : undefined,
    getQuotaReprobeScanner: () => undefined,
  };

  if (opts.deepSeams) {
    const store = fakeApp.getAccountStore as () => Record<string, unknown>;
    fakeApp.getAccountStore = () => ({
      ...store(),
      readVaultFor: async () => ({ accessToken: "t", refreshToken: "r" }),
    });
    fakeApp.sessionApiForStoredTokens = vi.fn(async () => async () => ({}));
    fakeApp.observePublicQuota = vi.fn();
    fakeApp.markDepletedWithLocksPublic = vi.fn();
    fakeApp.persistFreshVault = vi.fn();
  }

  const server = new APIServer(fakeApp as unknown as Application);
  if (opts.primeHold) {
    const m = new Map<string, { id: string; served: number }>();
    for (const [b, id] of Object.entries({
      max: serving.max,
      lite: serving.lite,
      images: serving.images,
      __account: activeId,
    })) {
      if (id) m.set(b, { id, served: 10_000 });
    }
    (
      server as unknown as {
        balanceServedBy: Map<string, { id: string; served: number }>;
      }
    ).balanceServedBy = m;
  }

  const occupyQueue = (): void => {
    const q = (
      server as unknown as {
        queue: { add: (fn: () => Promise<never>) => Promise<never> };
      }
    ).queue;
    void q.add(() => new Promise<never>(() => {}));
  };
  if (opts.occupyQueue) occupyQueue();

  return {
    server,
    priv: server as unknown as ApiServerPrivates,
    app: fakeApp,
    accounts,
    activateServing,
    probe,
    probes,
    activate,
    applyVaultAuth,
    occupyQueue,
  };
}

/** Let the fire-and-forget async chain run to completion. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setImmediate(r));
  }
}
