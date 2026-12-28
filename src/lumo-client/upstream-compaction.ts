/**
 * Box adapter around the vendored upstream compaction engine
 * (packages/lumo/src/llm/compaction/*, synced from Proton by
 * scripts/upstream/sync.sh).
 *
 * Upstream works on desktop Message[] (blocks: text/tool_call/tool_result),
 * the box's wire input is Turn[] (role + content). This file provides the
 * adapter and nothing else: the reduction strategies, partition, transcript
 * and summary prompt are upstream code.
 *
 * Safety: the adapter only touches Turn entries it can map losslessly; a
 * message that disappears from the chain (drop_tool_pairs) is represented as
 * an empty-content turn so wire indices stay aligned with `keptMessageIds`.
 */

import { CLEARED_TOOL_RESULT_PLACEHOLDER } from "@lumo/llm/compaction/constants.js";
import { estimateChainTokens } from "@lumo/llm/compaction/tokens.js";
import { compactConversation } from "@lumo/llm/compaction/index.js";
import type { CompactionResult } from "@lumo/llm/compaction/engine.js";
import type { Message, MessageId, Role as UpstreamRole } from "@lumo/types.js";
import { Role, type Turn } from "./types.js";

/** Synthetic message ids kept only for the duration of one request. */
const idOf = (index: number): MessageId => `turn-${index}` as MessageId;

const toBlockMessage = (turn: Turn, index: number): Message => {
  const id = idOf(index);
  const content = turn.content ?? "";
  if (turn.role === Role.ToolResult) {
    return {
      id,
      createdAt: "",
      role: Role.ToolResult,
      conversationId: "" as Message["conversationId"],
      blocks: [{ type: "tool_result", content }],
    } as Message;
  }
  if (turn.role === Role.ToolCall) {
    return {
      id,
      createdAt: "",
      role: Role.ToolCall,
      conversationId: "" as Message["conversationId"],
      blocks: [{ type: "tool_call", content }],
    } as Message;
  }
  return {
    id,
    createdAt: "",
    role: turn.role as unknown as UpstreamRole,
    conversationId: "" as Message["conversationId"],
    blocks: content ? [{ type: "text", content }] : [],
  } as Message;
};

/** Turn[] -> upstream Message[]; one message per turn, ids turn-<index>. */
export function turnsToMessages(turns: Turn[]): Message[] {
  return turns.map(toBlockMessage);
}

/**
 * Wrap a box-side summary as an upstream compaction boundary marker so the
 * engine's collapse step treats it as the prior summary: it is carried into
 * the next fold under PRIOR_SUMMARY_HEADING and dropped from the chain
 * itself, never re-partitioned as an ordinary system turn.
 */
function priorSummaryBoundary(summary: string): Message {
  return {
    id: "box-prior-summary" as MessageId,
    createdAt: "",
    role: Role.System,
    conversationId: "" as Message["conversationId"],
    blocks: [],
    compaction: {
      status: "done",
      summary,
      summarizedMessageIds: [],
      keptMessageIds: [],
      stats: {
        tokensBefore: 0,
        tokensAfter: 0,
        tokensRemoved: 0,
        summarizedMessageCount: 0,
        keptMessageCount: 0,
        clearedToolResultCount: 0,
        appliedStrategies: [],
        usedLlmSummary: false,
      },
      createdAt: "",
    },
  } as unknown as Message;
}

export type TurnCompactionOutcome = {
  /** Replacement chain: the summary turn followed by every kept message. */
  turns: Turn[];
  result: CompactionResult;
};

/**
 * Run the upstream progressive compaction (clear tool results -> drop tool
 * pairs -> strip context -> LLM summary) over the whole wire chain. The last
 * `keepRecentTokens` stay verbatim; the head is folded into `summaryTurn`.
 * Messages dropped by a strategy (tool pairs, empty text messages) vanish from
 * the returned chain — never the kept tail.
 *
 * `priorSummary` is a summary of history that a previous client compaction
 * has since removed from the wire chain. It rides into this fold so the new
 * summary carries that information forward instead of losing it; the engine
 * replaces the old summary in place (one rolling state, not a growing stack).
 */
export async function compactTurnChain(
  turns: Turn[],
  options: {
    targetTokens: number;
    keepRecentTokenBudget: number;
    summarize?: (transcript: string) => Promise<string>;
    signal?: AbortSignal;
    /** Run the LLM summarization step even when the cheaper strategies
     * already brought the head under budget. Used to fold a client's own
     * checkpoint summary into a real summary instead of copying it. */
    forceLlmSummary?: boolean;
    /** Box summary from the previous era, carried into this fold. */
    priorSummary?: string;
  },
): Promise<TurnCompactionOutcome> {
  const messages = turnsToMessages(turns);
  const chain = options.priorSummary
    ? [priorSummaryBoundary(options.priorSummary), ...messages]
    : messages;
  const result = await compactConversation(chain, undefined, {
    targetTokens: options.targetTokens,
    keepRecentTokenBudget: options.keepRecentTokenBudget,
    summarize: options.summarize,
    signal: options.signal,
    forceLlmSummary: options.forceLlmSummary,
  });
  const kept = new Set(result.keptMessageIds);
  const keptTurns = messages
    .map((m, i) => ({ m, i }))
    .filter(({ m }) => kept.has(m.id))
    .map(({ i }) => turns[i]);
  const summaryTurn: Turn = {
    role: Role.System,
    content: result.summary,
  };
  return { turns: [summaryTurn, ...keptTurns], result };
}

/** Re-exported for callers that only need a chain size estimate. */
export const estimateTurnChainTokens = (turns: Turn[]): number =>
  estimateChainTokens(turnsToMessages(turns));

export { CLEARED_TOOL_RESULT_PLACEHOLDER };
