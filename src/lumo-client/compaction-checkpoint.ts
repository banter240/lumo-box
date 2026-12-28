/**
 * Reuse a box-side compaction across requests of the same conversation.
 *
 * The box compacts what it sends, not what the client stored: the next
 * request arrives with the full client history again and would trigger the
 * same summary every round. The checkpoint remembers the summary and where
 * the kept tail starts in the client history, so while the incoming history
 * still starts with the same turns (the client only appended), the summary
 * replaces the head and the new turns beyond it ride along.
 */

import { Role, type Turn } from "./types.js";
import { measureCompactionState } from "./client-compaction.js";
import { BoundedMap } from "../app/bounded-map.js";

type CompactionCheckpoint = {
  /** Signatures of the client history that was compacted. */
  signatures: string[];
  /** Leading system turn carrying the summary. */
  summaryTurn: Turn;
  /** Index in the client history where the verbatim tail starts. */
  keptStart: number;
};

export type ReusableCompaction = {
  summaryTurn: Turn;
  /** Index in the incoming client history where the verbatim tail starts. */
  keptStart: number;
};

const checkpoints = new BoundedMap<string, CompactionCheckpoint>(2_000);

/** Summary of the last box-side fold per conversation. Survives a client
 * compaction (which discards the checkpoint) so the next fold carries the
 * history the client no longer sends into its summary instead of losing it. */
const priorSummaries = new BoundedMap<string, string>(2_000);

/**
 * Find a stored checkpoint that matches the incoming client history: the
 * incoming turns are the compacted history itself or an append to it (the
 * prefix must be identical; the leading system turn is excluded because it
 * may legitimately vary per request).
 */
export function getReusableCompaction(
  conversationId: string | undefined,
  rawTurns: Turn[],
): ReusableCompaction | undefined {
  if (!conversationId) return undefined;
  const checkpoint = checkpoints.get(conversationId);
  if (!checkpoint) return undefined;
  if (rawTurns.length < checkpoint.signatures.length) return undefined;
  const state = measureCompactionState(
    rawTurns.slice(0, checkpoint.signatures.length),
  );
  const start = rawTurns[0]?.role === Role.System ? 1 : 0;
  for (let i = start; i < checkpoint.signatures.length; i++) {
    if (state.signatures[i] !== checkpoint.signatures[i]) return undefined;
  }
  return {
    summaryTurn: checkpoint.summaryTurn,
    keptStart: checkpoint.keptStart,
  };
}

/**
 * Build the outbound chain for a reused checkpoint: the summary plus the kept
 * tail of the client history. The tail is taken from the stubbed
 * (`compactTurns`) view when its indices still line up with the raw turns —
 * budget-mode compaction never drops turns, so it is the same length and the
 * stubs from earlier requests stay stubs. Slicing the raw turns instead would
 * restore every old tool result to its full body on each reused request.
 */
export function buildCheckpointCandidate(
  summaryTurn: Turn,
  keptStart: number,
  compressedTurns: Turn[],
  rawTurns: Turn[],
): Turn[] {
  const tailSource =
    compressedTurns.length === rawTurns.length ? compressedTurns : rawTurns;
  return [summaryTurn, ...tailSource.slice(keptStart)];
}

/** Remember a compaction result for the next request of the conversation. */
export function storeCompactionCheckpoint(
  conversationId: string | undefined,
  rawTurns: Turn[],
  summaryTurn: Turn,
  keptStart: number,
): void {
  if (!conversationId || keptStart <= 0 || keptStart >= rawTurns.length) return;
  checkpoints.set(conversationId, {
    signatures: measureCompactionState(rawTurns).signatures,
    summaryTurn,
    keptStart,
  });
  const summary = (summaryTurn.content ?? "").trim();
  if (summary) priorSummaries.set(conversationId, summary);
}

/** The previous box summary for this conversation, to carry into the next
 * fold after the client replaced its history. */
export function getPriorCompactionSummary(
  conversationId: string | undefined,
): string | undefined {
  return conversationId ? priorSummaries.get(conversationId) : undefined;
}

/** Drop the carried summary (a rewind: the summarized history is gone for
 * good, so the next fold must not re-inject it). */
export function dropPriorCompactionSummary(
  conversationId: string | undefined,
): void {
  if (!conversationId) return;
  priorSummaries.delete(conversationId);
}

/** Conversations whose client compacted and still await the box's own
 * compaction pass. The compaction request itself carries only the bare
 * summary turn (too short to summarize); the follow-up requests carry the
 * resumed history the pass should fold. */
const pendingAdvanced = new BoundedMap<string, true>(2_000);

/** Mark a detected client compaction as pending until the box has folded
 * the history that follows it. */
export function markPendingAdvancedCompaction(
  conversationId: string | undefined,
): void {
  if (!conversationId) return;
  pendingAdvanced.set(conversationId, true);
}

/** True while the conversation still owes a box-side compaction pass. */
export function hasPendingAdvancedCompaction(
  conversationId: string | undefined,
): boolean {
  return Boolean(conversationId && pendingAdvanced.get(conversationId));
}

/** The pass ran (or is pointless): stop triggering until the next client
 * compaction. */
export function clearPendingAdvancedCompaction(
  conversationId: string | undefined,
): void {
  if (!conversationId) return;
  pendingAdvanced.delete(conversationId);
}

/** Forget a conversation's checkpoint: the client rewrote or rewound its
 * history, so the old summary no longer describes the turns in front of it,
 * and any pending pass was about the rewritten history. The carried summary
 * stays: a client compaction dropped history from the wire that our summary
 * still records, and the next fold must carry it forward. */
export function dropCompactionCheckpoint(
  conversationId: string | undefined,
): void {
  if (!conversationId) return;
  checkpoints.delete(conversationId);
  pendingAdvanced.delete(conversationId);
}

/** Test hook: reset checkpoint state. */
export function __resetCompactionCheckpointsForTest(): void {
  checkpoints.clear();
  pendingAdvanced.clear();
  priorSummaries.clear();
}
