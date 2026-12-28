import { randomUUID } from "crypto";
import type { Response } from "express";
import { getCustomToolsConfig } from "../../app/config.js";
import type { FunctionTool } from "../../proton/chat-completions-body.js";
import { generateCallId } from "../tools/call-id.js";
import { shouldRequestTitle, storeForRequest } from "../request-prep.js";
import { isCompactionSummaryRequest } from "../../lumo-client/compaction-formats.js";
import { getMetrics } from "../../app/metrics";
import { logger } from "../../app/logger.js";
import { clientDisconnectedError } from "../../app/const.js";
import type { CommandContext } from "../../app/commands.js";
import type {
  EndpointDependencies,
  OpenAITool,
  OpenAIToolCall,
} from "../types.js";
import type { ConversationId } from "../../conversations/types.js";
import type {
  ConversationStore,
  FallbackStore,
} from "../../conversations/index.js";
import type {
  ChatResult,
  AssistantMessageData,
  LumoUsage,
  LumoClient,
  Turn,
} from "../../lumo-client/index.js";
import type { LumoModelTier } from "../../lumo-client/types.js";
import type { OpenAIChatResponse } from "../types.js";
import type { Request } from "express";
import {
  FAILOVER_RETRY_DELAY_MS,
  OPENAI_ERROR_TYPE_RATE_LIMIT,
  QUOTA_EXHAUSTED_MESSAGE,
  WIRE_ERROR_CODE_LIMIT_REACHED,
} from "../../lumo-client/wire-constants.js";
import { jittered } from "../../auth/accounts/quota-reprobe.js";
import { backoffSleep } from "../../lumo-client/pacer.js";

// Re-export for convenience
export { tryExecuteCommand, type CommandResult } from "../../app/commands.js";

/** Per-route hooks for runWithQuotaFailover. `R` is the upstream attempt
 * result (ChatResult-shaped: carries finishState). */
export interface QuotaFailoverCallbacks<R> {
  /** Runs ONE upstream attempt (full skill-completion pipeline); resolves
   * with the route's own result type. Throws on transport/route errors. */
  runAttempt: () => Promise<R>;
  /** Reservation-floor stand-in for runAttempt: no upstream call,
   * returns a wall-marker result (finishState = limit reached). */
  runFloor: () => R;
  /** True when the attempt hit the quota wall (real 429 or floor). */
  isQuotaWall: (result: R) => boolean;
  /** Retry eligibility: false when ANYTHING was already written to the
   * client (a retry would duplicate output) — streaming envelopes cannot
   * be taken back. */
  canRetry: () => boolean;
  /** Reset per-attempt accumulation state before the retry runs. */
  resetForRetry: () => void;
  /** Final quota-exhausted response (stream error event or 429 JSON).
   * Omitted when the caller renders exhaustion itself from the returned
   * result (chat-completions keys its render phase off finishState). */
  respondExhausted?: () => void;
  /** Route error path (emitter-aware); finishes the response. */
  respondError: (error: unknown) => void;
}

/** Shared skeleton for the quota failover retry: a quota-walled first
 * attempt with NOTHING emitted yet retries exactly once on the failover
 * account (deps.accountFailover, multi-account only), after a jittered
 * breather — the failover just re-booted the whole session on the new
 * account, and a fixed-gap retry would stamp an identical deterministic
 * shape on every quota wall. A second wall falls through to the 429.
 * Returns the successful attempt's result, or undefined once the
 * response has been rendered (exhausted or error). */
export async function runWithQuotaFailover<R>(
  deps: EndpointDependencies,
  tier: string,
  conversationId: string | null | undefined,
  callbacks: QuotaFailoverCallbacks<R>,
): Promise<R | undefined> {
  for (let attempt = 0; ; attempt++) {
    if (attempt > 0) callbacks.resetForRetry();
    // The whole iteration sits in the route-error net (floor check,
    // attempt, failover probe, sleep).
    try {
      // Reservation-floor pre-flight (auth quota floors): when the user
      // reserves quota on the serving account for OTHER clients (phone
      // app, web), stop BEFORE calling upstream and render the exact
      // same quota-exhausted outcome — agents keep their auto backoff
      // and repeat behavior instead of burning reserved quota.
      const floorHit = await deps.quotaFloorCheck?.(tier, conversationId);
      let result: R;
      if (floorHit?.depleted) {
        logger.info(
          { bucket: floorHit.bucket, remaining: floorHit.remaining },
          "Reservation floor reached — not calling upstream",
        );
        result = callbacks.runFloor();
      } else {
        result = await callbacks.runAttempt();
      }
      if (callbacks.isQuotaWall(result)) {
        // The failover probe runs whenever the route's eligibility guard
        // passes; the probe itself decides retry-or-not on the attempt
        // counter.
        if (callbacks.canRetry()) {
          const nextId = await deps.accountFailover?.();
          if (nextId && attempt === 0) {
            await backoffSleep(jittered(FAILOVER_RETRY_DELAY_MS));
            continue;
          }
        }
        if (callbacks.respondExhausted) {
          callbacks.respondExhausted();
          return undefined;
        }
        return result;
      }
      return result;
    } catch (error) {
      callbacks.respondError(error);
      return undefined;
    }
  }
}

/** SSOT quota-exhausted error body: the OpenAI rate_limit_error shape so
 * agents back off instead of treating the quota wall as success. Shared
 * by the non-streaming 429s of both routes and the streaming SSE chunk. */
export function quotaExhaustedErrorBody(): {
  error: { message: string; type: string; code: string };
} {
  return {
    error: {
      message: QUOTA_EXHAUSTED_MESSAGE,
      type: OPENAI_ERROR_TYPE_RATE_LIMIT,
      code: WIRE_ERROR_CODE_LIMIT_REACHED,
    },
  };
}

/** Server-side throttle error body: the canned abort ("...repeated errors
 * while using my tools...") arrived as ordinary content. Same rate-limit
 * shape as the quota wall — agents know how to back off to it — but its
 * own code/message so logs distinguish a burned bucket from a tempo
 * intervention. Streaming routes emit this through emitRateLimit-style
 * chunks; non-streaming ones as a 429. */
export const SERVER_THROTTLED_MESSAGE =
  "Upstream served a server-side intervention (canned abort about repeated tool errors). " +
  "Likely request-tempo throttle. Back off before retrying.";

export function serverThrottledErrorBody(): {
  error: { message: string; type: string; code: string };
} {
  return {
    error: {
      message: SERVER_THROTTLED_MESSAGE,
      type: OPENAI_ERROR_TYPE_RATE_LIMIT,
      code: WIRE_ERROR_CODE_LIMIT_REACHED,
    },
  };
}

/** Attach the client-disconnect abort (ESC/stop in the host UI): the
 * agent drops the connection, but the generation must not keep
 * streaming "to nobody" upstream — it burns tokens and HOLDS THE
 * CONVERSATION LANE in the request queue, so the user's follow-up waits
 * behind a turn nobody is reading. req "close" fires for both the
 * non-streaming and SSE path once the client goes away; the AbortSignal
 * travels chatWithHistory -> runCompletion -> postWithRetry -> fetch. */
export function attachDisconnectAbort(
  req: Request,
  res: { writableEnded: boolean },
): AbortSignal {
  const abortController = new AbortController();
  req.on("close", () => {
    // Responses are already fully written: nothing to abort.
    if (res.writableEnded) return;
    abortController.abort(clientDisconnectedError());
  });
  return abortController.signal;
}

/** Tool call with call_id for persistence and response building. */
export interface ToolCallForPersistence {
  name: string;
  arguments: string;
  call_id: string;
}

/**
 * Map emitted tool calls to format needed for persistence.
 * Returns undefined if no tool calls were emitted.
 */
export function mapToolCallsForPersistence(
  toolCallsEmitted: OpenAIToolCall[],
): ToolCallForPersistence[] | undefined {
  if (toolCallsEmitted.length === 0) return undefined;
  return toolCallsEmitted.map((tc) => ({
    name: tc.function.name,
    arguments: tc.function.arguments,
    call_id: tc.id,
  }));
}

/** Native-path client tool calls from the LumoClient result as OpenAI
 * tool calls; the routes map legacy processor emissions elsewhere.
 * Upstream parity: prefer the call id the frame actually carried (echoed
 * back on function_call_output, recognized by Lumo); only mint a fresh
 * one when the stream gave us none. */
export function mapClientToolCalls(
  calls: Array<{ name: string; arguments: unknown; id?: string }> | undefined,
): OpenAIToolCall[] | undefined {
  if (!calls?.length) return undefined;
  return calls.map((tc) => ({
    id:
      typeof tc.id === "string" && tc.id.length > 0
        ? tc.id
        : generateCallId(tc.name, true),
    type: "function" as const,
    function: {
      name: tc.name,
      arguments: JSON.stringify(tc.arguments),
    },
  }));
}

export interface RequestContext {
  hasCustomTools: boolean;
  commandContext: CommandContext;
  requestTitle: boolean;
  /** Origin the client used to reach the box; generated image links point
   * at `${imageBaseUrl}/images/...` when present. */
  imageBaseUrl?: string;
}
/** OpenAI-style usage passthrough; prompt_tokens is the estimate fallback
 * when Proton's usage chunk carried none. `promptTokens` overrides the
 * provider value (normalized against multiplied bookings) and then also
 * fixes total_tokens, which the provider total would otherwise keep at the
 * multiplied figure. */
export function toOpenAIChatUsage(
  usage?: LumoUsage,
  promptTokens?: number,
): OpenAIChatResponse["usage"] | undefined {
  if (usage?.completion_tokens == null) return undefined;

  const providerPromptTokens = usage.prompt_tokens ?? 0;
  const prompt = promptTokens ?? providerPromptTokens;
  // Prefer Proton's own total when present and the prompt is the provider's
  // own figure; otherwise sum, so an overridden prompt is not paired with
  // a total that still includes the multiplied count.
  return {
    prompt_tokens: prompt,
    completion_tokens: usage.completion_tokens,
    total_tokens:
      promptTokens === undefined &&
      typeof usage.total_tokens === "number" &&
      providerPromptTokens > 0
        ? usage.total_tokens
        : prompt + usage.completion_tokens,
  };
}

export { resolveInjectInto } from "../request-prep.js";

export function buildRequestContext(
  deps: EndpointDependencies,
  conversationId: ConversationId | undefined,
  tools?: OpenAITool[],
  imageBaseUrl?: string,
): RequestContext {
  const serverToolsConfig = getCustomToolsConfig();
  return {
    hasCustomTools: serverToolsConfig.enabled && !!tools && tools.length > 0,
    commandContext: {
      syncInitialized: deps.syncInitialized ?? false,
      conversationId,
      authManager: deps.authManager,
    },
    requestTitle: shouldRequestTitle(deps, conversationId),
    imageBaseUrl: safeImageBaseUrl(imageBaseUrl),
  };
}

/** Only a plain scheme://host[:port] origin (plus an optional path prefix)
 * is accepted into a markdown link; anything else (spaces, quotes, parens)
 * could break the markdown or smuggle markup into the reply. */
function safeImageBaseUrl(origin: string | undefined): string | undefined {
  if (!origin) return undefined;
  return /^https?:\/\/[A-Za-z0-9.\-:\[\]]+(?:\/[A-Za-z0-9._\-/]*)?$/.test(
    origin,
  )
    ? origin
    : undefined;
}

/** Origin the browser used to reach the box, behind a reverse proxy too:
 * X-Forwarded-Host/-Prefix when present, else the request's own origin. The
 * ingress front (HA app) sets both, so generated-image links stay clickable
 * in the Home Assistant panel. */
export function imageBaseUrlFor(req: {
  headers: Record<string, string | string[] | undefined>;
}): string {
  const first = (v: string | string[] | undefined) =>
    (Array.isArray(v) ? v[0] : v)?.split(",")[0]?.trim() ?? "";
  const host =
    first(req.headers["x-forwarded-host"]) || first(req.headers.host);
  const proto = first(req.headers["x-forwarded-proto"]) || "http";
  const prefix = first(req.headers["x-forwarded-prefix"]).replace(/\/+$/, "");
  if (!host) return "";
  return `${proto}://${host}${prefix}`;
}

/** Run the queued completion and persist title + assistant turn.
 * Shared by both OpenAI routes; emit/error shaping stays with the callers. */
export async function runCompletionAndPersist(
  deps: EndpointDependencies,
  ctx: RequestContext,
  conversationId: ConversationId | undefined,
  turns: Turn[],
  processor: {
    onChunk: (c: string) => void;
    finalize(): void;
    toolCallsEmitted: OpenAIToolCall[];
  },
  options: {
    instructions?: string;
    injectInstructionsInto?: "first" | "last" | "system";
    modelTier: LumoModelTier;
    enableReasoning: boolean;
    onReasoning?: (content: string) => void;
    clientTools?: FunctionTool[];
    /** Threads through for per-conversation budget calibration. Null and
     * undefined both mean stateless (mapping keeps shared.ts strict). */
    conversationId?: string | null;
    /** Per-request project (x-lumo-project): new conversations land in the
     * project's space instead of the default one. */
    projectName?: string;
    /** Aborts the upstream generation when the requesting client
     * disconnects (ESC/stop). Threads to the queued fetch. */
    signal?: AbortSignal;
    /** The client compacted its own history on this request (not a rewind). */
    clientCompacted?: boolean;
  },
): Promise<ChatResult> {
  const result = await deps.queue.add(
    async () => {
      // Per-tier routing (bucket mode): resolve the serving account for
      // this tier+conversation — affinity first, pointer second. Account
      // mode resolves null and keeps the booted client (classic path).
      const routed = options.modelTier
        ? await deps.resolveRequestAccount?.(
            options.modelTier,
            options.conversationId ?? conversationId ?? null,
          )
        : null;
      const client = routed?.client ?? deps.lumoClient!;
      return client.chatWithHistory(turns, processor.onChunk, {
        requestTitle: ctx.requestTitle,
        instructions: options.instructions,
        injectInstructionsInto: options.injectInstructionsInto,
        modelTier: options.modelTier,
        enableReasoning: options.enableReasoning,
        onReasoning: options.onReasoning,
        coachAnnounceWithoutTool: ctx.hasCustomTools,
        useNativeTools: true,
        clientTools: options.clientTools,
        conversationId: options.conversationId ?? conversationId ?? undefined,
        signal: options.signal,
        clientCompacted: options.clientCompacted,
        imageBaseUrl: ctx.imageBaseUrl,
        // Per-identity pacing: a bucket-routed request paces on ITS
        // account's lane so two concurrent serving accounts never
        // interleave each other's burst state.
        pacerLane: routed?.pacerLane,
      });
    },
    // Serialize per conversation; stateless requests (undefined) only
    // contend for the global concurrency budget.
    conversationId,
  );

  logger.debug("[Server] Stream completed");
  processor.finalize();
  const store = storeForRequest(deps, options.projectName);
  persistTitle(result, store, conversationId);
  // Native-path client tool calls bypass the processor's emitToolCall
  // callback and only exist in result.clientToolCalls. They must count as
  // custom tool calls here too: the client replays assistant(tool_call) +
  // tool_result on the next request, and persisting our own assistant turn
  // alongside it caused the "Message conflict at index 1" divergence.
  const persistedToolCalls =
    processor.toolCallsEmitted.length > 0
      ? processor.toolCallsEmitted
      : (mapClientToolCalls(result.clientToolCalls) ?? []);
  // The reply to an agent's compaction-summary request is the client's next
  // checkpoint; the client never replays it as a chat turn (it wraps the
  // summary in a checkpoint user message instead). Persisting it would put
  // a turn in the store that the client's next request lacks.
  if (!isCompactionSummaryRequest(turns)) {
    persistAssistantTurn(
      store,
      conversationId,
      result.message,
      mapToolCallsForPersistence(persistedToolCalls),
    );
  }
  getMetrics()?.lumoCompletionsTotal.inc({
    tier: options.modelTier,
    reasoning: options.enableReasoning ? "true" : "false",
  });
  // Turn accounting: one metric per assistant response (= one billed
  // message), keyed by how it ended. "stop" is the full-turn case the
  // batching instructions aim to maximize per request.
  getMetrics()?.turnsTotal.inc({
    finish_state: result.finishState ?? "unknown",
  });
  // Balanced drain: switch opportunistically after turns end.
  deps.maybeRebalance?.(options.modelTier);
  return result;
}

/** Persist title if Lumo generated one. No-op for stateless requests. */
export function persistTitle(
  result: ChatResult,
  store: ConversationStore | FallbackStore | undefined,
  conversationId: ConversationId | undefined,
): void {
  if (!conversationId || !result.title || !store) return;
  store.setTitle(conversationId, result.title); // Already processed by LumoClient
}

/**
 * Persist an assistant turn.
 *
 * When custom tool calls are present, we skip persistence entirely. The client (e.g. Home Assistant)
 * will send the assistant message back with the tool output in the next request, and
 * appendMessages() will handle it via ID-based deduplication. This avoids order mismatches
 * between what we persist and what the client sends back.
 *
 * Native tool calls (web_search, weather, etc.) are handled differently - they are executed
 * server-side by Lumo, so we persist them immediately with the tool call/result data.
 * The message data (including JSON-serialized tool call) comes from ChatResult.message.
 */
export function persistAssistantTurn(
  storeOrDeps:
    ConversationStore | FallbackStore | EndpointDependencies | undefined,
  conversationId: ConversationId | undefined,
  message: AssistantMessageData,
  customToolCalls?: Array<{ name: string; arguments: string; call_id: string }>,
): void {
  // Legacy callers passed the EndpointDependencies bundle; unwrap.
  const store =
    storeOrDeps && "conversationStore" in storeOrDeps
      ? storeOrDeps.conversationStore
      : (storeOrDeps as ConversationStore | FallbackStore | undefined);
  if (conversationId && store) {
    // Custom tool calls: skip persistence (client will send back)
    if (customToolCalls && customToolCalls.length > 0) {
      return;
    }

    // Persist message (with or without native tool data)
    store.appendAssistantResponse(conversationId, message);
  } else {
    // Stateless: track metric only (no persistence)
    getMetrics()?.messagesTotal.inc({ role: "assistant" });
  }
}

/** Unix epoch seconds — the one clock source for API timestamps. */
export function nowEpoch(): number {
  return Math.floor(Date.now() / 1000);
}

/** Generate a response ID (`resp-xxx`). */
export function generateResponseId(): string {
  return `resp-${randomUUID()}`;
}

/** Generate an output item ID (`item-xxx`). */
export function generateItemId(): string {
  return `item-${randomUUID()}`;
}

/** Generate a function call item ID (`fc-xxx`). */
export function generateFunctionCallId(): string {
  return `fc-${randomUUID()}`;
}

/** Generate a chat completion ID (`chatcmpl-xxx`). */
export function generateChatCompletionId(): string {
  return `chatcmpl-${randomUUID()}`;
}

/** True when the bridge encrypts completions to Proton with U2L (per-request
 * reality, unlike Proton's lumo-code which derives its banner purely from its
 * local provider config). Surfaced as an `encrypted` flag on the SSE deltas —
 * the same body-level wire pattern Proton's API uses — so any client can see
 * whether the hop box→Proton is encrypted. */
export function u2lActive(deps: { lumoClient?: LumoClient | null }): boolean {
  return deps.lumoClient?.u2lEnabled === true;
}

/** Set standard SSE headers on the response. disableProxyBuffering adds
 * X-Accel-Buffering: no (intermediate proxies must not batch the stream). */
export function setSSEHeaders(
  res: Response,
  disableProxyBuffering = false,
): void {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  if (disableProxyBuffering) {
    res.setHeader("X-Accel-Buffering", "no");
  }
}
