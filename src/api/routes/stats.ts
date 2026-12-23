/**
 * GET /v1/stats — machine-readable quota/routing snapshot ("the /auth card
 * as JSON") for orchestrators making tier-selection decisions.
 *
 * Read-only: no mutations, no probes fired, no serving moves. Data comes
 * from the same hook sources /auth uses (roster, tracker snapshots,
 * serving pointers); the Bearer gate is applied by setupAuthMiddleware for
 * all /v1/* paths — no auth logic here.
 *
 * Wall definition (chosen): a bucket is walled when it is resume-LOCKED
 * (lockedAt set) OR effective (remaining − floor) is ≤ 0. The lock is the
 * stronger signal — a locked bucket sits at/near its floor waiting for the
 * resumeTarget trickle — so either condition marks the bucket untouchable.
 * Unlimited buckets (null remaining) are never walled and contribute 0 to
 * the aggregates (there is no finite number to sum).
 *
 * Failover roster: AccountMeta.failover is an OPT-OUT (undefined = enabled),
 * so an account counts toward the shared budget unless failover === false.
 */

import { Router, Request, Response } from "express";
import { logger } from "../../app/logger.js";
import type { AccountMeta } from "../../auth/accounts/manifest.js";
import type { PlanName, QuotaBucketName } from "../../auth/accounts/plans.js";
import { QUOTA_BUCKETS, MESSAGE_BUCKETS } from "../../auth/accounts/plans.js";
import type { TrackerSnapshotView } from "../../auth/accounts/quota-tracker.js";
import { errorMessage } from "../../app/errors.js";

/**
 * Aggregate effective remaining at/below which a tier is NOT recommended
 * for orchestrator traffic: the shared failover budget is too thin to
 * absorb a turn without tripping floors or walls.
 */
const EFFECTIVE_RECOMMEND_FLOOR = 100;

/** Loose view of the tracker snapshot — only the fields the payload uses. */
export type StatsQuotaSnapshot = Pick<
  TrackerSnapshotView,
  "checkedAt" | "checkError" | "checkErrorAt"
> & {
  buckets: Partial<Record<string, TrackerBucketLoose>>;
};

/** Subset of TrackerBucketView the payload reads (buckets keyed loosely
 * so partial fixture maps stay assignable). */
interface TrackerBucketLoose {
  remaining: number | null;
  updatedAt?: number;
  percent?: number | null;
  denominator?: number | null;
  resumeTarget?: number | null;
  refreshing?: boolean;
  unlimited?: boolean;
  officialTotal: number | null;
  lockedAt: number | null;
}

export interface StatsRouterHooks {
  /** Roster + active id when multi-account is enabled; null in
   * single-account mode (→ minimal payload from singleAccount). */
  roster: () => Promise<{
    accounts: AccountMeta[];
    activeId: string | null;
  } | null>;
  /** Single-account fallback identity: quota ledger id for the booted
   * session (real id, or the reserved single-account pseudo-id) + a
   * generic display label. */
  singleAccount: () => { id: string; label: string };
  /** Live tracker snapshot per account id; null when no tracker is wired. */
  quota: (id: string) => StatsQuotaSnapshot | null;
  /** Resolved serving pointers + active id (account mode: active on every
   * bucket; bucket mode: per-bucket pointers). */
  serving: () => Promise<{
    serving: Record<string, string | null>;
    activeId: string | null;
  }>;
  /** Routing mode and per-bucket strategy (the config effective at call
   * time), so an orchestrator sees sequential vs balanced without
   * parsing config.yaml. Optional: tests/direct wiring may omit it. */
  routing?: () => {
    routing: "account" | "bucket";
    strategies: Record<"lite" | "max", "sequential" | "balanced">;
  };
}

interface BucketStat {
  remaining: number | null;
  floor: number;
  effective: number | null;
  walled: boolean;
  locked: boolean;
  officialTotal: number | null;
  updatedAt: number;
  percent: number | null;
  denominator: number | null;
  resumeTarget: number | null;
  refreshing: boolean;
  unlimited: boolean;
}

/** Older than this since the last successful probe ⇒ quota numbers may be
 * stale (the idle poll is expected to re-probe well inside the window). */
const STALE_CHECK_MS = 30 * 60_000;

interface AccountEntry {
  id: string;
  label: string;
  plan: PlanName | undefined;
  failover: boolean;
  primary: boolean;
  floors: Record<QuotaBucketName, number>;
  quota: Record<QuotaBucketName, BucketStat>;
  checkedAt: number;
  stale: boolean;
  checkError: string | null;
  checkErrorAt: number;
  serving: string[];
}

/** Floor of an account for a bucket — missing entry = 0. */
function floorOf(account: AccountMeta, bucket: QuotaBucketName): number {
  return account.floors?.[bucket] ?? 0;
}

/** Per-account × bucket stat: effective = remaining − floor (missing
 * floor = 0); walled = locked OR effective ≤ 0 (see module header). */
function bucketStat(
  account: AccountMeta,
  bucket: QuotaBucketName,
  snap: StatsQuotaSnapshot | null,
): BucketStat {
  const b = snap?.buckets?.[bucket];
  const floor = floorOf(account, bucket);
  const remaining = b?.remaining ?? null;
  const locked = (b?.lockedAt ?? null) !== null;
  const unlimited = b?.unlimited === true;
  const effective = remaining === null || unlimited ? null : remaining - floor;
  return {
    remaining,
    floor,
    effective,
    walled: unlimited
      ? false
      : locked || (effective !== null && effective <= 0),
    locked,
    officialTotal: b?.officialTotal ?? null,
    updatedAt: b?.updatedAt ?? 0,
    percent: b?.percent ?? null,
    denominator: b?.denominator ?? null,
    resumeTarget: b?.resumeTarget ?? null,
    refreshing: b?.refreshing === true,
    unlimited,
  };
}

/** Buckets whose resolved pointer points at this account, in the stable
 * QUOTA_BUCKETS order. */
function servingBuckets(
  map: Record<string, string | null>,
  id: string,
): string[] {
  return QUOTA_BUCKETS.filter((b) => map[b] === id);
}

function accountEntry(
  account: AccountMeta,
  snap: StatsQuotaSnapshot | null,
  servingMap: Record<string, string | null>,
  now: number,
): AccountEntry {
  const checkedAt = snap?.checkedAt ?? 0;
  return {
    id: account.id,
    label: account.label,
    plan: account.plan,
    failover: account.failover !== false,
    primary: account.primary === true,
    floors: {
      max: floorOf(account, "max"),
      lite: floorOf(account, "lite"),
      images: floorOf(account, "images"),
    },
    quota: {
      max: bucketStat(account, "max", snap),
      lite: bucketStat(account, "lite", snap),
      images: bucketStat(account, "images", snap),
    },
    checkError: snap?.checkError ?? null,
    checkedAt,
    stale: checkedAt === 0 || now - checkedAt > STALE_CHECK_MS,
    checkErrorAt: snap?.checkErrorAt ?? 0,
    serving: servingBuckets(servingMap, account.id),
  };
}

interface TierHint {
  recommended: boolean;
  reason: string;
}

/** Aggregate hints over the failover roster: raw = Σ remaining,
 * effective = Σ (remaining − floor); unlimited buckets contribute 0
 * (no finite value to sum, never a wall). Walls list walled roster ids. */
function routingHints(roster: AccountEntry[]): {
  effective: Record<"max" | "lite", number>;
  raw: Record<"max" | "lite", number>;
  rosterSize: number;
  walls: Record<"max" | "lite", string[]>;
  tiers: Record<"max" | "lite", TierHint>;
} {
  const hints = {
    effective: { max: 0, lite: 0 },
    raw: { max: 0, lite: 0 },
    rosterSize: roster.length,
    walls: { max: [] as string[], lite: [] as string[] },
    tiers: {},
  } as {
    effective: Record<"max" | "lite", number>;
    raw: Record<"max" | "lite", number>;
    rosterSize: number;
    walls: Record<"max" | "lite", string[]>;
    tiers: Record<"max" | "lite", TierHint>;
  };
  for (const bucket of MESSAGE_BUCKETS) {
    let effective = 0;
    let raw = 0;
    for (const entry of roster) {
      if (!entry.failover) continue;
      const stat = entry.quota[bucket];
      if (stat.remaining !== null) raw += stat.remaining;
      if (stat.effective !== null) effective += stat.effective;
      if (stat.walled) hints.walls[bucket].push(entry.id);
    }
    hints.effective[bucket] = effective;
    hints.raw[bucket] = raw;
    // Threshold rationale: below EFFECTIVE_RECOMMEND_FLOOR the shared
    // budget cannot absorb one turn without eating reserved floors.
    const recommended = effective >= EFFECTIVE_RECOMMEND_FLOOR;
    hints.tiers[bucket] = {
      recommended,
      reason: recommended
        ? `effective >= ${EFFECTIVE_RECOMMEND_FLOOR}`
        : `effective < ${EFFECTIVE_RECOMMEND_FLOOR}`,
    };
  }
  return hints;
}

export function createStatsRouter(hooks: StatsRouterHooks): Router {
  const router = Router();

  router.get("/v1/stats", async (_req: Request, res: Response) => {
    try {
      const now = Date.now();
      const servingState = await hooks.serving();
      const servingMap = servingState.serving;
      const routing = hooks.routing?.();

      const roster = await hooks.roster();
      if (roster) {
        // Multi-account: full roster payload, hints over the roster.
        const entries = roster.accounts.map((a) =>
          accountEntry(a, hooks.quota(a.id), servingMap, now),
        );
        res.json({
          generatedAt: now,
          accounts: entries,
          activeId: roster.activeId,
          serving: servingMap,
          ...(routing ?? {}),
          routingHints: routingHints(entries),
        });
        return;
      }

      // Single-account fallback: minimal payload — only the booted
      // account's data, routingHints with rosterSize 1 (its own budget
      // IS the budget; no failover roster exists).
      const single = hooks.singleAccount();
      const meta: AccountMeta = {
        id: single.id,
        label: single.label,
        userId: single.id,
        method: "login",
        createdAt: "",
        lastRefreshAt: "",
        failover: true,
      };
      const entry = accountEntry(meta, hooks.quota(single.id), servingMap, now);
      res.json({
        generatedAt: now,
        accounts: [entry],
        activeId: servingState.activeId,
        serving: servingMap,
        ...(routing ?? {}),
        routingHints: routingHints([entry]),
      });
    } catch (error) {
      logger.error({ error }, "GET /v1/stats failed");
      res.status(500).json({
        error: {
          message: errorMessage(error, "Stats failed"),
          type: "server_error",
        },
      });
    }
  });

  return router;
}
