/**
 * Client-side compaction detection.
 *
 * Clients compact their own history before sending: tool results are
 * replaced by short placeholders, the head is collapsed into a summary, or
 * a span is dropped. The box only sees the resulting turns, so it compares
 * each request against the previous one of the same conversation: a turn
 * that changed in place (or a shorter history) means the client rewrote
 * its history. The box then resets its store to the client view and
 * follows the client's trigger instead of its own window budget.
 *
 * A rewind (session revert/fork back to an earlier point) also shortens the
 * history, but it is NOT a compaction: the incoming turns are the previous
 * history cut short, at most followed by the one new user turn. The store
 * follows the client view either way; only a real compaction is worth a
 * box-side advanced compaction.
 */

import { Role, type Turn } from "./types.js";
import { semanticIdOf } from "../conversations/deduplication.js";
import { BoundedMap } from "../app/bounded-map.js";
import { isClientSummaryTurn } from "./compaction-formats.js";

export type ClientCompactionState = {
  signatures: string[];
  roles: Role[];
};

function signature(turn: Turn): string {
  const base = semanticIdOf({ role: turn.role, content: turn.content ?? "" });
  const images = (turn.images?.length ?? 0) + (turn.toolImages?.length ?? 0);
  return images > 0 ? `${base}:${images}` : base;
}

export function measureCompactionState(turns: Turn[]): ClientCompactionState {
  return {
    signatures: turns.map(signature),
    roles: turns.map((t) => t.role),
  };
}

/** How many recent wire states per conversation we remember. Clients may have
 * two requests in flight at once (a main turn and a companion call), so the
 * incoming history can legitimately alternate between two growing variants of
 * the same conversation. A single "last seen" baseline would read that as a
 * rewrite on every request. A state is only a rewrite when it matches none of
 * the recent ones. */
const RECENT_STATES_PER_CONVERSATION = 4;

const previousState = new BoundedMap<string, ClientCompactionState[]>(2_000);

/**
 * How the incoming history differs from the previous request's:
 * - `none`: unchanged prefix plus optional appended tail (normal turn).
 * - `rewind`: the previous history cut short (session revert / fork back to
 *   an earlier point), optionally followed by the new user message.
 * - `compaction`: turns were rewritten in place, dropped from the head, or
 *   collapsed into a summary — the client compacted its own history.
 */
export type ClientHistoryChange = "none" | "rewind" | "compaction";

/**
 * Classify how the incoming history changed since the previous request of
 * this conversation. Pure: compares against the remembered state without
 * updating it — call `noteClientCompactionState` once per request
 * (request-prep does).
 */
function classifyAgainst(
  state: ClientCompactionState,
  turns: Turn[],
  prev: ClientCompactionState,
): ClientHistoryChange {
  // A leading system prompt may legitimately vary per request (timestamp,
  // tool list) when BOTH histories carry one; every later turn must be
  // identical until the new tail.
  const start =
    state.roles[0] === Role.System && prev.roles[0] === Role.System ? 1 : 0;

  if (state.signatures.length >= prev.signatures.length) {
    for (let i = start; i < prev.signatures.length; i++) {
      if (prev.signatures[i] !== state.signatures[i]) return "compaction";
    }
    return "none";
  }

  // Collapsed to a bare summary (system + summary, nothing kept): the
  // client restarted from its summary, that is a compaction.
  const len = state.signatures.length;
  if (len - start === 1 && turns[start] && isClientSummaryTurn(turns[start])) {
    return "compaction";
  }

  // Shorter history: rewind when it equals the previous history cut short,
  // at most with one new trailing user turn (the message after the revert).
  let common = start;
  while (common < len && state.signatures[common] === prev.signatures[common]) {
    common++;
  }
  if (common < len) {
    if (common === len - 1 && state.roles[common] === Role.User)
      return "rewind";
    return "compaction";
  }
  return "rewind";
}

export function classifyClientHistoryChange(
  conversationId: string | undefined,
  turns: Turn[],
): ClientHistoryChange {
  if (!conversationId) return "none";
  const state = measureCompactionState(turns);
  const recent = previousState.get(conversationId);

  if (!recent || recent.length === 0) {
    // A history we start observing as nothing but a summary was born from a
    // client compaction (the summary replaced the opening prompt). A full
    // history that merely opens with a checkpoint turn is normal for harnesses
    // that keep their summary as their first turn, so without a previous
    // observation there is no rewrite to detect.
    const start = state.roles[0] === Role.System ? 1 : 0;
    const len = state.signatures.length;
    return len - start === 1 &&
      turns[start] !== undefined &&
      isClientSummaryTurn(turns[start])
      ? "compaction"
      : "none";
  }

  // The incoming history may match ANY recent wire state of this conversation:
  // two requests in flight (main turn + companion call) alternate between two
  // growing variants. Only a history that is a rewrite against all of them is
  // a real client compaction.
  let best: ClientHistoryChange = "compaction";
  for (const prev of recent) {
    const change = classifyAgainst(state, turns, prev);
    if (change === "none") return "none";
    if (change === "rewind") best = "rewind";
  }
  return best;
}

/** Remember the current wire state for the next request's detection. */
export function noteClientCompactionState(
  conversationId: string | undefined,
  turns: Turn[],
): void {
  if (!conversationId) return;
  const state = measureCompactionState(turns);
  const recent = previousState.get(conversationId) ?? [];
  // Keep the newest state last, deduplicated: a client that repeats the same
  // history (retry, companion request) must not flood the ring.
  const without = recent.filter(
    (s) =>
      s.signatures.length !== state.signatures.length ||
      s.signatures.some((sig, i) => sig !== state.signatures[i]),
  );
  without.push(state);
  while (without.length > RECENT_STATES_PER_CONVERSATION) without.shift();
  previousState.set(conversationId, without);
}

/** Test hook: reset detection state. */
export function __resetClientCompactionForTest(): void {
  previousState.clear();
}
