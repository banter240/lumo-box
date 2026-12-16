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
import { backoffSleep } from "../../../lumo-client/pacer.js";
import type { ConversationId } from "../../../conversations/index.js";
import { generateCallId } from "../../tools/call-id.js";
import { createStreamingToolProcessor } from "../../tools/streaming-processor.js";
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
  type ToolCallForPersistence,
} from "../shared.js";
import { respondToRouteError } from "../../error-handler.js";
import { getMetrics } from "../../../app/metrics.js";
import { resolveRequestTier } from "../../request-prep.js";
import type { FunctionTool } from "../../../proton/chat-completions-body.js";
import { runSkillCompletionLoop } from "../skill-completion.js";
import {
  FAILOVER_RETRY_DELAY_MS,
  FINISH_STATE_LIMIT_REACHED,
  OPENAI_ERROR_TYPE_RATE_LIMIT,
  QUOTA_EXHAUSTED_MESSAGE,
  WIRE_ERROR_CODE_LIMIT_REACHED,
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

      // Use pre-generated call_id if available, otherwise generate new one
      const callId =
        "call_id" in toolCall
          ? (toolCall as ToolCallForPersistence).call_id
          : generateCallId(toolCall.name, true);

      output.push({
        type: "function_call",
        // Same value for id and call_id: some clients echo item.id as the next call_id.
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
): OpenAIResponse {
  const bytes = request.input
    ? Buffer.byteLength(JSON.stringify(request.input), "utf8")
    : 0;
  const estimatedInputTokens = estimatePromptTokens(
    bytes,
    getServerConfig().promptTokenEstimation,
    getServerConfig().promptTokenEstimationFactor ?? 1.0,
  );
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
            input_tokens: estimatedInputTokens,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: completionTokens,
            output_tokens_details: { reasoning_tokens: 0 },
            total_tokens: estimatedInputTokens + completionTokens,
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

  // Client-disconnect abort (ESC/stop in the host UI): see the chat
  // completions route — same rationale (token burn + lane hold) and same
  // chain, this handler just speaks the Responses wire shape.
  const abortController = new AbortController();
  req.on("close", () => {
    if (res.writableEnded) return;
    abortController.abort(
      new Error("Client disconnected; generation cancelled"),
    );
  });
  const signal = abortController.signal;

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

  // Check for command before calling Lumo
  const commandResult = await tryExecuteCommand(turns, ctx.commandContext);
  if (commandResult) {
    accumulatedText = commandResult.response;
    emitter?.emitOutputTextDelta(itemId, 0, 0, accumulatedText);
  } else {
    // Normal flow: call Lumo. May run TWICE: after a quota-exhausted first
    // finish, a non-streaming request with nothing emitted yet retries ONCE
    // on the failover account (deps.accountFailover, multi-account only);
    // streaming requests cannot retry (the SSE envelope is already out).
    for (let attempt = 0; ; attempt++) {
      let nextOutputIndex = 1;
      const processor = createStreamingToolProcessor(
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
      );

      const emitReasoning = (text: string) => {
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

      try {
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
          },
        );

        if (surfaceThinking && !streaming && result.reasoning) {
          reasoningText = result.reasoning;
          reasoningItemId = reasoningItemId || generateItemId();
        }
        toolCallsForPersist = mapToolCallsForPersistence(
          processor.toolCallsEmitted.length > 0
            ? processor.toolCallsEmitted
            : (mapClientToolCalls(result.clientToolCalls) ?? []),
        );
        // Native-path client tool calls accumulate in the client result and
        // bypass the processor's emitToolCall callback, so their function_call
        // events were never sent on this stream. The legacy path already
        // emitted live (toolCallsEmitted non-empty).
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

        // Quota exhausted: end as a recognizable rate-limit error instead of a
        // clean response.completed — agents would fire the next request
        // immediately against the exhausted bucket (webapp pauses instead).
        if (result.finishState === FINISH_STATE_LIMIT_REACHED) {
          // Quota failover (multi-account), NON-STREAMING ONLY: the streaming
          // path has already emitted response.created and friends, so a retry
          // would duplicate the envelope — it surfaces the 429 instead. Retry
          // exactly once on the next stored account when nothing else was
          // produced yet; never chain on a second quota hit.
          if (
            !emitter &&
            !accumulatedText &&
            !toolCallsForPersist &&
            !reasoningText
          ) {
            const nextId = await deps.accountFailover?.();
            if (nextId && attempt === 0) {
              // Breather between switch and retry: the failover just
              // re-booted the whole session on the new account (token
              // refresh, key manager, fetch adapter); hammering the very
              // next upstream call immediately doubles the burst Proton
              // sees from this box.
              await backoffSleep(FAILOVER_RETRY_DELAY_MS);
              // Reset per-attempt state and run the whole normal flow again
              // on the newly activated account; a second quota hit falls
              // through to the 429 below (never chained).
              accumulatedText = "";
              reasoningText = "";
              reasoningItemId = undefined;
              reasoningOutputIndex = 1;
              toolCallsForPersist = undefined;
              completionTokens = undefined;
              continue;
            }
          }
          if (emitter) {
            // Responses-API error event, then end (caller owns res.end()).
            emitter.emitError(new Error(QUOTA_EXHAUSTED_MESSAGE));
            res.statusCode = 429;
            res.end();
          } else {
            res.status(429).json({
              error: {
                message: QUOTA_EXHAUSTED_MESSAGE,
                type: OPENAI_ERROR_TYPE_RATE_LIMIT,
                code: WIRE_ERROR_CODE_LIMIT_REACHED,
              },
            });
          }
          return;
        }
        // Success (or a non-quota finish): leave the retry loop.
        break;
      } catch (error) {
        // The Responses emitter does not terminate the stream itself
        // (unlike the chat-completions one); end() stays with the caller.
        if (emitter) {
          respondToRouteError(res, error, { emitter });
          res.end();
        } else {
          respondToRouteError(res, error, { req });
        }
        return;
      }
    } // end retry loop (multi-account quota failover)
  }

  // Build and send response (shared for both command and normal flow)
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
    // Same non-terminating emitter contract as above: end() stays here.
    if (emitter) {
      respondToRouteError(res, error, { emitter });
      res.end();
    } else {
      respondToRouteError(res, error, { req });
    }
  }
}
