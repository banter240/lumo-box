/**
 * Plan detection from quota signals (learned high-water marks, official
 * entitlement quantities, live catalog rows). Extracted from
 * quota-tracker.ts: pure functions plus the module-scoped live catalog
 * override, no tracker state.
 */

import {
  largestFittingPlan,
  PLAN_BUCKET_TOTALS,
  type PlanName,
  type QuotaBucketName,
} from "./plans.js";

/** Best-effort plan name from the learned high-water mark (chat usage
 * spends lite before max, so maxObserved(max) is the cleaner signal).
 * Null when nothing matches yet. Reads the EFFECTIVE totals (live
 * catalog rows override the static snapshot), so feeding the catalog
 * after module load still reaches this path. */
export function inferPlan(maxObservedMax: number): PlanName | null {
  // Observed maxima may sit BELOW the real plan size; take the LARGEST
  // plan whose size fits — anything smaller would be a downgrade claim
  // the data cannot support.
  return largestFittingPlan(
    maxObservedMax,
    Object.keys(PLAN_BUCKET_TOTALS) as Exclude<PlanName, "free">[],
    (plan) => livePlanBucketTotals()[plan]?.max ?? 0,
  );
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

  // Live catalog rows beat the static snapshot; missing rows fall back
  // (cold start before the first catalog fetch, or endpoint down).
  const table = livePlanBucketTotals();
  // Largest plan whose chat total fits the held quantity. `>=` because a
  // held quantity IS the plan total (upstream grants exact amounts).
  const ultraTotal = table.ultra.max;
  const chatTier = largestFittingPlan(
    max,
    Object.keys(table) as Exclude<PlanName, "free">[],
    (plan) => table[plan].max,
  );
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
  const expectedImages = table[chatTier].images;
  if (typeof images === "number" && images !== expectedImages) return null;
  return chatTier;
}

/** Live plan-signature table (per-tier bucket totals), module-scoped.
 * Rows observed in the payments/v6 catalog override the static
 * PLAN_BUCKET_TOTALS snapshot; anything unseen falls back to the
 * snapshot. This is the ONE mutation seam for catalog-driven rescales
 * (Proton doubles a tier's quota → detection follows at the next boot,
 * no code change). */
let liveCatalogRows: Partial<
  Record<Exclude<PlanName, "free">, Partial<Record<QuotaBucketName, number>>>
> = {};

export function feedPlanCatalogTotals(
  rows: Partial<
    Record<Exclude<PlanName, "free">, Partial<Record<QuotaBucketName, number>>>
  >,
): void {
  if (rows && typeof rows === "object") liveCatalogRows = rows;
}

/** Effective per-tier totals: live catalog rows where present, else the
 * static snapshot. Never returns a partial row — a tier missing from
 * BOTH sources keeps the snapshot values untouched. */
function livePlanBucketTotals(): Record<
  Exclude<PlanName, "free">,
  Record<QuotaBucketName, number>
> {
  const merged = { ...PLAN_BUCKET_TOTALS };
  for (const [tier, buckets] of Object.entries(liveCatalogRows)) {
    if (!buckets) continue;
    merged[tier as Exclude<PlanName, "free">] = {
      ...merged[tier as Exclude<PlanName, "free">],
      ...buckets,
    } as Record<QuotaBucketName, number>;
  }
  return merged;
}
