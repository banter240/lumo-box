/**
 * Per-tier serving pointers (auth.multiAccount.routing: "bucket").
 * Pure state algebra over the manifest — every pointer read and mutation
 * flows through here; callers never touch the serving map inline.
 *
 * Mode "account" collapses to the classic single-active lookup: the
 * resolver ignores the bucket and returns activeId, so no call site needs
 * a mode branch of its own.
 */

import { QUOTA_BUCKETS, type QuotaBucketName } from "./plans.js";

export type RoutingMode = "account" | "bucket";

/** Serving account per quota bucket, QUOTA_BUCKETS-complete. */
export type ServingMap = Record<QuotaBucketName, string | null>;

/**
 * All buckets serve from one id — the manifest-derivation AND the
 * account-mode invariant, one function.
 */
export function servingFromActive(activeId: string | null): ServingMap {
  const map = {} as ServingMap;
  for (const bucket of QUOTA_BUCKETS) map[bucket] = activeId;
  return map;
}

/**
 * Normalize a manifest's optional `serving` key into a full map.
 * Absent or partial ⇒ derive from activeId (account semantics).
 */
export function resolveServingMap(
  serving: Partial<Record<QuotaBucketName, string>> | undefined,
  activeId: string | null,
): ServingMap {
  const map = servingFromActive(activeId);
  if (serving) {
    for (const bucket of QUOTA_BUCKETS) {
      const id = serving[bucket];
      if (typeof id === "string") map[bucket] = id;
    }
  }
  return map;
}

/**
 * The /auth gallery and /v1/stats display map: account mode shows the
 * active account on every bucket (derived, no routing branch); bucket
 * mode shows the resolved per-bucket pointers. `routing` undefined means
 * multi-account is off — the display map must then collapse to
 * active-everywhere even if a stale manifest still carries serving keys.
 */
export function displayServingMap(
  routing: RoutingMode | undefined,
  state: { serving: ServingMap; activeId: string | null },
): ServingMap {
  if (routing !== "bucket") return servingFromActive(state.activeId);
  const map = servingFromActive(state.activeId);
  for (const bucket of QUOTA_BUCKETS) {
    map[bucket] = state.serving[bucket] ?? state.activeId;
  }
  return map;
}

/**
 * THE resolution point: (routing, bucket, state) → serving account id.
 * routing:"account" → activeId (bucket ignored) — today's lookup.
 * routing:"bucket"  → serving[bucket] ?? activeId.
 * images aliases max in v1: image ROUTING stays home-only; the alias
 * affects only POINTER displays (a "who serves images" read answers
 * the max holder until a real images pointer exists — see
 * docs/models.md).
 */
export function resolveServingAccount(
  routing: RoutingMode,
  bucket: QuotaBucketName,
  state: { serving: ServingMap; activeId: string | null },
): string | null {
  if (routing === "account") return state.activeId;
  const effBucket: QuotaBucketName = bucket === "images" ? "max" : bucket;
  return state.serving[effBucket] ?? state.activeId;
}

/** Is bucket b served by account X? Composed from the resolver — never
 * spelled inline at veto/failback sites. */
export function isBucketServedBy(
  routing: RoutingMode,
  bucket: QuotaBucketName,
  accountId: string,
  state: { serving: ServingMap; activeId: string | null },
): boolean {
  return resolveServingAccount(routing, bucket, state) === accountId;
}

/**
 * Pure reducer for every pointer mutation. account-mode: writes ALL
 * QUOTA_BUCKETS keys (invariant: all-equal — the whole account serves).
 * bucket-mode: writes the one key. Returns the new state; persistence
 * is the caller's job via writeManifest.
 */
export function moveServingPointer(
  routing: RoutingMode,
  bucket: QuotaBucketName,
  target: string | null,
  state: { serving: ServingMap; activeId: string | null },
): { serving: ServingMap; activeId: string | null } {
  const serving = { ...state.serving };
  if (routing === "account") {
    for (const b of QUOTA_BUCKETS) serving[b] = target;
    return { serving, activeId: target };
  }
  const effBucket: QuotaBucketName = bucket === "images" ? "max" : bucket;
  serving[effBucket] = target;
  return { serving, activeId: state.activeId };
}
