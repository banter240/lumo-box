/**
 * Box adapter around the vendored upstream budget model
 * (packages/lumo/src/llm/requestBudget.ts, requestCalibration.ts,
 * contextLimits.ts — synced from Proton by scripts/upstream/sync.sh).
 *
 * Upstream knows the model's window through the modelsStore; the box shim
 * (packages/lumo/src/services/modelsStore.ts) feeds it from the live Proton
 * table (src/api/model-windows.ts, MODELS.CONTEXT_WINDOW fallback). Everything
 * here — reserve formula, budget arithmetic, calibration EMA, overflow
 * handling — is upstream code, re-exported unchanged.
 */

import { DEFAULT_CALIBRATION } from "@lumo/llm/requestCalibration.js";
import { deriveContextLimits, type ContextLimits } from "@lumo/llm/contextLimits.js";
import {
  getRequestBudget as upstreamGetRequestBudget,
  getReservedOutputTokens,
  resolveRequestBudget as upstreamResolveRequestBudget,
  type RequestBudget,
} from "@lumo/llm/requestBudget.js";
import {
  getCalibration,
  parseRequestedTokens,
  recordOverflow,
  recordPromptUsage,
} from "@lumo/llm/requestCalibration.js";
import { countTokens } from "@lumo/llm/tokenizer.js";
import type { LumoModelTier } from "./model-tier.js";
import { logger } from "../app/logger.js";

export type { ContextLimits, RequestBudget };
export {
  DEFAULT_CALIBRATION,
  countTokens,
  getCalibration,
  getReservedOutputTokens,
  parseRequestedTokens,
  recordOverflow,
  recordPromptUsage,
};

/** A sample may differ from the current calibration by this factor at most.
 * The backend sometimes books one prompt several times: the same prompt is
 * seeded as cached hits, so prompt_tokens arrives as 2x or 3x the real size
 * (observed with multi-round native tool streams). Blending such a sample in
 * pins the calibration at its 2x clamp and halves the input budget. */
const MAX_SAMPLE_FACTOR = 1.6;

/**
 * Normalize a prompt_tokens sample against the conversation's calibration.
 * When the sample is a near-exact multiple (2x, 3x) of the expected size,
 * divide it back down: the calibration keeps learning from the real size
 * instead of discarding the sample or being poisoned by it.
 */
export function normalizePromptUsageSample(
  sample: number,
  calibration: number,
): number {
  const tolerance = calibration * 0.15;
  for (let multiple = 2; multiple <= 4; multiple++) {
    const reduced = sample / multiple;
    if (Math.abs(reduced - calibration) <= tolerance) return reduced;
  }
  return sample;
}

/**
 * A provider prompt_tokens count with multiplied bookings scaled back down.
 * Clients size their own context window against this figure, so a 2x/3x
 * report would make them compact far too early. Unchanged when the count is
 * not a multiple of the calibrated expectation.
 */
export function normalizePromptTokens(
  promptTokens: number,
  estimatedTokens: number,
  calibration: number,
): number {
  if (!(estimatedTokens > 0) || !(promptTokens > 0)) return promptTokens;
  const ratio = promptTokens / estimatedTokens;
  const sample = normalizePromptUsageSample(ratio, calibration);
  return sample === ratio ? promptTokens : Math.round(sample * estimatedTokens);
}

/**
 * Upstream recordPromptUsage (EMA + clamp) with provider-side normalization:
 * multiplied samples are scaled back to the real size before blending; a
 * sample that is still far above the calibration is dropped. Returns whether
 * the sample was recorded.
 */
export function recordCalibratedPromptUsage(
  conversationId: string,
  estimatedTokens: number,
  promptTokens: number,
): boolean {
  if (!(estimatedTokens > 0) || !(promptTokens > 0)) return false;
  const current = getCalibration(conversationId);
  const normalized = normalizePromptTokens(
    promptTokens,
    estimatedTokens,
    current,
  );
  const sample = normalized / estimatedTokens;
  if (sample > current * MAX_SAMPLE_FACTOR) {
    logger.warn(
      {
        conversationId,
        estimatedTokens,
        promptTokens,
        sample: Number((promptTokens / estimatedTokens).toFixed(3)),
        calibration: Number(current.toFixed(3)),
      },
      "Calibration sample rejected: prompt_tokens far above the local estimate",
    );
    return false;
  }
  recordPromptUsage(conversationId, estimatedTokens, normalized);
  return true;
}

/** Budget from a raw model window (real tokens) — box/test entry point. */
export function getRequestBudget({
  window,
  reasoning = false,
  calibration = DEFAULT_CALIBRATION,
}: {
  window: number;
  reasoning?: boolean;
  calibration?: number;
}): RequestBudget {
  return upstreamGetRequestBudget({
    limits: deriveContextLimits(window),
    reasoning,
    calibration,
  });
}

/** Upstream parity: tier -> model id -> window (modelsStore shim) -> budget. */
export function resolveRequestBudget({
  modelTier,
  reasoning,
  conversationId,
}: {
  modelTier?: LumoModelTier;
  reasoning?: boolean;
  conversationId?: string;
}): RequestBudget {
  return upstreamResolveRequestBudget({
    modelTier: modelTier ?? "auto",
    reasoning: !!reasoning,
    conversationId,
  });
}
