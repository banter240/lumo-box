/**
 * Quota tracking per account. Any completion is a full quota sensor: the
 * usage chunk reports remaining for ALL buckets regardless of which tier
 * served. Jobs: persist last-seen buckets (roster UI + ETA) and learn
 * recovery windows empirically. Until a depletion->recovery cycle has
 * been observed, the ETA assumes Proton's daily/weekly window (marked
 * learned:false — the reset anchor is not disclosed upstream).
 */

import { dirname, join } from "path";
import { logger } from "../../app/logger.js";
import { readJsonFile, writeJsonFileAtomic } from "../../app/json-file.js";
import type { AccountStorePaths } from "./store.js";
import {
  BUNDLE_SIGNATURE_ENTITLEMENTS,
  ENTITLEMENT_FOR_BUCKET,
  largestFittingPlan,
  MESSAGE_BUCKETS,
  PLAN_BUCKET_TOTALS,
  PLAN_NAMES,
  QUOTA_BUCKETS,
  SINGLE_ACCOUNT_LEDGER_ID,
  type PlanName,
  type QuotaBucketName,
} from "./plans.js";

export type { PlanName, QuotaBucketName, MessageBucketName } from "./plans.js";

export interface QuotaBucketState {
  /** Last observed remaining count. */
  remaining: number | null;
  /** epoch ms of the last observation (any value, including null-remaining). */
  updatedAt: number;
  /** epoch ms when we FIRST observed this bucket at/near zero. */
  depletedAt: number | null;
  /** epoch ms when a non-zero value was observed after a depletion. */
  recoveredAt: number | null;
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
  /** Floor the lock armed with; kept so a later-learned officialTotal
   * can recompute resumeTarget (absent in pre-existing ledgers). */
  resumeFloor?: number;
  /** Resume percent the lock armed with (multiAccount.resumeXPercent);
   * same recompute purpose. Absent in pre-existing ledgers. */
  resumePercent?: number;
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
  /** Epoch ms of the last SUCCESSFUL probe/completion for this account;
   * the shared stamp for all buckets (they come from one GET). 0 while
   * the account was never observed. This is the "is the card live?"
   * signal — `updatedAt` per bucket says when VALUES changed,
   * checkedAt says when we last HEARD from the account at all. */
  checkedAt?: number;
  /** Last failure reason when the most recent contact attempt errored
   * (e.g. 401 Invalid access token); cleared on the next success. A
   * frozen-looking card with a fresh checkedAt and a checkError makes
   * the "stale probe" state diagnosable from the UI. */
  checkError?: string | null;
  /** Epoch ms of the most recent FAILED contact attempt (when
   * checkError was set); lets the UI show WHEN the last try happened,
   * not just that it failed. Cleared together with checkError. */
  checkErrorAt?: number;
}

export interface QuotaLedger {
  accounts: Record<string, AccountQuotaState>;
}

/** One bucket as rendered by QuotaTracker.snapshot() — the SSOT view
 * type every API surface (auth roster, design gallery, stats) consumes
 * via hook interfaces. Route modules reference this instead of
 * re-declaring the shape; structural typing keeps looser test fixtures
 * assignable. */
export interface TrackerBucketView {
  remaining: number | null;
  updatedAt: number;
  maxObserved: number;
  /** Official Proton entitlement total for this bucket, when the
   * entitlements explorer has fed it; null otherwise. */
  officialTotal: number | null;
  /** remaining/denominator*100 rounded; null when unknowable. */
  percent: number | null;
  /** Denominator actually used (official total or learned high-water
   * mark — whichever is greater). */
  denominator: number | null;
  /** Plan label inferred from the learned high-water mark; null while
   * nothing fits (mid-window). */
  plan: PlanName | null;
  /** Epoch ms when the resume-lock armed; null when unlocked. */
  lockedAt: number | null;
  /** Remaining count that releases the lock; null when unlocked. */
  resumeTarget: number | null;
  /** True when the last observation showed remaining rising — quota
   * is trickling back; failover deprioritizes this bucket. */
  refreshing: boolean;
  /** True when upstream reports this bucket without a limit (null
   * remaining — business plans). */
  unlimited: boolean;
}

/** Whole-account view as rendered by QuotaTracker.snapshot() — SSOT
 * companion to TrackerBucketView (see there). */
export interface TrackerSnapshotView {
  /** Epoch ms of the last SUCCESSFUL contact (probe/completion); 0
   * when never observed. All buckets share one GET, so this is an
   * account-level stamp — the card renders "stale"/age from it. */
  checkedAt: number;
  /** Last contact failure reason; cleared on the next success. */
  checkError: string | null;
  /** Epoch ms of the most recent FAILED contact attempt; 0 unknown. */
  checkErrorAt: number;
  buckets: Record<QuotaBucketName, TrackerBucketView>;
}

const EMPTY_BUCKET = (): QuotaBucketState => ({
  remaining: null,
  updatedAt: 0,
  depletedAt: null,
  recoveredAt: null,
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

/** A bucket counts as depleted when remaining is at or below this. */
const DEPLETED_THRESHOLD = 0;

/** Resume percent used when the caller passes none (single-account mode
 * has no multiAccount config block): conservative unlock just above the
 * floor rather than locking the bucket forever. */
const RESUME_PERCENT_FALLBACK = 1;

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
      // Tolerant read: drop unknown shapes rather than crash the box.
      const raw = readJsonFile<QuotaLedger | null>(this.filePath, null);
      if (raw && typeof raw === "object" && raw.accounts) {
        this.ledger = raw;
        for (const state of Object.values(this.ledger.accounts)) {
          for (const bucket of Object.values(state?.buckets ?? {})) {
            // Old ledgers predate the observedCycleMs removal: drop the
            // stale field so persisted shapes stay canonical.
            if ("observedCycleMs" in bucket) {
              delete bucket.observedCycleMs;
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
    } catch (error) {
      logger.warn({ error }, "Quota ledger unreadable; starting fresh");
      this.ledger = { accounts: {} };
    }
  }

  private persist(): void {
    try {
      writeJsonFileAtomic(this.filePath, this.ledger);
    } catch (error) {
      // Quota display is a convenience; never fail a completion over it.
      logger.warn({ error }, "Quota ledger write failed");
    }
  }

  /**
   * Drop ONE account's ledger entry entirely (explicit account removal).
   * Missing/never-seen ids are a silent no-op — removal must never fail
   * over bookkeeping. Caller-side concern: the tracker cannot check the
   * manifest (layer separation), so the caller decides whether the id
   * belongs to a real account.
   */
  removeAccount(accountId: string): void {
    this.ensureLoaded();
    if (this.ledger.accounts[accountId] === undefined) return;
    delete this.ledger.accounts[accountId];
    this.persist();
  }

  /**
   * Ledger sweep: drop every entry that has no counterpart in `knownIds`
   * (manifest roster). Idempotent and cheap (runs at boot/load); the
   * reserved single-account pseudo-id (`active-single`) is NEVER swept —
   * it is a legitimate ledger key without a manifest entry by design.
   * Returns the dropped ids for logging.
   */
  sweepOrphans(knownIds: Iterable<string>): string[] {
    this.ensureLoaded();
    const known = new Set<string>(knownIds);
    known.add(SINGLE_ACCOUNT_LEDGER_ID);
    const dropped: string[] = [];
    for (const id of Object.keys(this.ledger.accounts)) {
      if (!known.has(id)) {
        delete this.ledger.accounts[id];
        dropped.push(id);
      }
    }
    if (dropped.length) this.persist();
    return dropped;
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
    // Contact stamp: this observation proves the account's tokens work
    // and its values are real. Cleared error + bumped BEFORE the bucket
    // loop so even an empty-limits payload counts as a healthy contact.
    account.checkedAt = now;
    account.checkError = null;
    account.checkErrorAt = 0;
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
        bucket.resumeFloor = floor;
        bucket.resumePercent = pct;
        bucket.resumeTarget = this.computeResumeTarget(bucket, floor, pct);
        logger.info(
          { remaining, floor, resumeTarget: bucket.resumeTarget },
          "Quota bucket resume-locked",
        );
      }
      return;
    }
    // A lock armed before the official total (or floor/percent) was known
    // must follow the better data once it arrives: recompute the target
    // from the CURRENT total instead of freezing a stale floor+1 guess
    // (the "0 · unlocks at 1" on a Visionary account bug).
    if (options.floor !== undefined) bucket.resumeFloor = floor;
    if (options.resumePercent !== undefined) bucket.resumePercent = pct;
    const target = this.computeResumeTarget(
      bucket,
      bucket.resumeFloor ?? floor,
      bucket.resumePercent ?? pct,
    );
    if (target !== bucket.resumeTarget) bucket.resumeTarget = target;
    if (remaining >= target) {
      logger.info(
        { remaining, target, lockedMs: now - (bucket.lockedAt ?? now) },
        "Quota bucket resume-unlocked",
      );
      bucket.lockedAt = null;
      bucket.resumeTarget = null;
    }
  }

  /** Resume target for a bucket from the best CURRENT knowledge: the
   * official total (exact) beats the observed high-water mark; with
   * neither, unlock just above the floor. */
  private computeResumeTarget(
    bucket: QuotaBucketState,
    floor: number,
    pct: number,
  ): number {
    const total =
      bucket.officialTotal ??
      (bucket.maxObserved > floor ? bucket.maxObserved : null);
    return total !== null
      ? Math.min(Math.ceil((pct / 100) * total), Math.max(total, floor))
      : floor + 1;
  }

  /** True while a resume-lock stands on this bucket (between floor and
   * resumeTarget) — the box must treat it as depleted even though
   * remaining > 0. */
  isBucketLocked(accountId: string, bucket: QuotaBucketName): boolean {
    this.ensureLoaded();
    const b = this.ledger.accounts[accountId]?.buckets[bucket];
    return Boolean(b && b.lockedAt !== null);
  }

  /** Clear the resume locks on the MESSAGE buckets (max + lite) at
   * commit time of the failover escalation: when the walk deliberately
   * switches onto a locked-with-reserve account (round admitted it, gate
   * accepted it), the hysteresis has served its purpose. Left armed,
   * the serving path's lock-first floor check (checkQuotaFloor) walls
   * the very next request and fails over away again — the ping-pong
   * loop this fix exists for. Floors stay active; a real
   * floor hit later re-arms the lock normally. */
  clearMessageResumeLocks(accountId: string): void {
    this.ensureLoaded();
    const account = this.ledger.accounts[accountId];
    if (!account) return;
    let changed = false;
    for (const name of MESSAGE_BUCKETS) {
      const b = account.buckets[name];
      if (b.lockedAt !== null || b.resumeTarget !== null) {
        b.lockedAt = null;
        b.resumeTarget = null;
        changed = true;
      }
    }
    if (changed) this.persist();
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

  /** Record a FAILED contact attempt (probe/completion error) without
   * touching the bucket values — they are simply not known right now.
   * The card keeps its last real values but shows the error + age, so a
   * "frozen" account is visibly broken instead of silently stale. */
  /** Stamp the most recent FAILED contact attempt: reason + when. The
   * card shows the error with the attempt time; the next success clears
   * both (see observe). */
  markCheckFailed(accountId: string, reason: string): void {
    this.ensureLoaded();
    const account = (this.ledger.accounts[accountId] ??= EMPTY_ACCOUNT());
    account.checkError = reason.slice(0, 200);
    account.checkErrorAt = Date.now();
    this.persist();
  }

  /** Clear a stale failed-contact stamp after a fresh sign-in/re-login
   * proved the account works again. Buckets stay untouched — the next
   * probe re-observes them. Returns true when something was cleared. */
  clearCheckFailed(accountId: string): boolean {
    return this.mutate(
      () => {
        const account = this.ledger.accounts[accountId];
        if (!account || (!account.checkError && !account.checkErrorAt)) {
          return false;
        }
        account.checkError = null;
        account.checkErrorAt = 0;
        return true;
      },
      { persist: (changed) => changed },
    );
  }

  /** Last healthy contact (epoch ms); 0 when the account was never
   * successfully observed. */
  lastCheckedAt(accountId: string): number {
    this.ensureLoaded();
    return this.ledger.accounts[accountId]?.checkedAt ?? 0;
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
      // A lock armed before this total arrived keeps its stale guess
      // (floor+1): recompute the unlock target from the official total.
      // Only when the arming percent is known (pre-heal legacy ledgers
      // recompute on their next observation, which carries the config).
      if (bucket.lockedAt !== null && bucket.resumePercent !== undefined) {
        const target = this.computeResumeTarget(
          bucket,
          bucket.resumeFloor ?? 0,
          bucket.resumePercent,
        );
        if (target !== bucket.resumeTarget) {
          bucket.resumeTarget = target;
          changed = true;
        }
      }
    }
    if (changed) this.persist();
  }

  private static emptyBucketView(): TrackerBucketView {
    return {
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
    };
  }

  private emptyBucketsView(): TrackerSnapshotView["buckets"] {
    const out = {} as TrackerSnapshotView["buckets"];
    for (const name of QUOTA_BUCKETS) {
      out[name] = QuotaTracker.emptyBucketView();
    }
    return out;
  }

  snapshot(accountId: string): TrackerSnapshotView {
    this.ensureLoaded();
    const account = this.ledger.accounts[accountId];
    if (!account) {
      // Never observed: pristine empty view per bucket (QUOTA_BUCKETS
      // driven), account-level contact fields at their zero/null
      // "never heard from" values.
      return {
        checkedAt: 0,
        checkError: null,
        checkErrorAt: 0,
        buckets: this.emptyBucketsView(),
      };
    }
    const out = {} as TrackerSnapshotView["buckets"];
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
          b.remaining !== null && b.officialTotal !== null
            ? Math.round((b.remaining / b.officialTotal) * 100)
            : null,
        denominator:
          b.officialTotal ?? (b.maxObserved > 0 ? b.maxObserved : null),
        plan,
        lockedAt: b.lockedAt,
        resumeTarget: b.resumeTarget,
        refreshing: b.refreshingAt !== null,
        unlimited: b.unlimited,
      };
    }
    return {
      checkedAt: account.checkedAt ?? 0,
      checkError: account.checkError ?? null,
      checkErrorAt: account.checkErrorAt ?? 0,
      buckets: out,
    };
  }
}
