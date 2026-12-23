/**
 * Every client harness compacts its own history into a summary turn its own
 * way. The box only sees the wire turns, so it needs to recognise the summary
 * turn (a large one is folded into a real LLM summary, a restarted history is
 * a compaction, not a rewind) and the helper request the client sends to
 * produce that summary (its reply is never a chat turn and must not be
 * stored).
 *
 * One registry: adding a harness is one entry here, nothing else changes.
 */

import { Role, type Turn } from "./types.js";
import { SUMMARY_TURN_PREFIX } from "@lumo/llm/compaction/collapse.js";

/** Opening of the Lumo compaction prompt (web/desktop `buildCompactionPrompt`,
 * Lumo Code `compaction::prompt`). Upstream owns the wording; a unit test
 * pins that `buildCompactionPrompt` still starts with it, so an upstream
 * reword fails loudly instead of the box silently missing the helper call. */
export const LUMO_COMPACTION_PROMPT_OPENING =
  "You are compacting a conversation";

/** OpenCode's checkpoint summary turn opens with this tag. */
export const OPENCODE_CHECKPOINT_PREFIX = "<conversation-checkpoint>";

/** OpenCode asks the model for its summary with one of two fixed prompts. */
const OPENCODE_SUMMARY_REQUEST =
  /^(?:You MUST summarize the conversation above into a structured summary|Update the existing checkpoint in the conversation above into one consolidated summary)/;

export type CompactionFormat = {
  /** Harness name for comments and docs. */
  name: string;
  /** True for the summary turn the harness keeps in its history. */
  isSummaryTurn: (turn: Turn) => boolean;
  /** True when a trimmed user turn opens the harness's compaction-summary
   * helper request. */
  isSummaryRequest: (content: string) => boolean;
};

const startsWithText = (turn: Turn, prefix: string): boolean =>
  (turn.content ?? "").trimStart().startsWith(prefix);

/** OpenCode wraps its summary in a checkpoint user message and asks the
 * model for the summary with one of two fixed prompts. */
const OPENCODE: CompactionFormat = {
  name: "opencode",
  isSummaryTurn: (turn) =>
    turn.role === Role.User && startsWithText(turn, OPENCODE_CHECKPOINT_PREFIX),
  isSummaryRequest: (content) => OPENCODE_SUMMARY_REQUEST.test(content),
};

/** Lumo web/desktop (`collapseCompactedChain`) and Lumo Code
 * (`compaction::summary_message`) both keep the summary with the upstream
 * `SUMMARY_TURN_PREFIX` — as a system turn in the web app's collapsed chain,
 * as a user turn in Lumo Code. Both ask with the upstream prompt opening
 * (Lumo Code's own `compaction::prompt` starts with the same words). */
const LUMO: CompactionFormat = {
  name: "lumo",
  isSummaryTurn: (turn) =>
    turn.role !== Role.ToolCall &&
    turn.role !== Role.ToolResult &&
    startsWithText(turn, SUMMARY_TURN_PREFIX),
  isSummaryRequest: (content) =>
    content.startsWith(LUMO_COMPACTION_PROMPT_OPENING),
};

export const COMPACTION_FORMATS: readonly CompactionFormat[] = [OPENCODE, LUMO];

/** True when the turn is some harness's compaction summary. */
export function isClientSummaryTurn(turn: Turn): boolean {
  return COMPACTION_FORMATS.some((format) => format.isSummaryTurn(turn));
}

/** True when the request is a client's compaction-summary helper call: the
 * assistant reply becomes the client's summary and is never replayed as a
 * chat turn, so neither turns nor reply may enter the store. */
export function isCompactionSummaryRequest(turns: Turn[]): boolean {
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    if (turn.role !== Role.User) continue;
    const content = (turn.content ?? "").trimStart();
    return COMPACTION_FORMATS.some((format) =>
      format.isSummaryRequest(content),
    );
  }
  return false;
}
