import { Request, Response } from "express";
import {
  EndpointDependencies,
  OpenAIResponseRequest,
  OpenAIResponse,
  OutputItem,
  MessageOutputItem,
  FunctionCallOutputItem,
  ReasoningOutputItem,
} from "../../types.js";
import { getServerConfig } from "../../../app/config.js";
import { estimatePromptTokens } from "../../../app/token-estimate.js";
import { logger } from "../../../app/logger.js";
import { ResponseEventEmitter } from "./events.js";
import type { Turn } from "../../../lumo-client/index.js";
import type { FinishState } from "../../../lumo-client/types.js";
import type { ConversationId } from "../../../conversations/index.js";
import { generateCallId } from "../../tools/call-id.js";
import { createStreamingToolProcessor } from "../../tools/streaming-processor.js";
import { createToolWireTranslation } from "../../tools/wire-translation.js";
import {
  extractClientToolNames,
  extractClientToolSignatures,
} from "../../tools/prefix.js";
import {
  buildRequestContext,
  generateResponseId,
  generateItemId,
  mapToolCallsForPersistence,
  mapClientToolCalls,
  tryExecuteCommand,
  setSSEHeaders,
  nowEpoch,
  runCompletionAndPersist,
  attachDisconnectAbort,
  quotaExhaustedErrorBody,
  serverThrottledErrorBody,
  SERVER_THROTTLED_MESSAGE,
  runWithQuotaFailover,
  type QuotaFailoverCallbacks,
  type ToolCallForPersistence,
} from "../shared.js";
import { respondToRouteError } from "../../error-handler.js";
import {
  attachSseDiagnostics,
  streamDebug,
} from "../../../app/stream-debug.js";
import { getMetrics } from "../../../app/metrics.js";
import { resolveRequestTier } from "../../request-prep.js";
import type { FunctionTool } from "../../../proton/chat-completions-body.js";
import { runSkillCompletionLoop } from "../skill-completion.js";
import {
  FINISH_STATE_LIMIT_REACHED,
  FINISH_STATE_SERVER_THROTTLED,
  QUOTA_EXHAUSTED_MESSAGE,
} from "../../../lumo-client/wire-constants.js";

// ── Output building ────────────────────────────────────────────────

interface ToolCall {
  name: string;
  arguments: string | object;
}

interface BuildOutputOptions {
  text: string;
  toolCalls?: ToolCall[] | null;
  itemId?: string;
  reasoning?: string;
  reasoningItemId?: string;
}

function buildOutputItems(options: BuildOutputOptions): OutputItem[] {
  const { text, toolCalls, itemId, reasoning, reasoningItemId } = options;

  const output: OutputItem[] = [];

  if (reasoning) {
    output.push({
      type: "reasoning",
      id: reasoningItemId || generateItemId(),
      status: "completed",
      content: [{ type: "reasoning_text", text: reasoning }],
    } satisfies ReasoningOutputItem);
  }

  const messageItem: MessageOutputItem = {
    type: "message",
    id: itemId || generateItemId(),
    status: "completed",
    role: "assistant",
    content: [
      {
        type: "output_text",
        text,
        annotations: [],
      },
    ],
  };

  output.push(messageItem);

  if (toolCalls && toolCalls.length > 0) {
    for (const toolCall of toolCalls) {
      const argumentsJson =
        typeof toolCall.arguments === "string"
          ? toolCall.arguments
          : JSON.stringify(toolCall.arguments);

      // Reuse the persisted call_id when present.
      const callId =
        "call_id" in toolCall
          ? (toolCall as ToolCallForPersistence).call_id
          : generateCallId(toolCall.name, true);

      output.push({
        type: "function_call",
        // Some clients echo item.id as the next call_id.
        id: callId,
        call_id: callId,
        status: "completed",
        name: toolCall.name,
        arguments: argumentsJson,
      } satisfies FunctionCallOutputItem);
    }
  }

  return output;
}

// ── Response factory ───────────────────────────────────────────────

function createCompletedResponse(
  responseId: string,
  createdAt: number,
  request: OpenAIResponseRequest,
  output: OutputItem[],
  completionTokens?: number,
  usage?: {
    promptTokens?: number;
    cachedTokens?: number;
    reasoningTokens?: number;
  },
): OpenAIResponse {
  const bytes = request.input
    ? Buffer.byteLength(JSON.stringify(request.input), "utf8")
    : 0;
  // Provider-reported prompt size when present; byte estimate only as fallback.
  const inputTokens = usage?.promptTokens ?? estimatePromptTokens(bytes);
  return {
    id: responseId,
    object: "response",
    created_at: createdAt,
    status: "completed",
    completed_at: nowEpoch(),
    error: null,
    incomplete_details: null,
    instructions: request.instructions ?? null,
    max_output_tokens: request.max_output_tokens ?? request.max_tokens ?? null,
    model: request.model || getServerConfig().apiModelName,
    output,
    parallel_tool_calls: false,
    previous_response_id: request.previous_response_id ?? null,
    reasoning: {
      effort: request.reasoning?.effort ?? null,
      summary: null,
    },
    store: request.store ?? false,
    temperature: request.temperature ?? 1.0,
    text: {
      format: {
        type: "text",
      },
    },
    tool_choice: request.tools && request.tools.length > 0 ? "auto" : "none",
    tools: request.tools ?? [],
    top_p: 1.0,
    truncation: "auto",
    usage:
      completionTokens == null
        ? null
        : {
            input_tokens: inputTokens,
            input_tokens_details: { cached_tokens: usage?.cachedTokens ?? 0 },
            output_tokens: completionTokens,
            output_tokens_details: {
              reasoning_tokens: usage?.reasoningTokens ?? 0,
            },
            total_tokens: inputTokens + completionTokens,
          },
    user: request.user ?? null,
    metadata: request.metadata || {},
  };
}

// ── Unified handler ────────────────────────────────────────────────

export async function handleRequest(
  req: Request,
  res: Response,
  deps: EndpointDependencies,
  request: OpenAIResponseRequest,
  turns: Turn[],
  conversationId: ConversationId | undefined,
  streaming: boolean,
  instructions: string | undefined,
  injectInstructionsInto: "first" | "last" | "system",
  clientTools?: FunctionTool[],
  projectName?: string,
  clientCompacted = false,
): Promise<void> {
  const id = generateResponseId();
  const itemId = generateItemId();
  const createdAt = nowEpoch();
  const {
    name: model,
    tier,
    enableReasoning,
    surfaceThinking,
  } = resolveRequestTier(request.model, request.reasoning?.effort);
  const ctx = buildRequestContext(deps, conversationId, request.tools);

  // Streaming setup
  const emitter = streaming ? new ResponseEventEmitter(res) : null;
  if (emitter) {
    setSSEHeaders(res);
    emitter.setDebugLabel(`responses:${id.slice(0, 16)}:${model}`);
    attachSseDiagnostics(res, `responses:${id.slice(0, 16)}:${model}`);
    streamDebug("responses.start", {
      id,
      model,
      conversationId: conversationId ?? null,
      toolCount: request.tools?.length ?? 0,
    });
    emitter.emitResponseCreated(id, createdAt, model);
    emitter.emitResponseInProgress(id, createdAt, model);
    emitter.emitOutputItemAdded(
      {
        id: itemId,
        type: "message",
        role: "assistant",
        status: "in_progress",
        content: [],
      },
      0,
    );
    emitter.emitContentPartAdded(itemId, 0, 0);
  }

  // Client-disconnect abort (ESC/stop): see attachDisconnectAbort.
  const signal = attachDisconnectAbort(req, res);

  logger.debug(
    { hasCustomTools: ctx.hasCustomTools, toolCount: request.tools?.length },
    "[Server] Tool detector state",
  );

  let accumulatedText = "";
  let reasoningText = "";
  let reasoningItemId: string | undefined;
  let reasoningOutputIndex = 1;
  let toolCallsForPersist: ToolCallForPersistence[] | undefined;
  let completionTokens: number | undefined;
  let promptTokens: number | undefined;
  let cachedTokens: number | undefined;
  let reasoningTokens: number | undefined;

  // Check for command before calling Lumo
  const commandResult = await tryExecuteCommand(turns, ctx.commandContext);
  if (commandResult) {
    accumulatedText = commandResult.response;
    emitter?.emitOutputTextDelta(itemId, 0, 0, accumulatedText);
  } else {
    // Normal flow: call Lumo. The shared skeleton (runWithQuotaFailover)
    // owns the reservation-floor pre-flight and the single failover retry.
    let nextOutputIndex = 1;
    // Server-side throttle flag: set inside runAttempt when the canned
    // abort arrives; checked before the success render below.
    let throttled = false;
    // Wire translation (wire-translation.ts): detector accepts the client's
    // names plus their wire aliases; emitted calls return to client space.
    const wireTranslation = createToolWireTranslation(request.tools);
    const newProcessor = () =>
      createStreamingToolProcessor(
        ctx.hasCustomTools,
        {
          emitTextDelta(text) {
            accumulatedText += text;
            emitter?.emitOutputTextDelta(itemId, 0, 0, text);
          },
          emitToolCall(callId, tc) {
            emitter?.emitFunctionCallEvents(
              callId,
              callId,
              tc.name,
              JSON.stringify(tc.arguments),
              nextOutputIndex++,
            );
          },
        },
        extractClientToolNames(request.tools),
        extractClientToolSignatures(request.tools),
        wireTranslation,
      );
    let processor = newProcessor();

    const emitReasoning = (text: string): void => {
      if (!text) return;
      reasoningText += text;
      if (!emitter) return;
      if (!reasoningItemId) {
        reasoningItemId = generateItemId();
        reasoningOutputIndex = nextOutputIndex++;
        emitter.emitOutputItemAdded(
          {
            id: reasoningItemId,
            type: "reasoning",
            status: "in_progress",
            content: [],
          },
          reasoningOutputIndex,
        );
        emitter.emitReasoningPartAdded(
          reasoningItemId,
          reasoningOutputIndex,
          0,
        );
      }
      emitter.emitReasoningTextDelta(
        reasoningItemId,
        reasoningOutputIndex,
        0,
        text,
      );
    };

    /** Quota-exhausted renderer (real hit AND reservation floor): 429
     * rate_limit_error — streaming needs the explicit res.end() (the
     * Responses emitter does not terminate the stream itself). */
    const respondQuotaExhausted = (): void => {
      if (emitter) {
        emitter.emitError(new Error(QUOTA_EXHAUSTED_MESSAGE));
        res.statusCode = 429;
        res.end();
      } else {
        res.status(429).json(quotaExhaustedErrorBody());
      }
    };

    /** Server-side throttle renderer: the canned abort arrived as ordinary
     * content. Same rate-limit shape (agents back off to it) with its own
     * message so logs distinguish tempo intervention from quota wall. */
    const respondServerThrottled = (): void => {
      if (emitter) {
        emitter.emitError(new Error(SERVER_THROTTLED_MESSAGE));
        res.statusCode = 429;
        res.end();
      } else {
        res.status(429).json(serverThrottledErrorBody());
      }
    };

    const clearUsage = (): void => {
      promptTokens = undefined;
      cachedTokens = undefined;
      reasoningTokens = undefined;
    };

    const outcome = await runWithQuotaFailover(
      deps,
      tier,
      conversationId ?? null,
      {
        // Full upstream attempt + post-processing; sets the outer
        // accumulation state (deltas have already streamed by now).
        runAttempt: async () => {
          const result = await runSkillCompletionLoop(
            deps,
            ctx,
            conversationId,
            turns,
            processor,
            {
              instructions,
              injectInstructionsInto,
              modelTier: tier,
              enableReasoning,
              onReasoning: surfaceThinking ? emitReasoning : undefined,
              clientTools,
              conversationId: conversationId ?? null,
              projectName,
              streamText: streaming
                ? (t: string) => emitter?.emitOutputTextDelta(itemId, 0, 0, t)
                : undefined,
              signal,
              clientCompacted,
            },
          );
          // Server-side throttle: remember it for the render phase below —
          // the canned abort must surface as a rate-limit-shaped error, not
          // as a clean "stop" the agent would treat as success.
          if (result.finishState === FINISH_STATE_SERVER_THROTTLED) {
            throttled = true;
          }

          if (surfaceThinking && !streaming && result.reasoning) {
            reasoningText = result.reasoning;
            reasoningItemId = reasoningItemId || generateItemId();
          }
          toolCallsForPersist = mapToolCallsForPersistence(
            processor.toolCallsEmitted.length > 0
              ? processor.toolCallsEmitted
              : (mapClientToolCalls(result.clientToolCalls) ?? []),
          );
          // Native-path client tool calls bypass the processor's
          // emitToolCall callback; emit their function_call events here.
          if (
            emitter &&
            processor.toolCallsEmitted.length === 0 &&
            toolCallsForPersist
          ) {
            for (const tc of toolCallsForPersist) {
              emitter.emitFunctionCallEvents(
                tc.call_id,
                tc.call_id,
                tc.name,
                tc.arguments,
                nextOutputIndex++,
              );
            }
          }
          completionTokens = result.usage?.completion_tokens;
          promptTokens =
            result.clientPromptTokens ?? result.usage?.prompt_tokens;
          cachedTokens = result.usage?.prompt_tokens_details?.cached_tokens;
          reasoningTokens =
            result.usage?.completion_tokens_details?.reasoning_tokens;
          // The skeleton inspects only the wall bit; the render phase below
          // keys off the real per-attempt state.
          return result.finishState ?? "stop";
        },
        // Floor sentinel: never calls upstream; clears whatever a prior
        // attempt left so the 429 renders from clean state.
        runFloor: () => {
          toolCallsForPersist = undefined;
          completionTokens = undefined;
          clearUsage();
          return FINISH_STATE_LIMIT_REACHED;
        },
        isQuotaWall: (fs) => fs === FINISH_STATE_LIMIT_REACHED,
        // Preserved from the inlined loop: a retry only proceeds while the
        // streaming emitter is live and nothing has been emitted yet.
        canRetry: () =>
          !!emitter &&
          !accumulatedText &&
          !toolCallsForPersist &&
          !reasoningText,
        // A second attempt on the failover account: reset accumulation state
        // so nothing from the quota-dead run leaks into the retried one.
        resetForRetry: () => {
          accumulatedText = "";
          reasoningText = "";
          reasoningItemId = undefined;
          reasoningOutputIndex = 1;
          toolCallsForPersist = undefined;
          completionTokens = undefined;
          clearUsage();
          nextOutputIndex = 1;
          processor = newProcessor();
        },
        respondExhausted: respondQuotaExhausted,
        respondError: (error) => {
          // The Responses emitter does not terminate the stream itself;
          // end() stays with the caller.
          if (emitter) {
            respondToRouteError(res, error, { emitter });
            res.end();
          } else {
            respondToRouteError(res, error, { req });
          }
        },
      } satisfies QuotaFailoverCallbacks<FinishState>,
    );
    if (outcome === undefined) return; // exhausted or errored: rendered
    if (throttled) {
      respondServerThrottled();
      return;
    }
  }

  try {
    const output = buildOutputItems({
      text: accumulatedText,
      itemId,
      toolCalls: toolCallsForPersist,
      reasoning: surfaceThinking ? reasoningText || undefined : undefined,
      reasoningItemId,
    });
    const response = createCompletedResponse(
      id,
      createdAt,
      request,
      output,
      completionTokens,
      { promptTokens, cachedTokens, reasoningTokens },
    );

    if (emitter) {
      if (reasoningItemId && reasoningText) {
        emitter.emitReasoningTextDone(
          reasoningItemId,
          reasoningOutputIndex,
          0,
          reasoningText,
        );
        emitter.emitReasoningPartDone(
          reasoningItemId,
          reasoningOutputIndex,
          0,
          reasoningText,
        );
        emitter.emitOutputItemDone(
          {
            id: reasoningItemId,
            type: "reasoning",
            status: "completed",
            content: [{ type: "reasoning_text", text: reasoningText }],
          },
          reasoningOutputIndex,
        );
      }
      emitter.emitOutputTextDone(itemId, 0, 0, accumulatedText);
      emitter.emitContentPartDone(itemId, 0, 0, accumulatedText);
      emitter.emitOutputItemDone(
        {
          id: itemId,
          type: "message",
          role: "assistant",
          status: "completed",
          content: [
            { type: "output_text", text: accumulatedText, annotations: [] },
          ],
        },
        0,
      );
      emitter.emitResponseCompleted(response);
      res.end();
    } else {
      res.json(response);
    }
  } catch (error) {
    // Same non-terminating emitter contract as above.
    if (emitter) {
      respondToRouteError(res, error, { emitter });
      res.end();
    } else {
      respondToRouteError(res, error, { req });
    }
  }
}
