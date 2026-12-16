/**
 * Quota tracking per account. Any completion is a full quota sensor: the
 * usage chunk reports remaining for ALL buckets regardless of which tier
 * served. Jobs: persist last-seen buckets (roster UI + ETA) and learn
 * recovery windows empirically. Until a depletion->recovery cycle has
 * been observed, the ETA assumes Proton's daily/weekly window (marked
 * learned:false — the reset anchor is not disclosed upstream).
 */

import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  renameSync,
} from "fs";
import { dirname, join } from "path";
import { logger } from "../../app/logger.js";
import type { AccountStorePaths } from "./store.js";
import {
  BUNDLE_SIGNATURE_ENTITLEMENTS,
  ENTITLEMENT_FOR_BUCKET,
  PLAN_BUCKET_TOTALS,
  PLAN_NAMES,
  QUOTA_BUCKETS,
  type PlanName,
  type QuotaBucketName,
} from "./plans.js";

export type { PlanName, QuotaBucketName } from "./plans.js";

export interface QuotaBucketState {
  /** Last observed remaining count. */
  remaining: number | null;
  /** epoch ms of the last observation (any value, including null-remaining). */
  updatedAt: number;
  /** epoch ms when we FIRST observed this bucket at/near zero. */
  depletedAt: number | null;
  /** epoch ms when a non-zero value was observed after a depletion. */
  recoveredAt: number | null;
  /** Learned recovery durations (ms) from observed depletion→recovery
   * cycles. Median drives the ETA once at least one cycle exists. */
  observedCycleMs: number[];
  /** Highest remaining value ever observed; a reset tops the bucket back
   * up to the plan total, so the high-water mark approximates the plan
   * size. Percent displays derive from it. */
  maxObserved: number;
  /** Official per-plan total from core/v5/entitlements. Beats every
   * estimate: usage in other sessions means the high-water mark alone
   * can never prove the plan size. */
  officialTotal: number | null;
  /** Resume-lock hysteresis (message TTL is 24h PER MESSAGE, so quota
   * trickles back one unit at a time): when remaining sinks to the
   * floor, the bucket locks until remaining climbs to resumeTarget
   * (percent of officialTotal, config multiAccount.resumeXPercent).
   * Between lock and target the box treats the bucket as depleted —
   * grabbing the trickle would re-deplete it immediately and steal the
   * quota the user reserves for other clients. */
  lockedAt: number | null;
  /** Remaining count that unlocks the bucket again. */
  resumeTarget: number | null;
  /** Epoch ms of the last observation that showed remaining RISING;
   * null when the bucket is not visibly trickling back. Refreshing
   * buckets are deprioritized (never excluded) as failover targets so
   * a recovering trickle is left alone to grow when alternatives
   * exist. */
  refreshingAt: number | null;
  /** True when upstream reported the bucket WITHOUT a limit (null
   * remaining — e.g. business plans). An unlimited bucket is never
   * depleted, never locked, and needs no floors or percent math. */
  unlimited: boolean;
}

export interface AccountQuotaState {
  buckets: Record<QuotaBucketName, QuotaBucketState>;
}

export interface QuotaLedger {
  accounts: Record<string, AccountQuotaState>;
}

const EMPTY_BUCKET = (): QuotaBucketState => ({
  remaining: null,
  updatedAt: 0,
  depletedAt: null,
  recoveredAt: null,
  observedCycleMs: [],
  maxObserved: 0,
  officialTotal: null,
  lockedAt: null,
  resumeTarget: null,
  refreshingAt: null,
  unlimited: false,
});

const EMPTY_ACCOUNT = (): AccountQuotaState => ({
  buckets: {
    lite: EMPTY_BUCKET(),
    max: EMPTY_BUCKET(),
    images: EMPTY_BUCKET(),
  },
});

export interface QuotaEta {
  /** epoch ms when the bucket is expected to serve again; null when the
   * bucket is not depleted or there is no basis for an estimate. */
  readyAt: number | null;
  /** true when readyAt is a learned cycle, false when it is the
   * 24h-assumption fallback; null alongside readyAt=null. */
  learned: boolean | null;
}

/** How many observed cycles to keep per bucket (recency wins). */
const MAX_CYCLES = 5;
/**
 * Assumed reset window per bucket until a real depletion→recovery cycle
 * is observed. The window is encoded in the entitlement NAMES upstream
 * (daily-messages vs weekly-images); no payload discloses the anchor
 * time, so these stay marked learned:false in the ETA.
 */
const HOUR_MS = 60 * 60 * 1000;
const ASSUMED_CYCLE_MS: Record<QuotaBucketName, number> = {
  lite: 24 * HOUR_MS,
  max: 24 * HOUR_MS,
  images: 7 * 24 * HOUR_MS,
};
/** A bucket counts as depleted when remaining is at or below this. */
const DEPLETED_THRESHOLD = 0;

/** Resume percent used when the caller passes none (single-account mode
 * has no multiAccount config block): conservative unlock just above the
 * floor rather than locking the bucket forever. */
const RESUME_PERCENT_FALLBACK = 1;

/**
 * Chat-bucket totals per plan, derived from PLAN_BUCKET_TOTALS.
 */
export const PLAN_SIZES_UNITS: Record<string, number> = Object.fromEntries(
  Object.entries(PLAN_BUCKET_TOTALS).map(([plan, buckets]) => [
    plan,
    buckets.max,
  ]),
);

/** Best-effort plan name from the learned high-water mark (chat usage
 * spends lite before max, so maxObserved(max) is the cleaner signal).
 * Null when nothing matches yet. */
export function inferPlan(maxObservedMax: number): PlanName | null {
  // Observed maxima may sit BELOW the real plan size; take the LARGEST
  // plan whose size fits — anything smaller would be a downgrade claim
  // the data cannot support.
  const fitting = Object.entries(PLAN_SIZES_UNITS)
    .filter(([, units]) => maxObservedMax >= units)
    .sort((a, b) => b[1] - a[1]);
  return (fitting[0]?.[0] as PlanName) ?? null;
}

/**
 * Detect the plan from the official entitlement quantities
 * (core/v5/entitlements). Distinct daily-message totals map 1:1 to
 * tiers; the bundle signature (non-Lumo products) separates Visionary
 * from standalone Ultra. Thresholds derive from PLAN_BUCKET_TOTALS.
 */
export function detectPlanFromEntitlements(input: {
  /** lumo-lite-model-daily-messages quantity, when held. */
  lite: number | undefined;
  /** lumo-max-model-daily-messages quantity, when held. */
  max: number | undefined;
  /** lumo-weekly-images quantity, when held. */
  images: number | undefined;
  /** Whether the account ALSO holds non-Lumo product entitlements
   * (VPN/Pass/Drive switches such as flags-vpn, max-vpn) — the bundle
   * signature that separates Visionary from standalone Ultra. */
  hasOtherProducts: boolean;
}): PlanName | null {
  const { lite, max, images, hasOtherProducts } = input;
  if (typeof lite !== "number" || typeof max !== "number") return null;

  // Largest plan whose chat total fits the held quantity. `>=` because a
  // held quantity IS the plan total (upstream grants exact amounts).
  const ultraTotal = PLAN_BUCKET_TOTALS.ultra.max;
  const fitting = (
    Object.keys(PLAN_BUCKET_TOTALS) as Exclude<PlanName, "free">[]
  )
    .filter((plan) => max >= PLAN_BUCKET_TOTALS[plan].max)
    .sort((a, b) => PLAN_BUCKET_TOTALS[b].max - PLAN_BUCKET_TOTALS[a].max);
  const chatTier = fitting[0] ?? null;
  if (!chatTier) return "free";

  // Ultra-sized tiers split by bundle context; exact totals only — an
  // unknown quantity above Ultra stays unrecognized rather than
  // silently claiming ultra.
  if (chatTier === "ultra" || chatTier === "visionary") {
    if (max !== ultraTotal) return null;
    return hasOtherProducts ? "visionary" : "ultra";
  }
  // Plus/basic: the images total (which differs per plan) confirms the
  // tier; a mismatch means an unknown plan shape.
  const expectedImages = PLAN_BUCKET_TOTALS[chatTier].images;
  if (typeof images === "number" && images !== expectedImages) return null;
  return chatTier;
}

export class QuotaTracker {
  private ledger: QuotaLedger = { accounts: {} };
  private loaded = false;
  private readonly filePath: string;

  constructor(paths: AccountStorePaths) {
    this.filePath = join(dirname(paths.manifestPath), "quota-ledger.json");
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      if (existsSync(this.filePath)) {
        const raw = JSON.parse(readFileSync(this.filePath, "utf8"));
        // Tolerant read: drop unknown shapes rather than crash the box.
        if (raw && typeof raw === "object" && raw.accounts) {
          this.ledger = raw as QuotaLedger;
          for (const state of Object.values(this.ledger.accounts)) {
            for (const bucket of Object.values(state?.buckets ?? {})) {
              if (!Array.isArray(bucket.observedCycleMs)) {
                bucket.observedCycleMs = [];
              }
              // Old ledgers predate maxObserved: backfill from remaining
              // so percent math has a denominator.
              if (typeof bucket.maxObserved !== "number") {
                bucket.maxObserved =
                  typeof bucket.remaining === "number" ? bucket.remaining : 0;
              }
              // Old ledgers predate the unlimited flag (null-remaining
              // buckets): backfill as false — the next observation sets
              // it correctly.
              if (typeof bucket.unlimited !== "boolean") {
                bucket.unlimited = false;
              }
            }
          }
        }
      }
    } catch (error) {
      logger.warn({ error }, "Quota ledger unreadable; starting fresh");
      this.ledger = { accounts: {} };
    }
  }

  private persist(): void {
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.ledger));
      renameSync(tmp, this.filePath);
    } catch (error) {
      // Quota display is a convenience; never fail a completion over it.
      logger.warn({ error }, "Quota ledger write failed");
    }
  }

  /**
   * Feed one observation. `remainingLimits` keys are upstream's (typically
   * lite/max/images); unknown keys are ignored, known-but-absent buckets
   * keep their previous state (upstream omits null buckets sometimes).
   */
  observe(
    accountId: string,
    remainingLimits: Record<string, number | null>,
    options: {
      /** Per-bucket reservation floors (manifest) — the lock triggers at the
       * floor, not only at a true zero, so reserved quota is never grabbed
       * while recovering. */
      floors?: Partial<Record<QuotaBucketName, number>>;
      /** Resume percent per bucket (multiAccount.resumeXPct). */
      resumePercent?: Partial<Record<QuotaBucketName, number>>;
    } = {},
  ): void {
    this.ensureLoaded();
    const account = (this.ledger.accounts[accountId] ??= EMPTY_ACCOUNT());
    const now = Date.now();
    for (const name of QUOTA_BUCKETS) {
      if (!(name in remainingLimits)) continue;
      const value = remainingLimits[name];
      const bucket = account.buckets[name];
      bucket.updatedAt = now;
      if (value === null || value === undefined) {
        // null = the pool has NO limit for this user (e.g. business).
        // Unlimited buckets carry no remaining, never deplete and never
        // lock; a later finite observation clears the flag again.
        bucket.unlimited = true;
        bucket.remaining = null;
        bucket.depletedAt = null;
        bucket.lockedAt = null;
        bucket.resumeTarget = null;
        bucket.refreshingAt = null;
        continue;
      }
      bucket.unlimited = false;
      // Trickle detection BEFORE overwriting remaining: a rise is real
      // regardless of which client caused the dip (other boxes share the
      // account) — only strict growth marks refreshing, and any non-rise
      // observation clears it again.
      if (typeof bucket.remaining === "number" && value > bucket.remaining) {
        bucket.refreshingAt = now;
      } else if (value <= (bucket.remaining ?? value)) {
        bucket.refreshingAt = null;
      }
      bucket.remaining = value;
      if (value > bucket.maxObserved) bucket.maxObserved = value;
      if (value <= DEPLETED_THRESHOLD && bucket.depletedAt === null) {
        bucket.depletedAt = now;
      }
      if (value > DEPLETED_THRESHOLD && bucket.depletedAt !== null) {
        const cycle = now - bucket.depletedAt;
        if (cycle > 60_000) {
          // ignore degenerate instant recoveries
          bucket.observedCycleMs.push(cycle);
          if (bucket.observedCycleMs.length > MAX_CYCLES) {
            bucket.observedCycleMs.shift();
          }
        }
        bucket.recoveredAt = now;
        bucket.depletedAt = null;
      }
      this.evaluateResumeLock(bucket, value, now, {
        floor: options.floors?.[name],
        resumePercent: options.resumePercent?.[name],
      });
    }
    this.persist();
  }

  /** Resume-lock hysteresis: lock when remaining sinks to the floor,
   * unlock when it climbs back to resumeTarget (percent of officialTotal).
   * Between the two the box treats the bucket as depleted. Falls back to
   * just-above-floor when no resume percent is configured and to the
   * observed high-water mark when no official total was ever fed. */
  evaluateResumeLock(
    bucket: QuotaBucketState,
    remaining: number,
    now: number,
    options: { floor?: number; resumePercent?: number } = {},
  ): void {
    const floor = options.floor ?? 0;
    const pct = options.resumePercent ?? RESUME_PERCENT_FALLBACK;
    if (bucket.lockedAt === null) {
      if (remaining <= floor) {
        bucket.lockedAt = now;
        const total =
          bucket.officialTotal ??
          (bucket.maxObserved > floor ? bucket.maxObserved : null);
        bucket.resumeTarget =
          total !== null
            ? Math.min(Math.ceil((pct / 100) * total), Math.max(total, floor))
            : floor + 1;
        logger.info(
          { remaining, floor, resumeTarget: bucket.resumeTarget },
          "Quota bucket resume-locked",
        );
      }
      return;
    }
    const target = bucket.resumeTarget ?? floor + 1;
    if (remaining >= target) {
      logger.info(
        { remaining, target, lockedMs: now - (bucket.lockedAt ?? now) },
        "Quota bucket resume-unlocked",
      );
      bucket.lockedAt = null;
      bucket.resumeTarget = null;
    }
  }

  /** True while a resume-lock stands on this bucket (between floor and
   * resumeTarget) — the box must treat it as depleted even though
   * remaining > 0. */
  isBucketLocked(accountId: string, bucket: QuotaBucketName): boolean {
    this.ensureLoaded();
    const b = this.ledger.accounts[accountId]?.buckets[bucket];
    return Boolean(b && b.lockedAt !== null);
  }

  /** True when the LAST observation showed remaining rising — quota is
   * trickling back into this bucket. A soft signal: candidates are
   * deprioritized, never excluded (the observation is this box's view
   * only; other boxes may legitimately keep draining the account). */
  isBucketRefreshing(accountId: string, bucket: QuotaBucketName): boolean {
    this.ensureLoaded();
    const b = this.ledger.accounts[accountId]?.buckets[bucket];
    return Boolean(b && b.refreshingAt !== null);
  }

  /** True when either message bucket carries a resume lock — a switch or
   * failover onto this account would only bounce the 429 one hop. */
  isAnyBucketLocked(accountId: string): boolean {
    return (
      this.isBucketLocked(accountId, "max") ||
      this.isBucketLocked(accountId, "lite")
    );
  }

  /** Explicit depletion mark for the HTTP-429 path (no usage chunk came
   * with the rejection, so no observation fired). */
  markDepleted(
    accountId: string,
    bucket: QuotaBucketName,
    options: { floor?: number; resumePercent?: number } = {},
  ): void {
    this.ensureLoaded();
    const account = (this.ledger.accounts[accountId] ??= EMPTY_ACCOUNT());
    const b = account.buckets[bucket];
    // An unlimited bucket (explicit null from upstream — no-limit plans)
    // can never deplete; a 429 aimed at it belongs to another limit.
    if (b.unlimited) return;
    const now = Date.now();
    b.updatedAt = now;
    if (b.depletedAt === null) {
      b.depletedAt = now;
      b.remaining = 0;
    }
    this.evaluateResumeLock(b, b.remaining ?? 0, now, options);
    this.persist();
  }

  /** Feed official per-plan totals (core/v5/entitlements); these beat
   * every estimate instantly. Unknown names ignored. */
  observeOfficialTotals(
    accountId: string,
    totals: Partial<Record<QuotaBucketName, number>>,
  ): void {
    this.ensureLoaded();
    const account = (this.ledger.accounts[accountId] ??= EMPTY_ACCOUNT());
    let changed = false;
    for (const name of QUOTA_BUCKETS) {
      const value = totals[name];
      if (typeof value !== "number" || !(value > 0)) continue;
      const bucket = account.buckets[name];
      if (bucket.officialTotal !== value) {
        bucket.officialTotal = value;
        changed = true;
      }
      // A reset tops the bucket up to exactly the official total, so it
      // is also the best-known high-water floor.
      if (value > bucket.maxObserved) {
        bucket.maxObserved = value;
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  eta(accountId: string, bucket: QuotaBucketName): QuotaEta {
    this.ensureLoaded();
    const b = this.ledger.accounts[accountId]?.buckets[bucket];
    if (!b) return { readyAt: null, learned: null };
    if (b.remaining === null || b.remaining > DEPLETED_THRESHOLD) {
      return { readyAt: null, learned: null };
    }
    if (b.depletedAt === null) return { readyAt: null, learned: null };
    if (b.observedCycleMs.length > 0) {
      const sorted = [...b.observedCycleMs].sort((x, y) => x - y);
      const median = sorted[Math.floor(sorted.length / 2)];
      return { readyAt: b.depletedAt + median, learned: true };
    }
    return { readyAt: b.depletedAt + ASSUMED_CYCLE_MS[bucket], learned: false };
  }

  snapshot(accountId: string): {
    buckets: Record<
      QuotaBucketName,
      {
        remaining: number | null;
        updatedAt: number;
        maxObserved: number;
        /** Official Proton entitlement total for this bucket, when the
         * entitlements explorer has fed it; null otherwise. */
        officialTotal: number | null;
        /** remaining/denominator*100 rounded; null when unknowable. */
        percent: number | null;
        /** Denominator actually used (official total or learned
         * high-water mark — whichever is greater). */
        denominator: number | null;
        /** Plan label inferred from the learned high-water mark; null
         * while nothing fits (mid-window). */
        plan: PlanName | null;
        /** epoch ms when the resume-lock armed; null when unlocked. */
        lockedAt: number | null;
        /** Remaining count that releases the lock; null when unlocked. */
        resumeTarget: number | null;
        /** True when the last observation showed remaining rising —
         * quota is trickling back; failover deprioritizes this bucket. */
        refreshing: boolean;
        /** True when upstream reports this bucket without a limit
         * (null remaining — business plans). */
        unlimited: boolean;
        eta: QuotaEta;
      }
    >;
  } {
    this.ensureLoaded();
    const account = this.ledger.accounts[accountId];
    if (!account) {
      return {
        buckets: {
          lite: {
            remaining: null,
            updatedAt: 0,
            maxObserved: 0,
            officialTotal: null,
            percent: null,
            denominator: null,
            plan: null,
            lockedAt: null,
            resumeTarget: null,
            refreshing: false,
            unlimited: false,
            eta: { readyAt: null, learned: null },
          },
          max: {
            remaining: null,
            updatedAt: 0,
            maxObserved: 0,
            officialTotal: null,
            percent: null,
            denominator: null,
            plan: null,
            lockedAt: null,
            resumeTarget: null,
            refreshing: false,
            unlimited: false,
            eta: { readyAt: null, learned: null },
          },
          images: {
            remaining: null,
            updatedAt: 0,
            maxObserved: 0,
            officialTotal: null,
            percent: null,
            denominator: null,
            plan: null,
            lockedAt: null,
            resumeTarget: null,
            refreshing: false,
            unlimited: false,
            eta: { readyAt: null, learned: null },
          },
        },
      };
    }
    const out = {} as ReturnType<QuotaTracker["snapshot"]>["buckets"];
    const plan = inferPlan(account.buckets.max.maxObserved);
    for (const name of QUOTA_BUCKETS) {
      // Tolerant-read ledgers may carry fewer buckets than QUOTA_BUCKETS:
      // render the missing ones as pristine empties instead of crashing.
      const b = account.buckets[name] ?? EMPTY_BUCKET();
      // Denominator: officialTotal (exact) beats the learned high-water
      // mark (needs a pristine reset to be right).
      const denominator = b.maxObserved;
      const finalDenominator = b.officialTotal ?? denominator;
      out[name] = {
        remaining: b.remaining,
        updatedAt: b.updatedAt,
        maxObserved: b.maxObserved,
        officialTotal: b.officialTotal,
        percent:
          b.remaining !== null && finalDenominator > 0
            ? Math.round((b.remaining / finalDenominator) * 100)
            : null,
        denominator: finalDenominator > 0 ? finalDenominator : null,
        plan,
        lockedAt: b.lockedAt,
        resumeTarget: b.resumeTarget,
        refreshing: b.refreshingAt !== null,
        unlimited: b.unlimited,
        eta: this.eta(accountId, name),
      };
    }
    return { buckets: out };
  }
}
