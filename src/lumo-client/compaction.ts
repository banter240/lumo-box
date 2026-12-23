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
import { countTokens, type RequestBudget } from "./request-budget.js";
import { isToolResultContent, type Turn } from "./types.js";

const isToolResult = isToolResultContent;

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

/** Stubbed by a previous request: cache stability keeps it a stub. */
const isStubbed = (turn: Turn): boolean => {
  const content = (turn.content ?? "").trimEnd();
  return (
    content.includes("[output of ") &&
    content.endsWith("chars omitted by compaction]")
  );
};

/** Replace a tool-result body with a one-line stub, keeping the header. */
const stubToolResult = (turn: Turn): Turn => {
  const content = turn.content ?? "";
  const newline = content.indexOf("\n");
  const header = newline >= 0 ? content.slice(0, newline) : content;
  return {
    ...turn,
    content: `${header}\n[output of ${content.length} chars omitted by compaction]`,
  };
};

/** Token cost of one turn, webapp estimate basis: text ÷ 4, images flat. */
const turnTokens = (turn: Turn): number => {
  const images = turn.images?.length ?? 0;
  return (
    countTokens(turn.content ?? "") + images * /* IMAGE_TOKEN_ESTIMATE */ 2_000
  );
};

/** Sum over the turns we would actually send (all of them, upload-only view). */
const estimateTurnTokens = (turns: Turn[]): number =>
  turns.reduce((total, turn) => total + turnTokens(turn), 0);

/**
 * Compact old oversized tool results; returns a new array, input untouched.
 *
 * Budget mode: stub oldest-first until the estimate fits `budget.inputBudget`;
 * tool results within the last `budget.keepRecentTokens` estimated tokens are
 * never stubbed (webapp: the verbatim recent tail). Stubbed-by-earlier-request
 * turns always stay stubbed regardless of the window (monotone).
 */
export function compactTurns(turns: Turn[], budget?: RequestBudget): Turn[] {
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
  if (usedTokens <= budget.inputBudget) {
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

  // Stub oldest-first until the post-stub estimate fits.
  const stubbedIdx = new Set<number>();
  let estimate = usedTokens;
  for (const idx of candidates) {
    if (estimate <= budget.inputBudget) {
      break;
    }
    const turn = turns[idx];
    const stub = stubToolResult(turn);
    estimate -= turnTokens(turn) - turnTokens(stub);
    stubbedIdx.add(idx);
  }

  if (stubbedIdx.size === 0) {
    return turns;
  }

  let charsSaved = 0;
  const compacted = turns.map((turn, i) => {
    if (!stubbedIdx.has(i)) {
      return turn;
    }
    const stub = stubToolResult(turn);
    charsSaved += (turn.content ?? "").length - (stub.content ?? "").length;
    return stub;
  });

  logger.info(
    {
      stubbed: stubbedIdx.size,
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
