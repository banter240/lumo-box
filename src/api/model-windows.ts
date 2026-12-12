/**
 * Real per-model context windows from Proton (GET ai/v1/models).
 *
 * Proton exposes each model's `max_context_length` on its OpenAI-compatible
 * models endpoint (upstream lumo-api-client core/network.ts fetchModels +
 * LumoApiModel). Advertising a hardcoded window made clients (OpenCode) size
 * their compaction budgets against a phantom, compacting far too late — the
 * "58% at 150k" mystery: OpenCode trusted our advertised 262144.
 *
 * We read it with a plain relative fetch: the global fetch adapter
 * (shims/fetch-adapter.ts) routes `/api/*` through the authenticated Api.
 * Auth dependency is soft: on failure we serve nothing and callers fall
 * back to the MODELS.CONTEXT_WINDOW constant.
 *
 * Provenance: upstream fetchModels (packages/lumo/src/lib/lumo-api-client/
 * core/network.ts:70) — same endpoint, same response shape; our divergence
 * is only the transport (direct fetch instead of a Proton Api closure,
 * because lumo-box runs headless with the adapter installed).
 */

import type { LumoApiModel } from "@lumo/types-api.js";
import { logger } from "../app/logger.js";

/** Live table id -> max_context_length; undefined until fetched. */
let liveWindows: Map<string, number> | undefined;

/** Whether a fetch has been attempted this process (retry on demand). */
let lastAttemptMs = 0;
const RETRY_INTERVAL_MS = 10 * 60 * 1000;

interface ModelsListResponse {
  object: "list";
  data?: LumoApiModel[];
}

function parseList(payload: unknown): Map<string, number> | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const data = (payload as ModelsListResponse).data;
  if (!Array.isArray(data)) return undefined;
  const table = new Map<string, number>();
  for (const model of data) {
    if (
      typeof model?.id === "string" &&
      typeof model.max_context_length === "number" &&
      Number.isFinite(model.max_context_length) &&
      model.max_context_length > 0
    ) {
      table.set(model.id, model.max_context_length);
    }
  }
  return table.size > 0 ? table : undefined;
}

/**
 * Fetch the live table once per process (or again after RETRY_INTERVAL_MS).
 * Never throws: unavailable windows just leave the fallback in charge.
 */
export async function refreshModelWindows(): Promise<void> {
  const now = Date.now();
  if (liveWindows && now - lastAttemptMs < RETRY_INTERVAL_MS) return;
  lastAttemptMs = now;
  try {
    // Relative URL: the fetch adapter authenticates every /api/* call.
    const response = await fetch("/api/ai/v1/models", {
      method: "GET",
      headers: { "Content-Type": "application/json" },
    });
    if (!response.ok) {
      logger.debug(
        { status: response.status },
        "models: live window fetch not ok — keeping constant fallback",
      );
      return;
    }
    const parsed = parseList(await response.json());
    if (parsed) {
      liveWindows = parsed;
      logger.info(
        { count: parsed.size },
        "models: live context windows loaded",
      );
    }
  } catch (error) {
    logger.debug(
      { error: String(error) },
      "models: live window fetch failed — keeping constant fallback",
    );
  }
}

/**
 * Context window for one advertised model id: the live per-model value when
 * Proton reported one (direct id match; apertus/lumo tiers share the ids we
 * advertise), otherwise the calibrated fallback constant.
 */
export function contextWindowFor(modelId: string, fallback: number): number {
  return liveWindows?.get(modelId) ?? fallback;
}

/** Test hook: inject/clear the live table without network. */
export function __setLiveWindowsForTest(table?: Map<string, number>): void {
  liveWindows = table;
}
