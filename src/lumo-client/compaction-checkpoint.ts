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
}

/** Forget a conversation's checkpoint: the client rewrote or rewound its
 * history, so an old summary no longer describes the turns in front of it. */
export function dropCompactionCheckpoint(
  conversationId: string | undefined,
): void {
  if (!conversationId) return;
  checkpoints.delete(conversationId);
}

/** Test hook: reset checkpoint state. */
export function __resetCompactionCheckpointsForTest(): void {
  checkpoints.clear();
}
