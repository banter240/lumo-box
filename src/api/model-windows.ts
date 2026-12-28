/**
 * Live per-model context windows from Proton (GET ai/v1/models).
 *
 * Proton exposes each model's `max_context_length` on its OpenAI-compatible
 * models endpoint. This table is the single source of truth for every
 * context-window figure the box uses: the request budget, the modelsStore
 * shim and the `/v1/models` card. Anything outside the box that needs the
 * window (client configs, providers.json, omo models.json) reads it from
 * `/v1/models` — no config carries a copy.
 *
 * The relative fetch runs through the global fetch adapter
 * (shims/fetch-adapter.ts), which routes `/api/*` through the authenticated
 * Api. Until the first successful fetch (and whenever it fails) callers fall
 * back to MODELS.CONTEXT_WINDOW.
 */

import type { LumoApiModel } from "@lumo/types-api.js";
import { logger } from "../app/logger.js";

/** Live table id -> max_context_length; undefined until fetched. */
let liveWindows: Map<string, number> | undefined;

/** Timestamp of the last fetch attempt (0 = none yet this process). */
let lastAttemptMs = 0;
/** Interval between background refreshes. */
const REFRESH_INTERVAL_MS = 60 * 60 * 1000;
/** Random spread added to each interval so parallel slots never fetch in lockstep. */
const REFRESH_JITTER_MS = 10 * 60 * 1000;
/** Minimum gap between on-demand fetch attempts (failed fetches retry late). */
const MIN_ATTEMPT_GAP_MS = 10 * 60 * 1000;
let refreshTimer: NodeJS.Timeout | undefined;
let inflight: Promise<void> | undefined;
/** True while an authenticated session exists; nothing is fetched without one. */
let authReady = false;

function scheduleRefresh(): void {
  if (!authReady) return;
  const delay =
    REFRESH_INTERVAL_MS + Math.floor(Math.random() * REFRESH_JITTER_MS);
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined;
    void refreshModelWindows();
    scheduleRefresh();
  }, delay);
  refreshTimer.unref();
}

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
 * Fetch the live table now. Never throws: unavailable windows just leave the
 * fallback in charge. Concurrent calls share one request.
 */
export function refreshModelWindows(): Promise<void> {
  if (inflight) return inflight;
  lastAttemptMs = Date.now();
  inflight = (async () => {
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
        // An auth rejection means the session behind this fetch is gone
        // (expired/invalidated): stop polling until the next login/switch
        // calls startModelWindowRefresh again.
        if (response.status === 401 || response.status === 403) {
          stopModelWindowRefresh();
        }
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
    } finally {
      inflight = undefined;
    }
  })();
  return inflight;
}

/**
 * Refresh when the table is missing or older than the retry gap. Never
 * throws; used by `/v1/models` so a pre-auth process heals on its own.
 */
export async function ensureModelWindows(): Promise<void> {
  if (!authReady) return;
  if (lastAttemptMs && Date.now() - lastAttemptMs < MIN_ATTEMPT_GAP_MS) return;
  await refreshModelWindows();
}

/**
 * Start the periodic refresh (idempotent). Call after auth is established and
 * on every account switch: the model list is per account, so a switch drops
 * the previous account's numbers and fetches fresh ones.
 */
export function startModelWindowRefresh(force = false): void {
  authReady = true;
  // An account switch changes the per-account model list: drop the old
  // numbers and fetch immediately instead of trusting them for an hour.
  if (force) {
    liveWindows = undefined;
    lastAttemptMs = 0;
  }
  if (!liveWindows) void refreshModelWindows();
  if (refreshTimer) return;
  scheduleRefresh();
}

export function stopModelWindowRefresh(): void {
  authReady = false;
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
  }
}

/** Last fetch attempt timestamp (0 = never). */
export function lastModelWindowAttemptMs(): number {
  return lastAttemptMs;
}

/** Whether a live table is loaded. */
export function hasLiveWindows(): boolean {
  return liveWindows !== undefined;
}

/**
 * Context window for one advertised model id: the live per-model value when
 * Proton reported one, otherwise the fallback constant.
 */
export function contextWindowFor(modelId: string, fallback: number): number {
  return liveWindows?.get(modelId) ?? fallback;
}

/** Test hook: inject/clear the live table without network. */
export function __setLiveWindowsForTest(table?: Map<string, number>): void {
  liveWindows = table;
}
