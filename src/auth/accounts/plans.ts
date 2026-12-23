/**
 * Central definitions for Lumo plan identities, quota bucket names,
 * upstream entitlement names and the Proton endpoints that carry them.
 * Nothing plan- or bucket-related is spelled twice elsewhere.
 *
 * Verified against the live plan catalog (payments/v6/plans/entitlements)
 * and the entitlements actually held by paid accounts
 * (core/v5/entitlements).
 */

import { UPSTREAM_WRITE_MARGIN } from "../../lumo-client/wire-constants.js";

// Plans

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

// Quota buckets

/** Quota buckets tracked per account. Order matters for display:
 * chat buckets first, the weekly image allowance last. */
export const QUOTA_BUCKETS = ["max", "lite", "images"] as const;

export type QuotaBucketName = (typeof QUOTA_BUCKETS)[number];

/** Chat buckets completion traffic bills against (QUOTA_BUCKETS minus the
 * weekly images allowance). SSOT for every "iterate the routable pools"
 * site — no ad-hoc ["max","lite"] literals anywhere. */
/** Chat buckets in display order: max first — it is the default model
 * tier and the one people look at first. */
export const MESSAGE_BUCKETS = [
  "max",
  "lite",
] as const satisfies readonly QuotaBucketName[];

export type MessageBucketName = (typeof MESSAGE_BUCKETS)[number];

// Upstream entitlement names (core/v5/entitlements)

/** Upstream entitlement → our bucket. The NAME encodes the reset window
 * (`daily` / `weekly`) — the payload carries no timestamps. */
export const ENTITLEMENT_FOR_BUCKET: Record<QuotaBucketName, string> = {
  lite: "lumo-lite-model-daily-messages",
  max: "lumo-max-model-daily-messages",
  images: "lumo-weekly-images",
};

// Reservation floors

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
 * True when a bucket sits close enough to its floor that its recovery
 * still counts as a fragile trickle (protect it while alternatives
 * exist): within floor + UPSTREAM_WRITE_MARGIN. Far-above-floor
 * "recovering" buckets are just full — they are not trickling back
 * from a wall.
 */
export function nearFloor(
  bucket: { remaining: number | null } | undefined | null,
  floor: number | undefined,
): boolean {
  if (!bucket || bucket.remaining === null) return false;
  const bar = typeof floor === "number" && floor > 0 ? floor : 0;
  return bucket.remaining <= bar + UPSTREAM_WRITE_MARGIN;
}

/**
 * May this bucket serve a write right now? Requires the reservation
 * floor PLUS Proton's post-wall margin (floors are hard floors; the
 * margin mirrors upstream keeping writes refused for roughly another
 * margin above the wall).
 */
export function isBucketUsableForWrites(
  bucket: { remaining: number | null } | undefined | null,
  floor: number | undefined,
): boolean {
  if (!bucket) return false;
  if (bucket.remaining === null) return false;
  const bar = typeof floor === "number" && floor > 0 ? floor : 0;
  return bucket.remaining > bar + UPSTREAM_WRITE_MARGIN;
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
 * Write gate WITHOUT the upstream post-wall margin: remaining must clear
 * the reservation floor and nothing else. Companion of
 * isAccountWritableNow for DELIBERATELY ADMITTED near-floor-trickle
 * candidates: the margin mirrors upstream refusing writes after a real
 * WALL, but a reservations floor is the box's own construct (quota kept
 * aside for other clients), not an upstream wall — a trickle candidate
 * inside (floor, floor + margin] can still write upstream even though it
 * sits below the usual floor + margin bar. The floor itself stays hard:
 * remaining <= floor never qualifies.
 */
export function isAccountWritableNowTrickle(
  limits: { max?: number | null; lite?: number | null },
  opts: { floors?: { max?: number; lite?: number } },
): boolean {
  for (const bucket of MESSAGE_BUCKETS) {
    const left = limits[bucket];
    if (left === null) return true; // explicitly no limit
    if (typeof left !== "number") continue;
    const bar =
      typeof opts.floors?.[bucket] === "number" && opts.floors![bucket]! > 0
        ? opts.floors![bucket]!
        : 0;
    if (left > bar) return true;
  }
  return false;
}

/**
 * Same shape as isAccountUsableNow, but the stricter WRITE gate: a bucket
 * qualifies only with floor + UPSTREAM_WRITE_MARGIN headroom (Proton
 * keeps refusing writes for a while after the wall even once remaining
 * climbs back). Used to commit switches; the looser "usable" check
 * feeds candidate marking.
 */
export function isAccountWritableNow(
  limits: { max?: number | null; lite?: number | null },
  opts: { floors?: { max?: number; lite?: number } },
): boolean {
  for (const bucket of MESSAGE_BUCKETS) {
    const left = limits[bucket];
    if (left === null) return true; // explicitly no limit
    if (
      typeof left === "number" &&
      isBucketUsableForWrites({ remaining: left }, opts.floors?.[bucket])
    ) {
      return true;
    }
  }
  return false;
}

/**
 * May this bucket SERVE a message right now (the per-bucket reading of
 * isAccountUsableNow's loop body): unlimited (null remaining) always
 * serves; finite remaining must clear the reservation floor and stand
 * clear of the resume lock. Either suffices — one check per pool.
 */
export function isBucketServableForBox(
  bucket: { remaining: number | null } | undefined | null,
  opts: { floor?: number; locked?: boolean },
): boolean {
  if (!bucket) return false;
  if (bucket.remaining === null) return true; // explicitly no limit
  return !opts.locked && !isBucketDepletedForBox(bucket, opts.floor);
}

/** Escalation bar for resume-locked buckets: a locked bucket with at
 * least this much absolute reserve qualifies in the escalation tier
 * (upstream's post-wall write margin — below it, writes still 429). */
export const RESUME_LOCK_MIN_RESERVE = UPSTREAM_WRITE_MARGIN;

/**
 * THE admission policy (SSOT) for whether a message bucket may serve
 * box traffic. Every lock/floor decision funnels here so account mode
 * and bucket mode behave IDENTICALLY — the only difference between
 * routing modes is WHO compares (a whole account in account mode, a
 * single bucket pool in bucket mode), never WHAT qualifies.
 *
 * Layers, evaluated in order:
 *  1. Floors are HARD in every mode and every tier — a bucket at or
 *     below its reservation floor never serves box traffic; no
 *     escalation overrides a reservation.
 *  2. Plain tier: a resume-locked bucket is refused (the hysteresis
 *     exists to stop flap-dipping right after a wall).
 *  3. Escalation tier (admitLocked): a locked bucket qualifies when it
 *     still carries a meaningful absolute reserve — the hysteresis
 *     guards against flap-dipping, not against ever working again.
 *     Callers clearing the lock on admission (clearMessageResumeLocks)
 *     complete the policy.
 */
export function isBucketAdmissible(
  bucket: { remaining: number | null } | undefined | null,
  opts: {
    floor?: number;
    locked?: boolean;
    /** Escalation tier: admit locked-with-reserve candidates. */
    admitLocked?: boolean;
    /** Emergency tier: admit buckets inside the floor margin window
     * (remaining < floor + margin). Default OFF — the window exists so
     * the reservation is not burned the moment it is reached. */
    admitNearFloor?: boolean;
  },
): boolean {
  if (!bucket) return false;
  if (bucket.remaining === null) return true; // explicitly no limit
  if (isBucketDepletedForBox(bucket, opts.floor)) return false;
  // Floor margin window: an unlocked-but-close bucket must not be
  // admitted either — the margin above the floor is RESERVE for other
  // clients, not serving headroom. Same absolute width as Proton's
  // post-wall hysteresis (UPSTREAM_WRITE_MARGIN via
  // RESUME_LOCK_MIN_RESERVE): a bucket at 0 locked behind a 30-margin
  // does not become usable at remaining=1, and a floor of 160 does not
  // serve at 161 — both need floor-margin + 30 worth of headroom first.
  if (
    typeof opts.floor === "number" &&
    opts.floor > 0 &&
    bucket.remaining < opts.floor + RESUME_LOCK_MIN_RESERVE &&
    !opts.admitNearFloor
  ) {
    return false;
  }
  if (!opts.locked) return true;
  if (!opts.admitLocked) return false;
  return bucket.remaining >= RESUME_LOCK_MIN_RESERVE;
}

/**
 * Escalation-round admission: shared by BOTH routing walks (account
 * mode attemptQuotaFailover, bucket mode wall route) so candidate
 * escalation behaves IDENTICALLY — only the scope differs (whole
 * account vs. one bucket pool). Rounds, AS IMPLEMENTED (matches the
 * body below — the header previously suggested the reverse order):
 *   0 — plain policy only (locked and trickle candidates refused);
 *   1 — adds locked-with-reserve candidates AND near-floor trickle
 *       recovering buckets (protected while an alternative existed;
 *       now they ARE the alternative);
 *   2+ — adds locked-WITHOUT-reserve candidates (the floor/writable
 *       gates still reject those in practice).
 * Near-floor trickle applies to the account walk only (it sees BOTH
 * message buckets); the bucket walk passes `nearFloorTrickle: false`.
 */
export function isCandidateAdmissibleInRound(opts: {
  round: number;
  locked: boolean;
  depleted: boolean;
  /** Trickle just above the floor (account walk: any message bucket). */
  nearFloorTrickle?: boolean;
  /** Locked candidate still carries >= RESUME_LOCK_MIN_RESERVE. */
  lockedWithReserve: boolean;
}): boolean {
  const { round, locked, depleted, nearFloorTrickle, lockedWithReserve } = opts;
  if (depleted) return false;
  if (locked) {
    if (lockedWithReserve) return round >= 1;
    return round >= 2;
  }
  if (nearFloorTrickle) return round >= 1;
  return true;
}

/** Any message bucket at/below its floor across the given account view?
 * MESSAGE_BUCKETS-loop form of the hand-spelled max||lite depleted pairs
 * (candidate dead-marking, recovered-account admission). */
export function anyMessageBucketDepletedFor(
  buckets:
    | {
        [b in MessageBucketName]?:
          { remaining: number | null } | undefined | null;
      }
    | null
    | undefined,
  floors: { [b in MessageBucketName]?: number } | undefined,
): boolean {
  if (!buckets) return false;
  return MESSAGE_BUCKETS.some((b) =>
    isBucketDepletedForBox(buckets[b], floors?.[b]),
  );
}

/** Any message bucket trickling back NEAR ITS FLOOR (refreshing AND close
 * to the floor)? Those are protected from interruption while an
 * alternative exists; far-above-floor recovering buckets are just full. */
export function anyMessageBucketNearFloorTrickle(
  buckets:
    | {
        [b in MessageBucketName]?:
          { remaining: number | null; refreshing?: boolean } | undefined | null;
      }
    | null
    | undefined,
  floors: { [b in MessageBucketName]?: number } | undefined,
): boolean {
  if (!buckets) return false;
  return MESSAGE_BUCKETS.some(
    (b) =>
      buckets[b]?.refreshing === true && nearFloor(buckets[b], floors?.[b]),
  );
}

/**
 * May this bucket RECEIVE a pointer or conversation binding (commit
 * gate): servable PLUS Proton's post-wall write margin — the
 * per-bucket reading of isAccountWritableNow/isBucketUsableForWrites.
 */
export function isBucketTargetableForBox(
  bucket: { remaining: number | null } | undefined | null,
  opts: { floor?: number },
): boolean {
  if (!bucket) return false;
  if (bucket.remaining === null) return true; // explicitly no limit
  return isBucketUsableForWrites(bucket, opts.floor);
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
    isLocked?: (bucket: MessageBucketName) => boolean;
    floors?: { max?: number; lite?: number };
    /** Skip the resume-lock veto (floors/depleted checks stay active).
     * For quota-failover locked-with-reserve candidates, admitted by the
     * walk from round 1 on (round 0 protects everything): a locked bucket
     * waiting for its resume target still carries real spendable quota,
     * and when nothing else is viable, using it beats sitting dead (the
     * lock guards against flap-dipping, not against ever working again).
     * The walk admits, the gate must forgive — without this, the
     * live-probe gate would silently re-veto every candidate the
     * escalating rounds deliberately admitted. Locked-WITHOUT-reserve
     * candidates only exist at round 2+, where the floor/writable checks
     * keep rejecting them regardless of allowLocked. */
    allowLocked?: boolean;
    /** Skip the floor-margin-window veto (floors/depleted checks stay
     * active). For quota-failover near-floor-trickle candidates, admitted
     * by the walk from round 1 on (round 0 protects them while an
     * alternative exists): the margin above the floor is RESERVE for
     * other clients, not serving headroom — but when nothing else is
     * viable the trickle IS the alternative, and the live-probe gate must
     * not re-veto exactly the candidate the round deliberately admitted.
     * The floor itself stays hard (remaining <= floor refuses). */
    admitNearFloor?: boolean;
  } = {},
): boolean {
  for (const bucket of MESSAGE_BUCKETS) {
    const left = limits[bucket];
    if (left === null) return true; // explicitly no limit
    // Per-bucket admission via the SSOT policy — the same layers as
    // the bucket-routing pre-flight and survivor pick (floor hard,
    // lock plain-refused, escalation tier admits locked-with-reserve).
    if (
      typeof left === "number" &&
      isBucketAdmissible(
        { remaining: left },
        {
          floor: opts.floors?.[bucket],
          locked: opts.isLocked?.(bucket) ?? false,
          admitLocked: opts.allowLocked === true,
          admitNearFloor: opts.admitNearFloor === true,
        },
      )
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

// Official plan matrix (per-bucket totals per plan)

/**
 * The largest plan whose per-plan total (via `extractor`) still fits
 * `value` (>=). Observed maxima / held quantities may sit AT the plan
 * size but never justify claiming a larger tier; anything smaller
 * would be a downgrade claim the data cannot support. `plans` are the
 * candidate plan names (excludes "free", which has no totals row).
 * Null when nothing fits.
 */
export function largestFittingPlan<P extends string>(
  value: number,
  plans: readonly P[],
  extractor: (plan: P) => number,
): P | null {
  const fitting = plans
    .filter((plan) => value >= extractor(plan))
    .sort((a, b) => extractor(b) - extractor(a));
  return fitting[0] ?? null;
}

/**
 * Base totals for the multiplier chain: Basic's (lumobasic2026) catalog
 * quantities, fetched ANONYMOUSLY (pre-login pricing data) from
 * payments/v6/plans/entitlements on 2026-12-17: lite/max/images =
 * 100/100/100. Both chat buckets scale identically up the tiers
 * (plus 200, ultra 1000 — confirmed in the same dump), so one base and
 * the multipliers below cover lite and max. Images do NOT follow the
 * chain (plus 150, ultra 200) and stay explicit in PLAN_BUCKET_TOTALS.
 *
 * FALLBACK ONLY: the runtime signature table is normally fed LIVE from
 * the plan catalog (see PLAN_CATALOG_TO_PLANNAME below and the
 * entitlements explorer) — these constants are what detection falls
 * back to before the first successful catalog fetch (cold start) or
 * when the catalog endpoint is unreachable. Re-dump when Proton
 * rescales, so detection never degrades silently further than this
 * snapshot. Separate live-limits observation (ai/v1/limits,
 * 2026-12-17): ultra/visionary lite reports ~2000 there while the
 * catalog grants 1000 — the catalog feed wins when live; this chain is
 * the offline fallback.
 */
export const PLAN_BASE_TOTALS: Record<QuotaBucketName, number> = {
  lite: 100,
  max: 100,
  images: 100,
};

/** Marketing multipliers per tier: plus = 2× basic, ultra = plus × 5.
 * Visionary inherits Ultra's totals (only API credits differ — see
 * LUMO_MONTHLY_API_CREDIT in the upstream lumo-limits reference). */
const PLUS_MULTIPLIER = 2;
const ULTRA_OF_PLUS_MULTIPLIER = 5;
const PLAN_MULTIPLIERS: Record<Exclude<PlanName, "free">, number> = {
  basic: 1,
  plus: PLUS_MULTIPLIER,
  ultra: PLUS_MULTIPLIER * ULTRA_OF_PLUS_MULTIPLIER,
  visionary: PLUS_MULTIPLIER * ULTRA_OF_PLUS_MULTIPLIER,
};

/** Derived static fallback matrix: tier totals = base × multiplier.
 * Spelled via the multipliers ONCE here — never re-list the products. */
export const PLAN_BUCKET_TOTALS: Record<
  Exclude<PlanName, "free">,
  Record<QuotaBucketName, number>
> = Object.fromEntries(
  (Object.keys(PLAN_MULTIPLIERS) as Exclude<PlanName, "free">[]).map((tier) => [
    tier,
    {
      lite: PLAN_BASE_TOTALS.lite * PLAN_MULTIPLIERS[tier],
      max: PLAN_BASE_TOTALS.max * PLAN_MULTIPLIERS[tier],
      images:
        // Images do NOT follow the chat-multiplier chain — explicit
        // catalog observations (anonymous payments/v6/plans/entitlements
        // dump, 2026-12-17): basic 100, plus (lumo2024) 150, ultra/
        // visionary 200.
        tier === "basic" ? 100 : tier === "plus" ? 150 : 200,
    } as Record<QuotaBucketName, number>,
  ]),
) as Record<Exclude<PlanName, "free">, Record<QuotaBucketName, number>>;

// Live plan catalog (payments/v6/plans/entitlements)

/** Upstream catalog plan names (packages/shared/lib/payments/constants
 * PLANS enum, verified 2026-12-17) → our marketing tier names. The NAMES
 * are stable identifiers Proton ships in code; the QUANTITIES come live
 * from the catalog endpoint, so a rescale flows through without a code
 * change. lumoultra2026 and visionary2022 share identical chat buckets
 * — the bundle signature (hasOtherProducts) separates them, exactly as
 * before. */
export const PLAN_CATALOG_TO_PLANNAME: Record<
  string,
  Exclude<PlanName, "free">
> = {
  lumobasic2026: "basic",
  lumo2024: "plus",
  lumoultra2026: "ultra",
  visionary2022: "visionary",
};

/** One plan's row in the live catalog: upstream
 * EntitlementCatalogPlan { Name, Entitlements: [{Name, Type, Quantity}] }
 * (packages/payments/core/entitlements/interface.ts). */
export interface CatalogPlanRow {
  Name: string;
  Entitlements?: { Name: string; Quantity?: number }[];
}

/** Parse the raw catalog payload into the per-tier bucket totals.
 * Returns only rows for tiers we can name (PLAN_CATALOG_TO_PLANNAME);
 * unknown plans (business, new tiers) are ignored rather than guessed. */
export function extractCatalogTotals(catalog: {
  Plans?: CatalogPlanRow[];
  Addons?: CatalogPlanRow[];
}): Partial<
  Record<Exclude<PlanName, "free">, Partial<Record<QuotaBucketName, number>>>
> {
  const out: Partial<
    Record<Exclude<PlanName, "free">, Partial<Record<QuotaBucketName, number>>>
  > = {};
  const rows: CatalogPlanRow[] = [
    ...(catalog.Plans ?? []),
    ...(catalog.Addons ?? []),
  ];
  for (const row of rows) {
    const tier = PLAN_CATALOG_TO_PLANNAME[row.Name] as
      Exclude<PlanName, "free"> | undefined;
    if (!tier) continue;
    const buckets: Partial<Record<QuotaBucketName, number>> = {};
    for (const e of row.Entitlements ?? []) {
      const bucket = QUOTA_BUCKETS.find(
        (b) => ENTITLEMENT_FOR_BUCKET[b] === e.Name,
      );
      if (bucket && typeof e.Quantity === "number")
        buckets[bucket] = e.Quantity;
    }
    out[tier] = buckets;
  }
  return out;
}

// Proton endpoints (all read-only GETs, upstream parity)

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

// Session-scoped API helpers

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
