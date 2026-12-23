/**
 * Bucket-routing engine (routing: "bucket"): the per-bucket survivor pick
 * and the request-path resolution point. Pure helpers extracted from
 * APIServer so the routing policy wiring lives apart from the server
 * class; the server keeps thin forwarding methods for its tests.
 */

import type { Application } from "../../app/index.js";
import { getMultiAccountConfigSafe } from "../../app/multi-account-guards.js";
import { logger } from "../../app/logger.js";
import { getMetrics } from "../../app/metrics.js";
import type { AccountMeta } from "../../auth/accounts/index.js";
import { isDeadAccount } from "../../auth/accounts/index.js";
import type { QuotaTracker } from "../../auth/accounts/quota-tracker.js";
import {
  bucketForModelTier,
  isBucketAdmissible,
  isBucketServableForBox,
  isCandidateAdmissibleInRound,
  RESUME_LOCK_MIN_RESERVE,
  MESSAGE_BUCKETS,
  type MessageBucketName,
  type QuotaBucketName,
} from "../../auth/accounts/plans.js";
import type { AccountSessionPool } from "../../auth/accounts/session-pool.js";
import { displayServingMap, resolveServingAccount } from "../../auth/accounts/serving.js";
import {
  bindConversation,
  lookupBinding,
  migrateBinding,
} from "../../conversations/affinity.js";
import type { LumoClient } from "../../lumo-client/index.js";
import { pacerLaneKey } from "../../lumo-client/pacer.js";
import type { RequestAccountResolution } from "../types.js";

export interface BucketSurvivorOptions {
  excludeId: string | null;
  bucket: QuotaBucketName;
  round: number;
  /** Balanced drain only: when > 0, prefer the primary account
   * over the strict-remaining leader if its remaining is within
   * this many messages of the top. 0/off elsewhere. */
  preferPrimaryWithin?: number;
}

/**
 * The SSOT bucket-survivor pick (both consumers: the wall-route migration
 * and the pre-flight gate's wall-lookahead): the fittest admissible holder
 * for this bucket — round 0 admits plain survivors, round 2-equivalent
 * adds the locked-with-reserve tier (shared round policy, plans.ts).
 * Sorted by remaining, best first; preferPrimaryWithin re-sorts the
 * primary to the top when it is within that window of the leader
 * (balanced drain only).
 */
export function pickBucketSurvivor(
  accounts: AccountMeta[],
  tracker: QuotaTracker | null,
  opts: BucketSurvivorOptions,
): AccountMeta | undefined {
  const pool = accounts
    .filter((a) => a.id !== opts.excludeId && a.failover !== false)
    .filter((a) => !isDeadAccount(a))
    .filter((a) => {
      const snap = tracker?.snapshot(a.id)?.buckets[opts.bucket] ?? null;
      const locked = Boolean(tracker?.isBucketLocked(a.id, opts.bucket));
      // Escalation tiers must reach the lock decision: admission
      // WITHOUT admitLocked re-vetoed every locked candidate in
      // round 2. Floors stay hard in every tier; the lock alone is
      // the round policy's call (round >= 2 admits
      // locked-with-reserve).
      return (
        isBucketAdmissible(snap, {
          floor: a.floors?.[opts.bucket],
          locked,
          admitLocked: opts.round >= 2,
        }) &&
        isCandidateAdmissibleInRound({
          round: opts.round,
          locked,
          depleted: !snap || (snap.remaining ?? 0) <= 0,
          lockedWithReserve:
            locked && (snap?.remaining ?? 0) >= RESUME_LOCK_MIN_RESERVE,
        })
      );
    })
    .sort(
      (x, y) =>
        (tracker?.snapshot(y.id)?.buckets[opts.bucket]?.remaining ?? -1) -
        (tracker?.snapshot(x.id)?.buckets[opts.bucket]?.remaining ?? -1),
    );
  // Balanced-drain flavor: with preferPrimaryWithin > 0 the PRIMARY
  // wins outright whenever it sits no more than that many messages
  // below the TOP NON-PRIMARY (or below `reference`, typically the
  // bucket holder, when no other competitor exists) — "leaders in
  // the same range" route home instead of handing the pool between
  // near-equal secondaries (LU 1800 vs SE 1801 vs RA 1799 → RA).
  // Outside the window: strict-remaining order, unchanged.
  const remOf = (a: AccountMeta) =>
    tracker?.snapshot(a.id)?.buckets[opts.bucket]?.remaining ?? -1;
  const primary = pool.find((a) => a.primary === true);
  if (primary && opts.preferPrimaryWithin) {
    const topOther = pool
      .filter((a) => a.primary !== true)
      .reduce((m, a) => Math.max(m, remOf(a)), -Infinity);
    if (remOf(primary) >= topOther - opts.preferPrimaryWithin) return primary;
  }
  return pool[0];
}

export interface BucketRouteContext {
  app: Application;
  sessionPool: () => AccountSessionPool;
}

/**
 * Resolution point #1 (bucket routing): which account and client serve
 * THIS tier for THIS conversation? Affinity first — a bound conversation
 * never alternates accounts, even after pointer moves — then the bucket
 * pointer. First contact records the binding. Returns null under account
 * routing and single-account mode (the booted client is the answer there).
 */
export async function resolveRequestAccount(
  ctx: BucketRouteContext,
  tier: string,
  conversationId: string | null | undefined,
): Promise<RequestAccountResolution | null> {
  const { app } = ctx;
  const config = getMultiAccountConfigSafe();
  if (!config?.enabled || config.routing !== "bucket") return null;
  try {
    const bucket = bucketForModelTier(tier) as QuotaBucketName;
    const state = await app.getServingState();
    const store = app.getAccountStore();
    // Dead accounts (vault/session unusable) never route, never hold a
    // pointer and never count as a survivor.
    const accounts = await store.listAlive();
    const validIds = new Set(accounts.map((a) => a.id));

    // Affinity wins over pointers: the recorded slot survives
    // failovers on OTHER pools. A binding to a removed account
    // degrades to the pointer (lazy validation). A bound slot that
    // WALLED migrates once — the wall is the only migration trigger,
    // never a mere pointer move.
    const binding = lookupBinding(conversationId);
    const tracker = app.getQuotaTracker();
    let accountId =
      binding && validIds.has(binding[bucket])
        ? binding[bucket]
        : resolveServingAccount("bucket", bucket, state);
    // A pointer/binding to a dead account is invalid (dead accounts are
    // not in validIds): resolve it to a live survivor first.
    if (!accountId || !validIds.has(accountId)) {
      const pick = (round: number) =>
        pickBucketSurvivor(accounts, tracker ?? null, {
          excludeId: null,
          bucket,
          round,
        });
      const survivor = pick(0) ?? pick(2);
      if (survivor) {
        accountId = survivor.id;
        try {
          await store.activateServing(bucket, survivor.id);
        } catch {
          // best-effort convergence: serving continues regardless
        }
      }
    }

    // Sync the manifest pointer with the account that ACTUALLY
    // serves this request. Routing reality is binding-first, and the
    // persisted serving map never learns about bindings; without
    // this sync every UI surface (gallery, /v1/stats) collapses to
    // the derived activeId default. The migration commit above
    // already writes survivors explicitly; this catch-up covers the
    // binding-held case so derived state converges to served state.
    if (
      accountId &&
      state.serving[bucket] !== accountId &&
      validIds.has(accountId)
    ) {
      try {
        await store.activateServing(bucket, accountId);
      } catch {
        // best-effort convergence: serving continues regardless
      }
    }

    // Walled-check helper driven by the SSOT admission policy — the same
    // call the pre-flight gate uses — so the wall trigger fires on
    // exactly the states the pre-flight would refuse (floor-exhausted,
    // inside the floor margin window, or resume-locked). The
    // servable-based wall is not used here: it ignores the margin
    // window, so a near-floor holder would keep serving although the
    // pre-flight promised migration.
    const isWalled = (id: string, b: QuotaBucketName): boolean => {
      const meta = accounts.find((a) => a.id === id);
      // Not in the alive roster (removed or dead): never admissible.
      if (!meta) return true;
      const snap = tracker?.snapshot(id);
      return !isBucketAdmissible(snap?.buckets[b] ?? null, {
        floor: meta?.floors?.[b],
        locked: Boolean(tracker?.isBucketLocked(id, b)),
      });
    };

    if (accountId && validIds.has(accountId) && isWalled(accountId, bucket)) {
      // The pool's current holder is walled: pick the fittest
      // survivor for THIS bucket (mirror of the account-mode
      // failover walk, restricted to the bucket) and migrate the
      // binding — pointers move too so stateless traffic follows.
      //
      // Escalation via the shared round policy (plans.ts SSOT —
      // identical semantics in account mode): round 0 admits plain
      // survivors, round 2-equivalent adds the locked-with-reserve
      // tier (there is no near-floor trickle distinction per single
      // pool — the trickle flag applies to the account walk only).
      // Their locks are cleared at the commit below (the lock-first
      // floor wall would otherwise bounce the very next request away:
      // the stranding ping-pong).
      const pickSurvivor = (round: number) =>
        pickBucketSurvivor(accounts, tracker ?? null, {
          excludeId: accountId,
          bucket,
          round,
        });
      const survivor = pickSurvivor(0) ?? pickSurvivor(2);
      const from = accountId;
      if (survivor) {
        if (
          conversationId &&
          bucket !== "images" &&
          !tracker?.isBucketLocked(survivor.id, bucket)
        ) {
          migrateBinding(conversationId, bucket, survivor.id);
        }
        // Admitted a locked-with-reserve candidate: disarm the
        // stale hysteresis so the lock-first serving wall does not
        // 429 the very next request back off this account. The clear
        // is itself a no-op when no message lock is armed.
        tracker?.clearMessageResumeLocks(survivor.id);
        await store.activateServing(bucket, survivor.id);
        accountId = survivor.id;
        getMetrics()?.accountFailoversTotal.inc({
          from,
          to: survivor.id,
          reason: `bucket-wall-${bucket}`,
        });
        logger.info(
          { bucket, from: binding?.[bucket], to: survivor.id },
          "Per-tier routing: bucket walled, serving pointer moved",
        );
      }
    }

    // Never-strand override for the conservative auto/max mapping:
    // max walled on EVERY account while lite is servable somewhere
    // routes to lite instead of 429 (the mapping exists to avoid
    // stranding quota, not to enforce it).
    if (bucket === "max" && accountId) {
      const walledEverywhere = accounts.every(
        (a) => !validIds.has(a.id) || isWalled(a.id, "max"),
      );
      if (walledEverywhere) {
        const liteFallback = accounts.find((a) =>
          isBucketServableForBox(
            tracker?.snapshot(a.id)?.buckets.lite ?? null,
            {
              floor: a.floors?.lite,
              locked: Boolean(tracker?.isBucketLocked(a.id, "lite")),
            },
          ),
        );
        if (liteFallback) accountId = liteFallback.id;
      }
    }

    if (!accountId || !validIds.has(accountId)) return null;

    // Home account rides the booted client (its session is live and
    // the conversation store/skills stay account-granular).
    const activeId = app.getActiveAccountId();
    let client: LumoClient | null;
    if (accountId === activeId) {
      client = app.getLumoClient();
    } else {
      client = await ctx.sessionPool().clientFor(accountId);
    }
    if (!client) return null;

    // Disarm the resume hysteresis when this bucket SERVES on the
    // escalated account — not only on survivor MIGRATION. Without
    // this, a locked-but-admitted holder that stays the best option
    // (everyone else floor-depleted/failed-over-off) serves forever
    // with the lock armed: the UI keeps showing "unlocks at 400"
    // while real max traffic flows, and the account walk still
    // treats the bucket as dead. The escalation decision IS the
    // proof the hysteresis is spent; serving on it completes the
    // policy (mirror of the survivor-commit clear at the wall route).
    tracker?.clearMessageResumeLocks(accountId);

    // Record the binding on first contact for every message pool.
    if (conversationId) {
      // Re-read AFTER the possible activateServing above: the survivor
      // migration moved this bucket's pointer, and the cross-bucket
      // slots must reflect post-migration reality, not the pre-walk
      // snapshot.
      const freshState = await app.getServingState();
      const slots = {} as Record<MessageBucketName, string>;
      for (const b of MESSAGE_BUCKETS) {
        const effId = b === bucket ? accountId : null;
        slots[b] =
          effId ??
          resolveServingAccount("bucket", b, freshState) ??
          accountId;
      }
      bindConversation(conversationId, slots);
    }

    return {
      accountId,
      client,
      pacerLane: pacerLaneKey("bucket", accountId),
    };
  } catch (error) {
    logger.warn({ error, tier }, "Per-tier routing resolution failed");
    return null;
  }
}

/** Display serving-map hook shared by the auth and stats routers:
 * account-mode = active everywhere, bucket-mode = pointer ?? active. */
export function servingDisplayState(app: Application): () => Promise<{
  serving: ReturnType<typeof displayServingMap>;
  activeId: string | null;
}> {
  return async () => {
    const state = await app.getServingState();
    const config = getMultiAccountConfigSafe();
    return {
      serving: displayServingMap(
        config?.enabled ? config.routing : undefined,
        state,
      ),
      activeId: state.activeId,
    };
  };
}
