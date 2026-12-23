/**
 * GET /v1/stats — machine quota/routing snapshot for orchestrators.
 *
 * The router talks only to hooks (no real store/tracker); each test wires
 * in-memory fixtures mirroring how server.ts backs them: roster from the
 * manifest, quota snapshots from the tracker, serving pointers resolved.
 * Bearer gating lives in setupAuthMiddleware (same as production), so the
 * 401 test covers the middleware contract, not router logic.
 */

import { describe, it, expect, afterEach } from "vitest";
import express from "express";
import type { Server } from "http";
import { createStatsRouter } from "../../src/api/routes/stats.js";
import type {
  StatsQuotaSnapshot,
  StatsRouterHooks,
} from "../../src/api/routes/stats.js";
import { setupAuthMiddleware } from "../../src/api/middleware.js";
import { listen, closeServer } from "../helpers/listen.js";
import type { AccountMeta } from "../../src/auth/accounts/manifest.js";
import { testAccount } from "../helpers/account-meta.js";
import type {
  TrackerBucketView,
  TrackerSnapshotView,
} from "../../src/auth/accounts/quota-tracker.js";

const account = testAccount;

/** Tracker snapshot fixtures reuse the tracker's SSOT view — no local shape copies. */
type TestBucket = TrackerBucketView;
type TestSnapshot = TrackerSnapshotView;

function bucketSnap(
  remaining: number | null,
  extra: Partial<Pick<TestBucket, "lockedAt" | "officialTotal">> = {},
): TestBucket {
  return {
    remaining,
    updatedAt: 1_000,
    maxObserved: 500,
    percent: null,
    denominator: 500,
    plan: null,
    lockedAt: null,
    resumeTarget: null,
    refreshing: false,
    unlimited: false,
    officialTotal: null,
    ...extra,
  };
}

function snap(
  buckets: TestSnapshot["buckets"],
  extra: Partial<Pick<TestSnapshot, "checkError" | "checkErrorAt">> = {},
): TestSnapshot {
  return {
    checkedAt: 1_000,
    checkError: null,
    checkErrorAt: 0,
    buckets,
    ...extra,
  };
}

interface Harness {
  server: Server;
  baseUrl: string;
}

async function harness(hooks: StatsRouterHooks): Promise<Harness> {
  const app = express();
  app.use(express.json());
  app.use(setupAuthMiddleware("test-key"));
  app.use(createStatsRouter(hooks));
  const { server, baseUrl } = await listen(app);
  return { server, baseUrl };
}

const created: Server[] = [];
afterEach(() => {
  for (const s of created.splice(0)) {
    closeServer(s);
  }
});

async function getStats(
  baseUrl: string,
  headers: Record<string, string> = { Authorization: "Bearer test-key" },
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(`${baseUrl}/v1/stats`, { headers });
  return { status: res.status, body: await res.json() };
}

describe("GET /v1/stats", () => {
  it("renders roster payload and aggregates routingHints over failover-true accounts only", async () => {
    // acc1: healthy with floor; acc2: walled (remaining eaten past its
    // floor → effective 0); acc3: failover opt-out — must NOT count.
    const accounts = [
      account("acc1", { floors: { max: 40 }, failover: true }),
      account("acc2", { floors: { lite: 10 }, failover: true }),
      account("acc3", { failover: false }),
    ];
    const quotas: Record<string, StatsQuotaSnapshot> = {
      acc1: snap({
        max: bucketSnap(300, { officialTotal: 500 }),
        lite: bucketSnap(50),
        images: bucketSnap(80),
      }),
      acc2: snap({
        max: bucketSnap(60),
        lite: bucketSnap(4), // 4 − floor 10 → effective −6 → walled
        images: bucketSnap(0),
      }),
      acc3: snap({
        max: bucketSnap(999), // huge, but failover=false → ignored
        lite: bucketSnap(999),
        images: bucketSnap(999),
      }),
    };
    const h = await harness({
      roster: async () => ({ accounts, activeId: "acc1" }),
      singleAccount: () => {
        throw new Error("must not be called in multi-account mode");
      },
      quota: (id) => quotas[id] ?? null,
      serving: async () => ({
        serving: { max: "acc1", lite: "acc2", images: "acc1" },
        activeId: "acc1",
      }),
    });
    created.push(h.server);

    const { status, body } = await getStats(h.baseUrl);
    expect(status).toBe(200);
    const payload = body as {
      accounts: {
        id: string;
        label: string;
        plan?: string;
        failover: boolean;
        primary: boolean;
        floors: Record<string, number>;
        quota: Record<
          string,
          {
            remaining: number | null;
            floor: number;
            effective: number | null;
            walled: boolean;
            locked: boolean;
            officialTotal: number | null;
          }
        >;
        checkError: string | null;
        checkErrorAt: number;
        serving: string[];
      }[];
      activeId: string | null;
      routingHints: {
        effective: Record<string, number>;
        raw: Record<string, number>;
        rosterSize: number;
        walls: Record<string, string[]>;
        tiers: Record<string, { recommended: boolean; reason: string }>;
      };
    };

    expect(payload.accounts.map((a) => a.id)).toEqual(["acc1", "acc2", "acc3"]);
    expect(payload.activeId).toBe("acc1");

    const acc1 = payload.accounts[0];
    expect(acc1.floors).toEqual({ max: 40, lite: 0, images: 0 });
    expect(acc1.quota.max).toEqual({
      remaining: 300,
      floor: 40,
      effective: 260,
      walled: false,
      locked: false,
      officialTotal: 500,
      updatedAt: 1_000,
      percent: null,
      denominator: 500,
      resumeTarget: null,
      refreshing: false,
      unlimited: false,
    });
    expect(acc1.serving).toEqual(["max", "images"]);

    const acc2 = payload.accounts[1];
    expect(acc2.quota.lite).toMatchObject({
      remaining: 4,
      floor: 10,
      effective: -6,
      walled: true,
      locked: false,
    });
    expect(acc2.serving).toEqual(["lite"]);

    // Hints aggregate ONLY over failover-true members (acc1 + acc2):
    // max effective 260 + 60 = 320; raw 300 + 60 = 360; lite effective
    // 50 + (−6) = 44, raw 50 + 4 = 54.
    expect(payload.routingHints.rosterSize).toBe(3);
    expect(payload.routingHints.effective).toEqual({ max: 320, lite: 44 });
    expect(payload.routingHints.raw).toEqual({ max: 360, lite: 54 });
    expect(payload.routingHints.walls).toEqual({ max: [], lite: ["acc2"] });
    // effective 320 ≥ 100 → recommended; lite −6 → not.
    expect(payload.routingHints.tiers.max).toEqual({
      recommended: true,
      reason: "effective >= 100",
    });
    expect(payload.routingHints.tiers.lite).toEqual({
      recommended: false,
      reason: "effective < 100",
    });
  });

  it("treats a resume-locked bucket as walled even with positive effective", async () => {
    const accounts = [account("acc1", { failover: true })];
    const h = await harness({
      roster: async () => ({ accounts, activeId: "acc1" }),
      singleAccount: () => {
        throw new Error("must not be called");
      },
      quota: () =>
        snap({
          max: bucketSnap(200, { lockedAt: 5_000 }),
          lite: bucketSnap(200),
          images: bucketSnap(200),
        }),
      serving: async () => ({
        serving: { max: "acc1", lite: "acc1", images: "acc1" },
        activeId: "acc1",
      }),
    });
    created.push(h.server);

    const { body } = await getStats(h.baseUrl);
    const payload = body as {
      accounts: {
        quota: Record<string, { locked: boolean; walled: boolean }>;
      }[];
      routingHints: { walls: Record<string, string[]> };
    };
    expect(payload.accounts[0].quota.max).toMatchObject({
      locked: true,
      walled: true,
    });
    expect(payload.routingHints.walls.max).toEqual(["acc1"]);
  });

  it("falls back to the single-account payload when no roster is wired", async () => {
    const h = await harness({
      roster: async () => null,
      singleAccount: () => ({ id: "single-x", label: "Active account" }),
      quota: (id) =>
        id === "single-x"
          ? snap({
              max: bucketSnap(250),
              lite: bucketSnap(400),
              images: bucketSnap(0),
            })
          : null,
      serving: async () => ({
        serving: { max: "single-x", lite: "single-x", images: "single-x" },
        activeId: "single-x",
      }),
    });
    created.push(h.server);

    const { body } = await getStats(h.baseUrl);
    const payload = body as {
      accounts: { id: string; label: string; serving: string[] }[];
      activeId: string | null;
      routingHints: {
        rosterSize: number;
        effective: Record<string, number>;
        tiers: Record<string, { recommended: boolean }>;
      };
    };
    expect(payload.accounts).toHaveLength(1);
    expect(payload.accounts[0]).toMatchObject({
      id: "single-x",
      label: "Active account",
      serving: ["max", "lite", "images"],
    });
    expect(payload.activeId).toBe("single-x");
    expect(payload.routingHints.rosterSize).toBe(1);
    expect(payload.routingHints.effective).toEqual({ max: 250, lite: 400 });
    expect(payload.routingHints.tiers.max.recommended).toBe(true);
    expect(payload.routingHints.tiers.lite.recommended).toBe(true);
  });

  it("rejects requests without a Bearer key (middleware gate)", async () => {
    const h = await harness({
      roster: async () => ({ accounts: [account("acc1")], activeId: "acc1" }),
      singleAccount: () => ({ id: "single-x", label: "Active account" }),
      quota: () => null,
      serving: async () => ({
        serving: { max: null, lite: null, images: null },
        activeId: null,
      }),
    });
    created.push(h.server);

    const { status } = await getStats(h.baseUrl, {});
    expect(status).toBe(401);
  });

  it("passes checkError / checkErrorAt through from the tracker snapshot", async () => {
    const accounts = [account("acc1", { failover: true })];
    const h = await harness({
      roster: async () => ({ accounts, activeId: "acc1" }),
      singleAccount: () => {
        throw new Error("must not be called");
      },
      quota: (id) =>
        id === "acc1"
          ? snap(
              {
                max: bucketSnap(null),
                lite: bucketSnap(null),
                images: bucketSnap(null),
              },
              { checkError: "401 Invalid access token", checkErrorAt: 9_000 },
            )
          : null,
      serving: async () => ({
        serving: { max: "acc1", lite: "acc1", images: "acc1" },
        activeId: "acc1",
      }),
    });
    created.push(h.server);

    const { body } = await getStats(h.baseUrl);
    const payload = body as {
      accounts: {
        checkedAt: number;
        checkError: string | null;
        checkErrorAt: number;
        quota: Record<string, { walled: boolean }>;
      }[];
    };
    expect(payload.accounts[0].checkedAt).toBe(1_000);
    expect(payload.accounts[0].checkError).toBe("401 Invalid access token");
    expect(payload.accounts[0].checkErrorAt).toBe(9_000);
    // Null remaining (probe failed) must not fabricate walls: no finite
    // value, so the bucket is neither walled nor counted into sums.
    expect(payload.accounts[0].quota.max.walled).toBe(false);
  });

  it("exposes per-bucket detail, stale flag, routing/strategies and generatedAt", async () => {
    const accounts = [account("acc1", { failover: true })];
    const h = await harness({
      roster: async () => ({ accounts, activeId: "acc1" }),
      singleAccount: () => {
        throw new Error("must not be called");
      },
      quota: () =>
        snap(
          {
            max: bucketSnap(300, {
              lockedAt: 5_000,
              officialTotal: 500,
            }),
            lite: bucketSnap(null, { unlimited: true }),
            images: bucketSnap(0),
          },
          { checkedAt: 1_000 },
        ),
      serving: async () => ({
        serving: { max: "acc1", lite: "acc1", images: "acc1" },
        activeId: "acc1",
      }),
      routing: () => ({
        routing: "bucket",
        strategies: { max: "balanced", lite: "sequential" },
      }),
    });
    created.push(h.server);

    const { body } = await getStats(h.baseUrl);
    const payload = body as {
      generatedAt: number;
      routing: string;
      strategies: Record<string, string>;
      serving: Record<string, string | null>;
      accounts: {
        stale: boolean;
        quota: Record<
          string,
          {
            locked: boolean;
            unlimited: boolean;
            updatedAt: number;
            officialTotal: number | null;
            denominator: number | null;
          }
        >;
      }[];
    };
    expect(payload.generatedAt).toBeGreaterThan(0);
    expect(payload.routing).toBe("bucket");
    expect(payload.strategies).toEqual({
      max: "balanced",
      lite: "sequential",
    });
    expect(payload.serving.max).toBe("acc1");
    const q = payload.accounts[0].quota;
    expect(q.max).toMatchObject({
      locked: true,
      unlimited: false,
      updatedAt: 1_000,
      officialTotal: 500,
      denominator: 500,
    });
    expect(q.lite.unlimited).toBe(true);
    // checkedAt 1_000 is far older than 30 min → stale quota.
    expect(payload.accounts[0].stale).toBe(true);
  });
});
