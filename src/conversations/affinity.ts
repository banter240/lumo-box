/**
 * Conversation→account affinity for per-tier routing
 * (auth.multiAccount.routing: "bucket").
 *
 * The ONE optics guarantee of bucket routing: a box conversation never
 * alternates between Proton accounts — the same history prefix must not
 * be POSTed from two identities. First contact records which account
 * serves each message pool for that conversation; the binding wins over
 * later pointer moves, and only a wall on the BOUND account migrates it.
 *
 * Account routing never calls into this module (config-gated off at the
 * single resolution point, routes/shared.ts).
 */

import {
  MESSAGE_BUCKETS,
  type MessageBucketName,
} from "../auth/accounts/plans.js";

/** Bound memory: mirrors RequestQueue.maxQueued — a binding older than
 * the newest AFFINITY_BINDING_LIMIT conversations is disposable
 * (re-derived from the pointers, worst case one request migrates). */
export const AFFINITY_BINDING_LIMIT = 256;

export interface ConversationBinding extends Record<MessageBucketName, string> {
  /** Open slot so migrateBinding can assign arbitrary (future) buckets
   * without a cast at the write site. */
  [bucket: string]: string;
}

/** Insertion-ordered LRU: a re-set binding refreshes recency. */
const bindings = new Map<string, ConversationBinding>();

function trim(): void {
  while (bindings.size > AFFINITY_BINDING_LIMIT) {
    const oldest = bindings.keys().next().value;
    if (oldest === undefined) break;
    bindings.delete(oldest);
  }
}

/** First request records both pool slots. Re-binding an existing
 * conversation refreshes recency but keeps the recorded accounts. */
export function bindConversation(
  conversationId: string,
  slots: Record<MessageBucketName, string>,
): void {
  const existing = bindings.get(conversationId);
  const next = {} as ConversationBinding;
  for (const b of MESSAGE_BUCKETS) {
    next[b] = existing?.[b] ?? slots[b];
  }
  bindings.delete(conversationId);
  bindings.set(conversationId, next);
  trim();
}

/** Bound accounts for a conversation, if any. Callers validate lazily
 * against the live manifest (a binding to a removed account degrades
 * to the pointer). */
export function lookupBinding(
  conversationId: string | undefined | null,
): ConversationBinding | undefined {
  if (!conversationId) return undefined;
  return bindings.get(conversationId);
}

/** Migrate one pool's slot on a wall — the ONLY binding mutation, so a
 * conversation's traffic moves accounts exactly once per pool wall. */
export function migrateBinding(
  conversationId: string,
  bucket: MessageBucketName,
  target: string,
): void {
  const existing = bindings.get(conversationId);
  if (!existing) return;
  existing[bucket] = target;
  bindings.delete(conversationId);
  bindings.set(conversationId, existing);
}

/** Re-point every conversation bound to `from` on `bucket` towards
 * `target` — the bulk twin of migrateBinding for DELIBERATE pointer
 * switches (balanced drain, failback, manual serve). Called only while
 * the request queue is idle, so no in-flight resolution races the
 * rewrite. Without it a bound conversation would pin the pool back to
 * the old holder via the resolver, and the manifest catch-up sync
 * would faithfully revert the switch the next request made — the
 * drain-then-snap-back ping-pong. Proton still never sees one chat
 * continued from two identities: the binding moves WITH the pointer,
 * so the ongoing conversation continues on the new account as a fresh
 * chat carrying the history prefix. */
export function migrateBindingsFor(
  bucket: MessageBucketName,
  from: string,
  to: string,
): void {
  if (from === to) return;
  for (const [id, binding] of bindings) {
    if (binding[bucket] === from) {
      binding[bucket] = to;
      bindings.delete(id);
      bindings.set(id, binding);
    }
  }
}

/** Drop every binding referencing a removed account (its slots degrade
 * to pointers on next lookup). */
export function dropBindingsFor(accountId: string): void {
  for (const [id, binding] of bindings) {
    if (MESSAGE_BUCKETS.some((b) => binding[b] === accountId)) {
      bindings.delete(id);
    }
  }
}

/** Test seam: clear all bindings. */
export function resetAffinity(): void {
  bindings.clear();
}
