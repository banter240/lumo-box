/**
 * Port of the webapp's request budget model (upstream
 * applications/lumo/src/app/llm/requestBudget.ts, requestCalibration.ts and
 * contextLimits.ts — the send path's single source of truth for when to
 * compact and how far).
 *
 * Every size decision on the send path derives from the same RequestBudget,
 * so they cannot disagree: when to compact (usedTokens > inputBudget), how
 * much verbatim tail to keep (keepRecentTokens) and how far to compact
 * (compactionTargetTokens).
 *
 * Token figures are in local-estimate units (~4 chars/token, countTokens):
 * the real window is divided by the conversation's calibration ratio so
 * local estimates can be compared directly — same units as upstream.
 */

import { contextWindowFor } from "../api/model-windows.js";
import { MODELS } from "../app/const.js";
import { resolveChatModel } from "@lumo/lib/lumo-api-client/core/chat-completions.js";
import type { LumoModelTier } from "./model-tier.js";

// ---- Upstream requestBudget.ts constants (verbatim) -----------------------

/** Share of the window kept free for the reply. */
const OUTPUT_RESERVE_RATIO = 0.1;
const MIN_OUTPUT_RESERVE_TOKENS = 8_000;
/** Thinking replies spend tens of thousands of tokens before any visible output. */
const MIN_REASONING_OUTPUT_RESERVE_TOKENS = 25_000;
/** Never let the reply reservation starve the prompt on small windows. */
const MAX_OUTPUT_RESERVE_RATIO = 0.25;

/** Verbatim recent history kept by compaction, as a share of the input budget. */
const KEEP_RECENT_RATIO = 0.2;
/** Size history is compacted down to (summary + recent tail), as a share of the input budget. */
const COMPACTION_TARGET_RATIO = 0.5;

// ---- Upstream requestCalibration.ts (verbatim, store adapted to Node) -----

export const DEFAULT_CALIBRATION = 1.15;
const MIN_CALIBRATION = 1;
const MAX_CALIBRATION = 2;
/** Weight of a new sample against the running ratio. */
const SMOOTHING = 0.5;
/** Applied when an overflow carries no parsable token count. */
const OVERFLOW_STEP = 1.25;

const ratios = new Map<string, number>();

function clamp(ratio: number): number {
  return Math.min(MAX_CALIBRATION, Math.max(MIN_CALIBRATION, ratio));
}

export function getCalibration(conversationId: string | undefined): number {
  return (conversationId && ratios.get(conversationId)) || DEFAULT_CALIBRATION;
}

/**
 * Record the backend-reported prompt size of a request we estimated at
 * `estimatedTokens` (EMA like upstream — first sample wins outright, later
 * samples blend 50/50). In-memory only, nothing persisted or reported.
 */
export function recordPromptUsage(
  conversationId: string,
  estimatedTokens: number,
  promptTokens: number,
): void {
  if (!(estimatedTokens > 0) || !(promptTokens > 0)) return;
  const sample = promptTokens / estimatedTokens;
  const current = ratios.get(conversationId);
  ratios.set(
    conversationId,
    clamp(
      current === undefined
        ? sample
        : current * (1 - SMOOTHING) + sample * SMOOTHING,
    ),
  );
}

/**
 * Parse the prompt size from an upstream overflow message, e.g. vLLM's
 * "…maximum context length is 131072 tokens. However, you requested 140000
 * tokens (139000 in the messages, 1000 in the completion)". The "in the
 * messages" figure is the prompt alone; without it, "requested" is the
 * closest available.
 */
export function parseRequestedTokens(
  upstreamMessage: string | undefined,
): number | undefined {
  if (!upstreamMessage) return undefined;
  const match =
    /(\d+)\s+in the messages/i.exec(upstreamMessage) ??
    /requested\s+(\d+)\s+tokens/i.exec(upstreamMessage);
  const value = match ? Number(match[1]) : NaN;
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Record that a request we estimated at `estimatedTokens` overflowed. Uses the
 * real size when the upstream message carries it, otherwise steps the ratio
 * up so the retry is smaller.
 */
export function recordOverflow(
  conversationId: string,
  estimatedTokens: number,
  upstreamMessage?: string,
): void {
  const requested = parseRequestedTokens(upstreamMessage);
  const current = getCalibration(conversationId);
  if (requested && estimatedTokens > 0) {
    ratios.set(conversationId, clamp(Math.max(current, requested / estimatedTokens)));
    return;
  }
  ratios.set(conversationId, clamp(current * OVERFLOW_STEP));
}

/** Test hook: reset calibration state. */
export function __resetCalibrationForTest(): void {
  ratios.clear();
}

// ---- Upstream requestBudget.ts (verbatim model) ---------------------------

export type RequestBudget = {
  /** Model `max_context_length`, in real tokens. */
  window: number;
  /** Real tokens kept free for the reply (reasoning + visible output). */
  reservedOutput: number;
  calibration: number;
  /** Largest request, in estimate units, that still leaves `reservedOutput` free. */
  inputBudget: number;
  /** Verbatim tail compaction preserves. */
  keepRecentTokens: number;
  /** Summary + tail size compaction aims for, leaving room for files and growth. */
  compactionTargetTokens: number;
};

export function getReservedOutputTokens(
  window: number,
  reasoning: boolean,
): number {
  const floor = reasoning
    ? MIN_REASONING_OUTPUT_RESERVE_TOKENS
    : MIN_OUTPUT_RESERVE_TOKENS;
  const reserve = Math.max(window * OUTPUT_RESERVE_RATIO, floor);
  return Math.round(Math.min(reserve, window * MAX_OUTPUT_RESERVE_RATIO));
}

export function getRequestBudget({
  window,
  reasoning = false,
  calibration = DEFAULT_CALIBRATION,
}: {
  window: number;
  reasoning?: boolean;
  calibration?: number;
}): RequestBudget {
  const reservedOutput = getReservedOutputTokens(window, reasoning);
  const inputBudget = Math.max(1, Math.floor((window - reservedOutput) / calibration));
  return {
    window,
    reservedOutput,
    calibration,
    inputBudget,
    keepRecentTokens: Math.round(inputBudget * KEEP_RECENT_RATIO),
    compactionTargetTokens: Math.round(inputBudget * COMPACTION_TARGET_RATIO),
  };
}

/**
 * Budget for a send, from the model tier and the conversation's calibration.
 * Upstream resolves the window through modelsStore/max_context_length; we use
 * the live Proton table (model-windows.ts) with the MODELS.CONTEXT_WINDOW
 * constant as fallback — the webapp's deriveContextLimits ratios do not apply
 * beyond the window itself.
 */
export function resolveRequestBudget({
  modelTier,
  reasoning,
  conversationId,
}: {
  modelTier?: LumoModelTier;
  reasoning?: boolean;
  conversationId?: string;
}): RequestBudget {
  const modelId = resolveChatModel(modelTier ?? "auto");
  const window = contextWindowFor(modelId, MODELS.CONTEXT_WINDOW);
  return getRequestBudget({
    window,
    reasoning: !!reasoning,
    calibration: getCalibration(conversationId),
  });
}

/** Count text tokens the way the webapp does (countTokens, ~4 chars/token). */
export function countTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
