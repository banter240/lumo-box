/**
 * Quota tracking per account, fed by the `remaining_limits` the upstream
 * usage chunk reports for ALL buckets (lite/max/images) on every
 * completion — regardless of which tier served the request. That makes
 * any completion a full quota sensor.
 *
 * Two jobs:
 *  - Persist the last-seen buckets per account with timestamps, so the
 *    roster UI can show live quota and an ETA once a bucket is drained.
 *  - Learn the recovery window empirically: record when a bucket hit 0
 *    and when it came back. Until a full cycle has been OBSERVED, the
 *    ETA assumes Proton's 24h daily window (marked as an assumption,
 *    not a learned fact — the real window anchor, e.g. reset at
 *    depletion vs. at first message, is unknown upstream).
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

export type QuotaBucketName = "lite" | "max" | "images";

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
  /** Highest remaining value EVER observed for this bucket — a daily reset
   * tops the bucket back up to the PLAN TOTAL, so the high-water mark IS
   * the plan size (learned automatically; upstream sends no totals in the
   * limits snapshot). Percent displays derive from it. */
  maxObserved: number;
  /** OFFICIAL per-plan total from Proton's entitlement system
   * (core/v5/entitlements → `lumo-{lite,max}-model-daily-messages`,
   * `lumo-weekly-images`). Beats every estimate the moment it is known —
   * including the FIRST observation (the "first 1000" problem: usage in
   * other sessions/apps means the high-water mark alone can never prove
   * the plan size). */
  officialTotal: number | null;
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
/** Assumed daily window in ms when no cycle has been observed yet. */
/**
 * Assumed reset window per bucket, used until a real depletion→recovery
 * cycle teaches the tracker better. The window is baked into Proton's
 * ENTITLEMENT NAMES upstream (packages/payments/core/entitlements/
 * entitlement-names.ts): `lumo-lite-model-daily-messages` /
 * `lumo-max-model-daily-messages` reset daily, `lumo-weekly-images`
 * weekly. Neither the limits payload (GET ai/v1/limits sends only
 * remaining counts) nor any upstream UI discloses the anchor time, so
 * these stay marked "assumed" (learned:false) in the ETA.
 */
const HOUR_MS = 60 * 60 * 1000;
const ASSUMED_CYCLE_MS: Record<QuotaBucketName, number> = {
  lite: 24 * HOUR_MS,
  max: 24 * HOUR_MS,
  images: 7 * 24 * HOUR_MS,
};
/** A bucket counts as depleted when remaining is at or below this. */
const DEPLETED_THRESHOLD = 0;

/**
 * Known Proton Lumo plan sizes (relative "units", one unit = one Basic
 * bucket). Expressed as MULTIPLIERS so a Proton-side rescale of Basic
 * (say 100 → 150) automatically re-sizes Plus/Ultra: Plus is 2x Basic,
 * Ultra is 5x Plus (= 10x Basic). Basic itself stays a constant base
 * that rarely changes; when Proton renames/reprices tiers, only the
 * multipliers or the base need touching here.
 *
 * Percent math itself is denominator-agnostic (learned high-water
 * mark); this table only powers the friendly plan LABEL (and the
 * fallback denominator before the first reset is observed).
 */
export const PLAN_BASE_BASIC_UNITS = 100;
/** Relative multipliers BETWEEN tiers; Basic is the 1x base. */
const PLAN_TIER_FACTORS = {
  // free: limited trial bucket; not a stable number
  basic: 1,
  plus: 2, // 2x Basic
} as const;
/** Ultra is 5x Plus — derived from the Plus factor, never re-stated. */
const ULTRA_FACTOR = 5 * PLAN_TIER_FACTORS.plus;
/** Visionary is the Ultra tier's usage limits with the smaller API credit
 * ($5 vs $50 — upstream LUMO_MONTHLY_API_CREDIT, synced via
 * packages/lumo/src/plan-upstream/lumo-limits.ts). Same chat/image
 * buckets as Ultra. */
export const PLAN_MULTIPLIERS: Record<string, number> = {
  ...PLAN_TIER_FACTORS,
  ultra: ULTRA_FACTOR,
  visionary: ULTRA_FACTOR,
};

/** Absolute bucket size per plan, derived from base x multiplier. */
export const PLAN_SIZES_UNITS: Record<string, number> = Object.fromEntries(
  Object.entries(PLAN_MULTIPLIERS).map(([plan, mult]) => [
    plan,
    PLAN_BASE_BASIC_UNITS * mult,
  ]),
);

/** Best-effort plan name from the two chat-bucket maxima the ledger has
 * learned (lite and max refill to the plan total on reset). Chat usage
 * order: lite first, THEN max — so maxObserved(max) is the cleaner
 * signal. Returns null when nothing matches yet. */
export function inferPlan(
  maxObservedMax: number,
): "free" | "basic" | "plus" | "ultra" | "visionary" | null {
  // Observed maxima only reach the plan total after a reset topped the
  // bucket up, so the observed value may sit BELOW the real plan size.
  // Take the LARGEST plan whose size fits; anything smaller would be a
  // downgrade claim the data cannot support.
  const fitting = Object.entries(PLAN_SIZES_UNITS)
    .filter(([, units]) => maxObservedMax >= units)
    .sort((a, b) => b[1] - a[1]);
  return (
    (fitting[0]?.[0] as "free" | "basic" | "plus" | "ultra" | "visionary") ??
    null
  );
}

/**
 * Detect the plan from the OFFICIAL entitlement quantities the explorer
 * fetched (core/v5/entitlements). Distinct daily-message totals map 1:1
 * to tiers, and the bundle context separates Ultra from Visionary: the
 * Visionary bundle carries the full Proton suite (VPN/Pass/Drive/…)
 * next to the Lumo seats, a standalone Lumo Ultra plan does not.
 *
 * Verified against the live plan catalog (payments/v6/plans/entitlements,
 * slot-3040 dump 2026-12-15):
 *   lumobasic2026  lite/max 100,  images 100
 *   lumo2024 plus  lite/max 200,  images 150
 *   lumoultra2026  lite/max 1000, images 200  (standalone)
 *   visionary      lite/max 1000, images 200  (bundle + other products)
 *   lumobiz2025    lite/max 100,  images 100  (lumo-api present)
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
}): "free" | "basic" | "plus" | "ultra" | "visionary" | null {
  const { lite, max, images, hasOtherProducts } = input;
  if (typeof lite !== "number" || typeof max !== "number") return null;
  if (max >= 1000 && typeof images === "number" && images >= 200) {
    // Ultra-sized: standalone Ultra vs the Visionary bundle.
    return hasOtherProducts ? "visionary" : "ultra";
  }
  if (max >= 200) return "plus";
  if (max >= 100) return "basic";
  return "free";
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
              // Ledgers from before maxObserved: backfill from remaining
              // so percent math has a denominator until the next
              // observation tops it up.
              if (typeof bucket.maxObserved !== "number") {
                bucket.maxObserved =
                  typeof bucket.remaining === "number" ? bucket.remaining : 0;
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
  ): void {
    this.ensureLoaded();
    const account = (this.ledger.accounts[accountId] ??= EMPTY_ACCOUNT());
    const now = Date.now();
    for (const name of ["lite", "max", "images"] as QuotaBucketName[]) {
      if (!(name in remainingLimits)) continue;
      const value = remainingLimits[name];
      const bucket = account.buckets[name];
      bucket.updatedAt = now;
      if (value === null || value === undefined) continue; // null = unlimited plan
      bucket.remaining = value;
      if (value > bucket.maxObserved) bucket.maxObserved = value;
      if (value <= DEPLETED_THRESHOLD && bucket.depletedAt === null) {
        bucket.depletedAt = now;
      }
      if (value > DEPLETED_THRESHOLD && bucket.depletedAt !== null) {
        // Recovery observed: close the cycle and learn.
        const cycle = now - bucket.depletedAt;
        if (cycle > 60_000) {
          // Ignore degenerate instant recoveries
          bucket.observedCycleMs.push(cycle);
          if (bucket.observedCycleMs.length > MAX_CYCLES) {
            bucket.observedCycleMs.shift();
          }
        }
        bucket.recoveredAt = now;
        bucket.depletedAt = null;
      }
    }
    this.persist();
  }

  /** Explicit depletion mark for the HTTP-429 path (no usage chunk came
   * with the rejection, so no observation fired). */
  markDepleted(accountId: string, bucket: QuotaBucketName): void {
    this.ensureLoaded();
    const account = (this.ledger.accounts[accountId] ??= EMPTY_ACCOUNT());
    const b = account.buckets[bucket];
    b.updatedAt = Date.now();
    if (b.depletedAt === null) {
      b.depletedAt = Date.now();
      b.remaining = 0;
    }
    this.persist();
  }

  /** Feed OFFICIAL per-plan totals from Proton's entitlement system
   * (core/v5/entitlements). Keys map the upstream entitlement names to
   * our buckets: lumo-lite-model-daily-messages → lite,
   * lumo-max-model-daily-messages → max, lumo-weekly-images → images.
   * These beat every estimate instantly — the "first 1000" problem
   * (usage in the phone app or elsewhere means our high-water mark can
   * never see the pristine plan total). Unknown names ignored. */
  observeOfficialTotals(
    accountId: string,
    totals: Partial<Record<QuotaBucketName, number>>,
  ): void {
    this.ensureLoaded();
    const account = (this.ledger.accounts[accountId] ??= EMPTY_ACCOUNT());
    let changed = false;
    for (const name of ["lite", "max", "images"] as QuotaBucketName[]) {
      const value = totals[name];
      if (typeof value !== "number" || !(value > 0)) continue;
      const bucket = account.buckets[name];
      if (bucket.officialTotal !== value) {
        bucket.officialTotal = value;
        changed = true;
      }
      // The official total is also the best-known high-water floor: a
      // reset tops the bucket up to exactly this number.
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

  snapshot(
    accountId: string,
    /** User-declared plan from the manifest; the declared size floors the
     * percent denominator until the learned high-water mark overtakes it
     * (the plan total and the post-reset maximum coincide anyway). */
    declaredPlan?: "free" | "basic" | "plus" | "ultra" | "visionary",
  ): {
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
        /** Denominator actually used (official total, declared plan size
         * or learned high-water mark — whichever is greatest). */
        denominator: number | null;
        /** Plan label when confidently known: declared beats inferred. */
        plan: "free" | "basic" | "plus" | "ultra" | "visionary" | null;
        eta: QuotaEta;
      }
    >;
  } {
    this.ensureLoaded();
    const account = this.ledger.accounts[accountId];
    // Denominator floor: declared plan size, else nothing (learning phase).
    const declaredSize = declaredPlan ? PLAN_SIZES_UNITS[declaredPlan] : 0;
    if (!account) {
      return {
        buckets: {
          lite: {
            remaining: null,
            updatedAt: 0,
            maxObserved: 0,
            officialTotal: null,
            percent: null,
            denominator: declaredSize || null,
            plan: declaredPlan ?? null,
            eta: { readyAt: null, learned: null },
          },
          max: {
            remaining: null,
            updatedAt: 0,
            maxObserved: 0,
            officialTotal: null,
            percent: null,
            denominator: declaredSize || null,
            plan: declaredPlan ?? null,
            eta: { readyAt: null, learned: null },
          },
          images: {
            remaining: null,
            updatedAt: 0,
            maxObserved: 0,
            officialTotal: null,
            percent: null,
            denominator: null,
            plan: declaredPlan ?? null,
            eta: { readyAt: null, learned: null },
          },
        },
      };
    }
    const out = {} as ReturnType<QuotaTracker["snapshot"]>["buckets"];
    const plan =
      declaredPlan ?? inferPlan(account.buckets.max.maxObserved) ?? null;
    for (const name of ["lite", "max", "images"] as QuotaBucketName[]) {
      const b = account.buckets[name];
      // Denominator priority:
      //   1. officialTotal — Proton's entitlement quantity for this bucket
      //      (exact, immune to the "first 1000" problem)
      //   2. declaredPlan size — ONLY for the chat buckets (lite/max); the
      //      plan tables scale chat usage, NOT the weekly image allowance
      //   3. learned high-water mark — needs a pristine reset to be right
      const declaredFloor =
        name === "images"
          ? 0
          : declaredPlan
            ? PLAN_SIZES_UNITS[declaredPlan]
            : 0;
      const denominator = Math.max(b.maxObserved, declaredFloor);
      // Official total wins ties and always caps nothing: it IS the truth,
      // so prefer it outright when present (avoids percent >100 drift when
      // maxObserved outlives a plan downgrade).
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
        eta: this.eta(accountId, name),
      };
    }
    return { buckets: out };
  }
}
