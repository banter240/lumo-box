/**
 * Central definitions for Lumo plan identities, quota bucket names,
 * upstream entitlement names and the Proton endpoints that carry them.
 * Nothing plan- or bucket-related is spelled twice elsewhere.
 *
 * Verified against the live plan catalog (payments/v6/plans/entitlements)
 * and the entitlements actually held by paid accounts
 * (core/v5/entitlements).
 */

// ---------------------------------------------------------------------------
// Plans
// ---------------------------------------------------------------------------

/** The Proton Lumo tiers we model. `visionary` shares Ultra's usage
 * buckets — it is the Visionary bundle (Lumo seats inside the full
 * Proton suite); only the monthly API credit differs (5 vs 50, see
 * packages/lumo/src/plan-upstream/lumo-limits-raw.ts). */
export type PlanName = "free" | "basic" | "plus" | "ultra" | "visionary";

/** Every selectable plan, in marketing/UI order. */
export const PLAN_NAMES: readonly PlanName[] = [
  "free",
  "basic",
  "plus",
  "ultra",
  "visionary",
];

/** Type guard for unvalidated input (HTTP bodies, config files). */
export function isPlanName(value: unknown): value is PlanName {
  return (
    typeof value === "string" &&
    (PLAN_NAMES as readonly string[]).includes(value)
  );
}

// ---------------------------------------------------------------------------
// Quota buckets
// ---------------------------------------------------------------------------

/** Quota buckets tracked per account. Order matters for display:
 * chat buckets first, the weekly image allowance last. */
export const QUOTA_BUCKETS = ["lite", "max", "images"] as const;

export type QuotaBucketName = (typeof QUOTA_BUCKETS)[number];

// ---------------------------------------------------------------------------
// Upstream entitlement names (core/v5/entitlements)
// ---------------------------------------------------------------------------

/** Upstream entitlement → our bucket. The NAME encodes the reset window
 * (`daily` / `weekly`) — the payload carries no timestamps. */
export const ENTITLEMENT_FOR_BUCKET: Record<QuotaBucketName, string> = {
  lite: "lumo-lite-model-daily-messages",
  max: "lumo-max-model-daily-messages",
  images: "lumo-weekly-images",
};

/** Names of Lumo entitlements we treat as official plan totals; derived,
 * never re-listed. */
export const OFFICIAL_TOTAL_ENTITLEMENTS: readonly string[] = QUOTA_BUCKETS.map(
  (b) => ENTITLEMENT_FOR_BUCKET[b],
);

// ---------------------------------------------------------------------------
// Reservation floors
// ---------------------------------------------------------------------------

/**
 * Does this bucket count as DEPLETED for the box, given a reservation
 * floor? The floor reserves quota for OTHER clients (phone app, web):
 * at or below it the box treats the bucket as empty (failover skips the
 * account, requests render as the same 429 Proton would send) — even
 * though Proton itself would still serve. `null` remaining or floor 0
 * keep the classic behavior.
 */
export function isBucketDepletedForBox(
  bucket: { remaining: number | null } | undefined | null,
  floor: number | undefined,
): boolean {
  if (!bucket || bucket.remaining === null) return false;
  const bar = typeof floor === "number" && floor > 0 ? floor : 0;
  return bucket.remaining <= bar;
}

/**
 * Best remaining message count an account can bill right now: the max
 * bucket when known, lite as fallback. Null when neither carries a
 * finite number. Undefined (bucket absent from the response) is not
 * "no limit" — only an explicit null means the pool has no limit for
 * this user (e.g. business plans), and such a bucket never depletes,
 * so the finite partner bucket decides when both are reported.
 */
export function bestMessageRemaining(limits: {
  max?: number | null;
  lite?: number | null;
}): number | null {
  return typeof limits.max === "number"
    ? limits.max
    : typeof limits.lite === "number"
      ? limits.lite
      : null;
}

/**
 * Can this account serve a message right now, checked live? A bucket
 * qualifies when it has NO limit (upstream reports null — business
 * plans; floors and locks never apply), or its known remaining sits
 * above the reservation floor and the account is not resume-locked on
 * it. Either message bucket suffices.
 */
export function isAccountUsableNow(
  limits: { max?: number | null; lite?: number | null },
  opts: {
    isLocked?: (bucket: "max" | "lite") => boolean;
    floors?: { max?: number; lite?: number };
  },
): boolean {
  for (const bucket of ["max", "lite"] as const) {
    const left = limits[bucket];
    if (left === null) return true; // explicitly no limit
    if (
      typeof left === "number" &&
      !opts.isLocked?.(bucket) &&
      !isBucketDepletedForBox({ remaining: left }, opts.floors?.[bucket])
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Which quota bucket a model tier bills against. 'lumo-lite' → lite,
 * everything else Proton serves from the max bucket ('auto' routes to
 * max unless lite has quota left, so max is the conservative choice —
 * blocking on lite when max could serve would strand usable quota).
 */
export function bucketForModelTier(tier: string): QuotaBucketName {
  return tier === "lumo-lite" ? "lite" : "max";
}

/** Non-Lumo product switches that mark a BUNDLE subscription (the full
 * Proton suite next to the Lumo seats) — the signature separating
 * Visionary from a standalone Ultra. */
export const BUNDLE_SIGNATURE_ENTITLEMENTS: readonly string[] = [
  "flags-vpn",
  "max-vpn",
  "flags-pass",
  "flags-drive",
  "flags-wallet",
] as const;

// ---------------------------------------------------------------------------
// Official plan matrix (per-bucket totals per plan)
// ---------------------------------------------------------------------------

/**
 * The verified official quantities per plan (from the live catalog).
 * Kept as DATA, not derived multipliers: the tiers do NOT scale
 * uniformly (Plus images = 150 < Ultra 200), so no "2x/5x" formula
 * holds for every bucket. When Proton rescales, re-dump and edit here.
 */
export const PLAN_BUCKET_TOTALS: Record<
  Exclude<PlanName, "free">,
  Record<QuotaBucketName, number>
> = {
  basic: { lite: 100, max: 100, images: 100 },
  plus: { lite: 200, max: 200, images: 150 },
  ultra: { lite: 1000, max: 1000, images: 200 },
  visionary: { lite: 1000, max: 1000, images: 200 },
};

// ---------------------------------------------------------------------------
// Proton endpoints (all read-only GETs, upstream parity)
// ---------------------------------------------------------------------------

/** Remaining quota per bucket, no completion needed. Upstream:
 * fetchUsageLimits() in packages/lumo-api-client/core/network.ts. */
export const ENDPOINT_USAGE_LIMITS = "ai/v1/limits";

/** What the account HOLDS (entitlements + quantities). Upstream:
 * queryEntitlements() in packages/payments/core/api/api.ts. */
export const ENDPOINT_ENTITLEMENTS = "core/v5/entitlements";

/** The plan catalog (every plan's granted entitlements). Upstream:
 * queryEntitlementCatalog() in packages/payments/core/api/api.ts. */
export const ENDPOINT_PLAN_CATALOG = "payments/v6/plans/entitlements";

/** Reserved ledger pseudo-id for single-account mode (multiAccount off):
 * no manifest entry exists there, so quota observations park under this
 * key and the signed-in card reads it back. Never collides with real
 * account ids (those start with "x-"). */
export const SINGLE_ACCOUNT_LEDGER_ID = "active-single";

// ---------------------------------------------------------------------------
// Session-scoped API helpers
// ---------------------------------------------------------------------------

/** Upstream Api shape: a callable request-config → response.
 * createProtonApi() produces exactly this, so these helpers stay
 * decoupled from the auth plumbing. */
export type SessionApi = (request: {
  url: string;
  method: "get" | "post";
  silence?: boolean;
}) => Promise<unknown>;

/** Typed read for the usage-limits snapshot (remaining per bucket). */
export async function fetchUsageLimits(
  api: SessionApi,
): Promise<Partial<Record<QuotaBucketName, number | null>>> {
  const response = (await api({
    url: ENDPOINT_USAGE_LIMITS,
    method: "get",
    silence: true,
  })) as {
    limits?: Partial<Record<QuotaBucketName, number | null>>;
  };
  return response?.limits ?? {};
}

/** A raw GET, logged by the caller; typed as unknown on purpose (the
 * explorer dumps these verbatim). */
export async function fetchRaw(
  api: SessionApi,
  url: string,
): Promise<Record<string, unknown>> {
  return (await api({ url, method: "get", silence: true })) as Record<
    string,
    unknown
  >;
}

/** Map the entitlements payload to our official-total tuple.
 * Names come from ENTITLEMENT_FOR_BUCKET — never re-spelled. Returns the
 * bucket quantities plus the bundle signature presence. */
export function extractOfficialTotals(
  entitlementLists: { Name: string; Quantity?: number }[][],
): {
  totals: Partial<Record<QuotaBucketName, number>>;
  hasOtherProducts: boolean;
  lumoEntryCount: number;
} {
  const flat = entitlementLists.flat();
  const totals: Partial<Record<QuotaBucketName, number>> = {};
  let lumoEntryCount = 0;
  for (const e of flat) {
    const bucket = QUOTA_BUCKETS.find(
      (b) => ENTITLEMENT_FOR_BUCKET[b] === e.Name,
    );
    if (bucket && typeof e.Quantity === "number") {
      totals[bucket] = e.Quantity;
      lumoEntryCount++;
    }
  }
  const hasOtherProducts = flat.some(
    (e) =>
      typeof e?.Name === "string" &&
      BUNDLE_SIGNATURE_ENTITLEMENTS.includes(e.Name),
  );
  return { totals, hasOtherProducts, lumoEntryCount };
}
