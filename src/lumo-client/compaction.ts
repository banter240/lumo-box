/**
 * Shrink what goes UP to Lumo without touching what is persisted: agent
 * sessions re-send the full history every request and old tool results
 * dominate the prompt.
 *
 * Budget-driven (upstream llm/requestContextUsage.ts +
 * requestBudget.ts): when a request exceeds `inputBudget`, old tool results
 * outside the `keepRecentTokens` tail are stubbed until the estimate fits.
 * Without a budget the legacy window heuristic (keepRecentTurns) applies.
 *
 * Cache stability: the stub marker IS the state. A turn stubbed by an
 * earlier request stays stubbed forever, even when budget arithmetic would
 * leave it alone this time; new stubs only appear as turns age out of the
 * recent window. A re-sent prefix therefore stays byte-identical, which
 * keeps it eligible for the backend's prompt cache — a re-stubbing
 * implementation would invalidate the cache on every request and bill the
 * whole history as fresh input.
 */

import { getCompactionConfig } from "../app/config.js";
import { logger } from "../app/logger.js";
import { getMetrics } from "../app/metrics.js";
import { type RequestBudget } from "@lumo/llm/requestBudget.js";
import { countTokens } from "@lumo/llm/tokenizer.js";
import { IMAGE_TOKEN_ESTIMATE } from "@lumo/llm/compaction/constants.js";
import { SERVER_SYSTEM_PROMPT_TOKEN_ESTIMATE } from "@lumo/llm/requestContextUsage.js";
import { isToolResultContent, Role, type Turn } from "./types.js";
import { isClientSummaryTurn } from "./compaction-formats.js";

/**
 * A tool-result turn we may stub. Two wire generations exist:
 *  - legacy: a user turn carrying the "[Tool Result:" prefix
 *  - native: a Role.ToolResult wire turn (what the agent client actually
 *    sends since native mode became the default)
 * Only the legacy shape used to be matched, so budget-driven compaction
 * never found a single candidate in native mode (the default) and the
 * prompt grew unbounded until the backend intervened.
 */
const isToolResult = (turn: Turn): boolean =>
  turn.role === Role.ToolResult || isToolResultContent(turn);

/** Bucket label for the compaction metric: saved chars in <4k/<16k/<64k/more. */
function charsBucket(charsSaved: number): string {
  if (charsSaved < 4_000) return "4k";
  if (charsSaved < 16_000) return "16k";
  if (charsSaved < 64_000) return "64k";
  return "more";
}

/** Observation only: emit one spend of compaction stubbing. */
function emitCompactionMetrics(
  mode: "budget" | "legacy",
  stubbed: number,
  charsSaved: number,
): void {
  if (stubbed <= 0) return;
  getMetrics()?.compactionStubsTotal.inc({
    mode,
    chars_bucket: charsBucket(charsSaved),
  });
}

/** Box compaction stub wording — one source for the writer and the
 * recognizer (stubToolResult / isStubbed). */
export const STUB_PREFIX = "[output of ";
export const STUB_SUFFIX = "chars omitted by compaction]";

/** Stubbed by a previous request: cache stability keeps it a stub. */
const isStubbed = (turn: Turn): boolean => {
  const content = (turn.content ?? "").trimEnd();
  return content.includes(STUB_PREFIX) && content.endsWith(STUB_SUFFIX);
};

/** Longest first line kept as a stub header: single-line tool outputs
 * (minified bundles, JSON blobs) have no newline at all, so an uncapped
 * "header" would keep the whole body and stubbing would shrink nothing. */
const STUB_HEADER_MAX_CHARS = 200;

/** Replace a tool-result body with a one-line stub, keeping the header. */
const stubToolResult = (turn: Turn): Turn => {
  const content = turn.content ?? "";
  const newline = content.indexOf("\n");
  const line = newline >= 0 ? content.slice(0, newline) : content;
  const header = line.slice(0, STUB_HEADER_MAX_CHARS);
  return {
    ...turn,
    content: `${header}\n${STUB_PREFIX}${content.length} ${STUB_SUFFIX}`,
  };
};

/** Token cost of one turn, webapp estimate basis (upstream
 * estimateRequestContextUsage): text ÷ 4, images flat. */
const turnTokens = (turn: Turn): number => {
  const images = (turn.images?.length ?? 0) + (turn.toolImages?.length ?? 0);
  return countTokens(turn.content ?? "") + images * IMAGE_TOKEN_ESTIMATE;
};

/** Sum over the turns we would actually send (all of them, upload-only view),
 * on the upstream basis: SERVER_SYSTEM_PROMPT_TOKEN_ESTIMATE included, as the
 * webapp indicator does. Any per-turn transport overhead is not modeled here;
 * the calibration ratio (real prompt_tokens / this estimate) absorbs it. */
export const estimateTurnTokens = (turns: Turn[]): number =>
  SERVER_SYSTEM_PROMPT_TOKEN_ESTIMATE +
  turns.reduce((total, turn) => total + turnTokens(turn), 0);

/** A client checkpoint at least this large is folded into a real LLM summary
 * during box compaction instead of being forwarded verbatim. Smaller
 * checkpoints stay untouched: copying them is lossless and cheaper. */
export const CHECKPOINT_FOLD_THRESHOLD_TOKENS = 8_000;

/**
 * True when the chain carries a client compaction summary (any harness — the
 * shapes live in compaction-formats.ts) that dominates the prompt. Clients keep
 * growing that summary across their own compactions (OpenCode re-feeds it
 * into its next summary), so forwarding it verbatim makes every later
 * compaction heavier than the first. The box cannot change how the client
 * compacts — this is the signal to fold the summary into the box's own
 * summary instead.
 */
export function hasLargeClientCheckpoint(turns: Turn[]): boolean {
  return turns.some(
    (turn) =>
      isClientSummaryTurn(turn) &&
      countTokens(turn.content ?? "") >= CHECKPOINT_FOLD_THRESHOLD_TOKENS,
  );
}

/**
 * Whether the summary-based compaction (upstream engine) should run for
 * this request. Always at the hard budget wall. With advanced compaction
 * on, additionally after a detected client-side compaction when there is
 * something to fold: the client's checkpoint is re-sent on every later
 * request and keeps growing across its compactions, so the box folds a large
 * checkpoint into a compact summary right away, and shrinks a prompt that
 * already exceeds the compaction target. A history the client just compacted
 * down to a small checkpoint is left alone — an engine pass would reclaim
 * nothing and fail as a no-op. The box never compacts ahead of the client:
 * it cannot know beforehand whether a client compacts itself, and a client
 * that never compacted is indistinguishable from one that will.
 */
export function shouldRunSummaryCompaction(
  estimate: number,
  budget: RequestBudget,
  options: {
    clientCompacted?: boolean;
    /** The chain carries a client summary big enough to be worth folding. */
    hasLargeCheckpoint?: boolean;
  } = {},
): boolean {
  const config = getCompactionConfig();
  if (!config.enabled) return false;
  if (estimate > budget.inputBudget) return true;
  if (!config.advanced?.enabled) return false;
  if (!options.clientCompacted) return false;
  return Boolean(
    options.hasLargeCheckpoint || estimate > budget.compactionTargetTokens,
  );
}

/**
 * Compact old oversized tool results; returns a new array, input untouched.
 *
 * Budget mode: stub oldest-first until the estimate fits `budget.inputBudget`;
 * tool results within the last `budget.keepRecentTokens` estimated tokens are
 * never stubbed (webapp: the verbatim recent tail). Stubbed-by-earlier-request
 * turns always stay stubbed regardless of the window (monotone).
 */
export function compactTurns(
  turns: Turn[],
  budget?: RequestBudget,
  options?: {
    /** When false the hard boundary cut is skipped; the caller then runs the
     * upstream summary engine instead (keeps history lossless until that fails). */
    allowBoundaryCut?: boolean;
    /** Run the budget-driven stubbing even while the prompt still fits the
     * budget — used when the prompt cache is already cold (idle gap), where
     * shrinking the head costs nothing extra. */
    force?: boolean;
  },
): Turn[] {
  const config = getCompactionConfig();
  if (!config.enabled) {
    return turns;
  }

  if (!budget) {
    // Legacy heuristic: fixed turn window, no token accounting.
    if (turns.length <= config.keepRecentTurns) {
      return turns;
    }
    const cutoff = turns.length - config.keepRecentTurns;
    let stubbed = 0;
    let charsSaved = 0;
    const compacted = turns.map((turn, i) => {
      if (i >= cutoff || !isToolResult(turn) || isStubbed(turn)) {
        return turn;
      }
      if ((turn.content ?? "").length <= config.minToolResultChars) {
        return turn;
      }
      const stub = stubToolResult(turn);
      stubbed++;
      charsSaved += (turn.content ?? "").length - (stub.content ?? "").length;
      return stub;
    });
    if (stubbed > 0) {
      logger.info(
        { stubbed, charsSaved, keptRecent: config.keepRecentTurns },
        "Compacted old tool results before sending",
      );
      emitCompactionMetrics("legacy", stubbed, charsSaved);
    }
    return compacted;
  }

  const usedTokens = estimateTurnTokens(turns);
  const overBudget = usedTokens > budget.inputBudget;
  if (!overBudget && !options?.force) {
    return turns;
  }

  // Walk the verbatim tail from the end: never stub within keepRecentTokens.
  let tailTokens = 0;
  let tailStart = turns.length;
  for (let i = turns.length - 1; i >= 0; i--) {
    const tokens = turnTokens(turns[i]);
    if (tailTokens + tokens > budget.keepRecentTokens) {
      break;
    }
    tailTokens += tokens;
    tailStart = i;
  }

  // Candidates: unstubbable-order aside, oldest-first tool results outside
  // the verbatim tail, not already stubbed, above the minimum size. The tail
  // stays untouched (cache stability), so stubbing alone may not fully reach
  // the budget; that is fine, the boundary compaction step owns the deeper cut.
  const candidates: number[] = [];
  for (let i = 0; i < tailStart; i++) {
    const turn = turns[i];
    if (
      isToolResult(turn) &&
      !isStubbed(turn) &&
      (turn.content ?? "").length > config.minToolResultChars
    ) {
      candidates.push(i);
    }
  }

  // Stub oldest-first down to the compaction target, not the bare wall: the
  // first new stub breaks the prompt cache anyway, so reclaim headroom while
  // it costs the same instead of re-stubbing on the next request. With
  // `force` (cache already cold) stub every candidate outside the tail.
  const stubTarget = options?.force
    ? 0
    : Math.min(budget.inputBudget, budget.compactionTargetTokens);
  const stubbedIdx = new Set<number>();
  let estimate = usedTokens;
  for (const idx of candidates) {
    if (estimate <= stubTarget) {
      break;
    }
    const turn = turns[idx];
    const stub = stubToolResult(turn);
    estimate -= turnTokens(turn) - turnTokens(stub);
    stubbedIdx.add(idx);
  }

  if (stubbedIdx.size === 0 && estimate <= budget.inputBudget) {
    return turns;
  }

  let charsSaved = 0;
  let compacted = turns.map((turn, i) => {
    if (!stubbedIdx.has(i)) {
      return turn;
    }
    const stub = stubToolResult(turn);
    charsSaved += (turn.content ?? "").length - (stub.content ?? "").length;
    return stub;
  });

  // Stubbing alone cannot shrink what is left when the history is mostly
  // stubs: every turn still costs its envelope, and tool-call turns keep
  // their full arguments. Boundary cut: drop the oldest whole turn groups
  // until the estimate fits the budget, always keeping the verbatim tail.
  let dropped = 0;
  if (estimate > budget.inputBudget && options?.allowBoundaryCut !== false) {
    const kept: Turn[] = [];
    let keptEstimate = 0;
    // Tail-first rebuild: walk from the end, stop once we would exceed.
    let i = compacted.length - 1;
    for (; i >= 0; i--) {
      const t = compacted[i];
      const cost = turnTokens(t);
      if (keptEstimate + cost > budget.inputBudget) break;
      keptEstimate += cost;
      kept.push(t);
    }
    // Do not start the kept suffix on an orphaned tool result: advance past
    // it so the first kept turn is a user/assistant turn (or the system
    // prompt). Also keep any leading system turns.
    let start = i + 1;
    while (start < compacted.length && isToolResult(compacted[start])) {
      kept.pop();
      keptEstimate -= turnTokens(compacted[start]);
      start++;
    }
    const systemTurns = compacted.filter(
      (t) => t.role === Role.System && !isToolResult(t),
    );
    // count any system turns already inside the kept suffix to avoid doubles
    const keptSet = new Set(kept);
    const extraSystem = systemTurns.filter((t) => !keptSet.has(t));
    const droppedTurns = compacted
      .slice(0, start)
      .filter((t) => t.role !== Role.System || isToolResult(t));
    dropped = droppedTurns.length;
    // Only apply the cut when it actually helps and the tail still has real
    // content (never throw away everything).
    const tailHasContent = kept.some((t) => !isToolResult(t));
    if (kept.length > 0 && tailHasContent) {
      compacted = [...extraSystem, ...kept.reverse()];
      estimate =
        keptEstimate + extraSystem.reduce((n, t) => n + turnTokens(t), 0);
    } else {
      dropped = 0;
    }
  }

  if (stubbedIdx.size === 0 && dropped === 0) {
    return turns;
  }

  logger.info(
    {
      stubbed: stubbedIdx.size,
      dropped,
      charsSaved,
      usedTokens,
      inputBudget: budget.inputBudget,
      estimateAfter: estimate,
      overBudget: estimate > budget.inputBudget,
    },
    "Compacted old tool results before sending (budget-driven)",
  );
  emitCompactionMetrics("budget", stubbedIdx.size, charsSaved);
  return compacted;
}
