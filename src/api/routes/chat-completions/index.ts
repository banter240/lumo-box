import { Router, Request, Response } from "express";
import {
  EndpointDependencies,
  OpenAIChatRequest,
  OpenAIChatResponse,
} from "../../types.js";
import { getLogConfig } from "../../../app/config.js";
import { logger } from "../../../app/logger.js";
import {
  convertOpenAIChatMessages,
  extractSystemMessage,
} from "../../message-converter.js";
import {
  parseResponseFormat,
  buildJsonFormatInstruction,
  stripJsonFences,
} from "../../response-format.js";
import { getMetrics } from "../../../app/metrics.js";
import { ChatCompletionEventEmitter, toOpenAiFinishReason } from "./events.js";
import type { Turn } from "../../../lumo-client/index.js";
import { backoffSleep } from "../../../lumo-client/pacer.js";
import type { FinishState } from "../../../lumo-client/types.js";
import {
  FAILOVER_RETRY_DELAY_MS,
  FINISH_STATE_LIMIT_REACHED,
  OPENAI_ERROR_TYPE_RATE_LIMIT,
  QUOTA_EXHAUSTED_MESSAGE,
  WIRE_ERROR_CODE_LIMIT_REACHED,
} from "../../../lumo-client/wire-constants.js";
import type { FunctionTool } from "../../../proton/chat-completions-body.js";
import type { ConversationId } from "../../../conversations/types.js";
import {
  flattenAndTrackClientTools,
  generateCallId,
} from "../../tools/call-id.js";
import { createStreamingToolProcessor } from "../../tools/streaming-processor.js";
import {
  extractClientToolNames,
  extractClientToolSignatures,
} from "../../tools/prefix.js";
import {
  buildRequestContext,
  generateChatCompletionId,
  tryExecuteCommand,
  setSSEHeaders,
  u2lActive,
  toOpenAIChatUsage,
  nowEpoch,
  runCompletionAndPersist,
  mapClientToolCalls,
} from "../shared.js";
import {
  resolveRouteConversation,
  resolveProjectName,
  invalidModelOrEffort,
  isAgentInternalTitleRequest,
  isDebugLogging,
  isUserishMessage,
  persistInboundTurns,
  tryPrepareTools,
  resolveRequestTier,
  augmentWithSkillTools,
} from "../../request-prep.js";
import { runSkillCompletionLoop } from "../skill-completion.js";
import {
  sendInvalidRequest,
  respondToRouteError,
} from "../../error-handler.js";

export function createChatCompletionsRouter(
  deps: EndpointDependencies,
): Router {
  const router = Router();

  router.post("/v1/chat/completions", async (req: Request, res: Response) => {
    try {
      const request: OpenAIChatRequest = req.body;

      logger.info(
        {
          model: request.model,
          stream: request.stream ?? false,
          messageCount: Array.isArray(request.messages)
            ? request.messages.length
            : 0,
          toolNames: extractClientToolNames(request.tools),
          messageRoles: Array.isArray(request.messages)
            ? request.messages.map((m) => {
                const obj = m as {
                  role?: string;
                  type?: string;
                  tool_calls?: Array<{ function?: { name?: string } }>;
                };
                return {
                  role: obj.role,
                  type: obj.type,
                  toolCalls: obj.tool_calls
                    ?.map((tc) => tc.function?.name)
                    .filter(Boolean),
                };
              })
            : [],
        },
        "[chat-completions] request",
      );

      if (isDebugLogging()) {
        const debugMessages = Array.isArray(request.messages)
          ? request.messages.map((m, i) => {
              const content = typeof m.content === "string" ? m.content : "";
              return {
                i,
                role: m.role,
                contentLength: content.length,
                preview: getLogConfig().messageContent
                  ? content.slice(0, 120).replace(/\n/g, "\\n")
                  : "hidden",
              };
            })
          : [];
        logger.debug(
          {
            model: request.model,
            stream: request.stream ?? false,
            messageCount: Array.isArray(request.messages)
              ? request.messages.length
              : 0,
            debugMessages,
          },
          "[chat-completions] inbound request summary",
        );
      }

      // Validate request
      if (!Array.isArray(request.messages) || request.messages.length === 0) {
        return sendInvalidRequest(
          res,
          "messages must be a non-empty array",
          "messages",
          "missing_messages",
        );
      }

      request.messages = flattenAndTrackClientTools(request.messages);

      // Get the last user message
      const lastUserMessage = [...request.messages]
        .reverse()
        .find(isUserishMessage);
      if (!lastUserMessage) {
        return sendInvalidRequest(
          res,
          "At least one user message is required",
          "messages",
          "missing_user_message",
        );
      }

      const modelError = invalidModelOrEffort(
        request.model,
        request.reasoning_effort,
        "reasoning_effort",
      );
      if (modelError) {
        return sendInvalidRequest(
          res,
          modelError.message,
          modelError.param,
          modelError.code,
        );
      }

      // ===== Convert messages to Lumo turns =====
      const turns = await convertOpenAIChatMessages(request.messages);

      // ===== Resolve the conversation (see resolveRouteConversation) =====
      const firstUserTurn = turns.find((t) => t.role === "user");
      const conversationId = resolveRouteConversation(
        typeof request.user === "string" ? request.user : undefined,
        req,
        firstUserTurn?.content,
      );
      if (
        !conversationId &&
        isAgentInternalTitleRequest(firstUserTurn?.content)
      ) {
        logger.debug(
          "Agent-internal title request detected — running stateless",
        );
      }

      // ===== Build instructions (injected in LumoClient, not persisted) =====
      const systemContent = extractSystemMessage(request.messages);
      let jsonFormat;
      try {
        jsonFormat = parseResponseFormat(request.response_format);
      } catch (error) {
        return sendInvalidRequest(
          res,
          error instanceof Error ? error.message : "Invalid response_format",
          "response_format",
          "invalid_response_format",
        );
      }
      const prepared = tryPrepareTools(
        request.tools,
        request.tool_choice,
        systemContent,
        jsonFormat ? buildJsonFormatInstruction(jsonFormat) : undefined,
        turns.filter((t) => t.role === "user").length > 1,
      );
      if (!prepared.ok) {
        return sendInvalidRequest(
          res,
          prepared.message,
          "tool_choice",
          "invalid_tool_choice",
        );
      }
      const augmented = augmentWithSkillTools(
        prepared.prepared,
        deps.skillRuntime,
        systemContent,
      );
      const { tools: effectiveTools, instructions, injectInto } = augmented;

      persistInboundTurns(deps, conversationId, turns);

      // Add to queue and process
      await handleChatRequest(
        req,
        res,
        deps,
        request,
        turns,
        conversationId,
        request.stream ?? false,
        instructions,
        injectInto,
        effectiveTools,
        augmented.clientTools,
      );
    } catch (error) {
      respondToRouteError(res, error, { req });
    }
  });

  return router;
}

async function handleChatRequest(
  req: Request,
  res: Response,
  deps: EndpointDependencies,
  request: OpenAIChatRequest,
  turns: Turn[],
  conversationId: ConversationId | undefined,
  streaming: boolean,
  instructions: string | undefined,
  injectInstructionsInto: "first" | "last" | "system",
  effectiveTools?: OpenAIChatRequest["tools"],
  clientTools?: FunctionTool[],
  projectName?: string,
): Promise<void> {
  const id = generateChatCompletionId();
  const created = nowEpoch();
  const {
    name: model,
    tier,
    enableReasoning,
    surfaceThinking,
  } = resolveRequestTier(request.model, request.reasoning_effort);
  const ctx = buildRequestContext(deps, conversationId, effectiveTools);
  let jsonMode = false;
  try {
    jsonMode = !!parseResponseFormat(request.response_format);
  } catch {
    jsonMode = false;
  }

  // Streaming setup. The emitter flags chunks as U2L when the box's upstream
  // hop to Proton is encrypted (same wire family as Proton's per-delta flag;
  // clients read "encrypted": true at the chunk top level).
  const emitter = streaming
    ? new ChatCompletionEventEmitter(res, id, created, model, u2lActive(deps))
    : null;
  if (emitter) {
    setSSEHeaders(res);
  }

  // Client-disconnect abort (ESC/stop in the host UI): the agent drops the
  // SSE connection, but the generation must not keep streaming "to nobody"
  // upstream — it burns tokens and, worse, HOLDS THE CONVERSATION LANE in
  // the request queue, so the user's edited/follow-up message waits behind
  // a turn nobody is reading anymore. req "close" fires for both the
  // non-streaming and SSE path once the client goes away; the AbortSignal
  // travels chatWithHistory -> runCompletion -> postWithRetry -> fetch.
  const abortController = new AbortController();
  req.on("close", () => {
    // Responses are already fully written: nothing to abort.
    if (res.writableEnded) return;
    abortController.abort(
      new Error("Client disconnected; generation cancelled"),
    );
  });
  const signal = abortController.signal;

  let accumulatedText = "";
  let reasoningContent: string | undefined;
  let toolCalls: typeof processor.toolCallsEmitted | undefined;
  let usage = toOpenAIChatUsage();
  let finishState: FinishState | undefined;

  const newProcessor = () =>
    createStreamingToolProcessor(
      ctx.hasCustomTools,
      {
        emitTextDelta(text) {
          accumulatedText += text;
          if (!jsonMode) {
            emitter?.emitContentDelta(text);
          }
        },
        emitToolCall(callId, tc) {
          emitter?.emitToolCallDelta(callId, tc.name, tc.arguments);
        },
      },
      extractClientToolNames(request.tools),
      extractClientToolSignatures(request.tools),
    );

  let processor = newProcessor();

  // Check for command before calling Lumo
  const commandResult = await tryExecuteCommand(turns, ctx.commandContext);
  if (commandResult) {
    accumulatedText = commandResult.response;
    if (!jsonMode) {
      emitter?.emitContentDelta(accumulatedText);
    }
  } else {
    // Normal flow: call Lumo. May run TWICE: after a quota-exhausted first
    // finish, a request with nothing emitted yet retries ONCE on the
    // failover account (deps.accountFailover, multi-account only). A
    // second quota hit is surfaced like today, never chained.
    for (let attempt = 0; ; attempt++) {
      if (attempt > 0) {
        // Second attempt on the failover account: reset accumulation state
        // so nothing from the quota-dead run leaks into the retried one.
        accumulatedText = "";
        reasoningContent = undefined;
        toolCalls = undefined;
        usage = toOpenAIChatUsage();
        finishState = undefined;
        processor = newProcessor();
      }
      try {
        // Reservation-floor pre-flight (auth quota floors): when the
        // user reserves quota on this account for OTHER clients (phone
        // app, web), stop BEFORE calling Proton and render the exact
        // same unavailable_limit_reached outcome — the failover retry
        // and the 429 rate_limit_error below treat it identically to a
        // real exhaustion, so agents (OpenCode) keep their auto backoff
        // and repeat behavior instead of burning reserved quota.
        const floorHit = await deps.quotaFloorCheck?.(tier);
        if (floorHit?.depleted) {
          logger.info(
            { bucket: floorHit.bucket, remaining: floorHit.remaining },
            "Reservation floor reached — not calling upstream",
          );
          finishState = FINISH_STATE_LIMIT_REACHED;
        } else {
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
              onReasoning:
                surfaceThinking && emitter
                  ? (text) => emitter.emitReasoningDelta(text)
                  : undefined,
              clientTools,
              conversationId: conversationId ?? null,
              projectName,
              streamText: null,
              signal,
            },
          );

          if (surfaceThinking && !streaming && result.reasoning) {
            reasoningContent = result.reasoning;
          }
          toolCalls =
            processor.toolCallsEmitted.length > 0
              ? processor.toolCallsEmitted
              : mapClientToolCalls(result.clientToolCalls);
          // Native-path client tool calls accumulate in the client result and
          // bypass the streaming processor's emitToolCall callback, so their
          // delta chunks were never sent. Emit them before finish; the legacy
          // path already streamed its calls live (toolCallsEmitted non-empty).
          if (emitter && toolCalls && processor.toolCallsEmitted.length === 0) {
            for (const tc of toolCalls) {
              let parsedArgs: Record<string, unknown> = {};
              try {
                parsedArgs = JSON.parse(tc.function.arguments) as Record<
                  string,
                  unknown
                >;
              } catch {
                parsedArgs = {};
              }
              emitter.emitToolCallDelta(tc.id, tc.function.name, parsedArgs);
            }
          }
          usage = toOpenAIChatUsage(result.usage);
          finishState = result.finishState;
        }

        // Quota failover (multi-account): when the account ran dry and
        // NOTHING has been written to the client yet (no deltas, no tool
        // calls, no reasoning — otherwise a retry would duplicate output),
        // switch to the next stored account and retry exactly once. A
        // second quota hit is surfaced like today, never chained.
        if (
          finishState === FINISH_STATE_LIMIT_REACHED &&
          !accumulatedText &&
          processor.toolCallsEmitted.length === 0 &&
          !reasoningContent &&
          !commandResult
        ) {
          const nextId = await deps.accountFailover?.();
          if (nextId && attempt === 0) {
            // Breather between switch and retry: the failover just
            // re-booted the whole session on the new account (token
            // refresh, key manager, fetch adapter); hammering the very
            // next upstream call immediately doubles the burst Proton
            // sees from this box.
            await backoffSleep(FAILOVER_RETRY_DELAY_MS);
            continue;
          }
        }
      } catch (error) {
        respondToRouteError(res, error, { emitter });
        return;
      }
      break;
    }
  }

  // Build and send response (shared for both command and normal flow)
  try {
    if (jsonMode) {
      accumulatedText = stripJsonFences(accumulatedText);
    }
    if (emitter) {
      // Quota exhausted: end as an OpenAI rate_limit_error instead of a
      // clean finish — agents (OpenCode) would treat a normal stop as
      // success and fire the next request immediately, burning retries
      // against an exhausted bucket (webapp pauses the composer here).
      if (finishState === FINISH_STATE_LIMIT_REACHED) {
        emitter.emitRateLimit(QUOTA_EXHAUSTED_MESSAGE);
        return;
      }
      if (jsonMode) {
        emitter.emitContentDelta(accumulatedText);
      }
      emitter.emitDone(toolCalls, usage, finishState);
    } else {
      // Quota exhausted: 429 with the OpenAI rate-limit error shape, so
      // non-streaming agents back off instead of treating it as success.
      if (finishState === FINISH_STATE_LIMIT_REACHED) {
        res.status(429).json({
          error: {
            message: QUOTA_EXHAUSTED_MESSAGE,
            type: OPENAI_ERROR_TYPE_RATE_LIMIT,
            code: WIRE_ERROR_CODE_LIMIT_REACHED,
          },
        });
        return;
      }
      const response: OpenAIChatResponse = {
        id,
        object: "chat.completion",
        created,
        model,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: accumulatedText,
              ...(toolCalls ? { tool_calls: toolCalls } : {}),
              ...(reasoningContent
                ? { reasoning_content: reasoningContent }
                : {}),
            },
            finish_reason: toOpenAiFinishReason(finishState, toolCalls),
          },
        ],
        ...(usage ? { usage } : {}),
        // Top-level U2L metadata, same family as the streamed chunks.
        ...(u2lActive(deps) ? { encrypted: true } : {}),
      };
      res.json(response);
    }
  } catch (error) {
    respondToRouteError(res, error, { emitter });
  }
}
