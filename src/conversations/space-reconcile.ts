/**
 * Space-reconcile hook: lets the fetch adapter react to Proton 2501
 * ("Space not found") without knowing the Redux store.
 *
 * init.ts registers the reconcile dispatcher when the primary store is
 * up; the fetch adapter fires it whenever an upstream call fails with
 * 2501 — typically a push into a space the user deleted remotely.
 *
 * The dispatcher resolves remoteId → localId through the id map and
 * cascades the local space deletion exactly like the upstream
 * tombstone path (locallyDeleteSpaceFromRemoteRequest); the push sagas
 * drop their retries and findOrCreateSpace lays the project space down
 * fresh on the next request. Stale id-map entries cannot be removed
 * individually (upstream has no removeIdMapEntry) — the cascade keeps
 * the dead remote id ORPHANED-but-harmless since no local resource
 * references it anymore.
 */

type ReconcileFn = (remoteSpaceId: string) => void;

let reconcileFn: ReconcileFn | undefined;
let lastTrigger = 0;
let lastKey = '';
/** Debounce: one reconcile per failing space per 5s; a 2501 burst
 * (push retry storm) collapses into a single cleanup dispatch. */
const DEBOUNCE_MS = 5000;

export function registerSpaceReconcile(fn: ReconcileFn | undefined): void {
  reconcileFn = fn;
}

export function triggerSpaceReconcile(remoteSpaceId: string, reason: string): void {
  if (!reconcileFn) return;
  const key = remoteSpaceId;
  const now = Date.now();
  if (key === lastKey && now - lastTrigger < DEBOUNCE_MS) return;
  lastKey = key;
  lastTrigger = now;
  try {
    reconcileFn(remoteSpaceId);
  } catch {
    // Reconcile must never break the request path.
  }
  void reason;
}
