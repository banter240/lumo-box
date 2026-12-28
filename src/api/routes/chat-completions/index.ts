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
import type { FinishState } from "../../../lumo-client/types.js";
import {
  FINISH_STATE_LIMIT_REACHED,
  FINISH_STATE_SERVER_THROTTLED,
  QUOTA_EXHAUSTED_MESSAGE,
} from "../../../lumo-client/wire-constants.js";
import type { FunctionTool } from "../../../proton/chat-completions-body.js";
import type { ConversationId } from "../../../conversations/types.js";
import {
  flattenAndTrackClientTools,
  generateCallId,
} from "../../tools/call-id.js";
import { createStreamingToolProcessor } from "../../tools/streaming-processor.js";
import { createToolWireTranslation } from "../../tools/wire-translation.js";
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
  runWithQuotaFailover,
  attachDisconnectAbort,
  imageBaseUrlFor,
  quotaExhaustedErrorBody,
  serverThrottledErrorBody,
  SERVER_THROTTLED_MESSAGE,
  type QuotaFailoverCallbacks,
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
import {
  attachSseDiagnostics,
  streamDebug,
} from "../../../app/stream-debug.js";
import { errorMessage } from "../../../app/errors.js";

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

      if (!Array.isArray(request.messages) || request.messages.length === 0) {
        return sendInvalidRequest(
          res,
          "messages must be a non-empty array",
          "messages",
          "missing_messages",
        );
      }

      request.messages = flattenAndTrackClientTools(request.messages);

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

      const turns = await convertOpenAIChatMessages(request.messages);

      // See resolveRouteConversation.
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

      // Instructions are injected in LumoClient, not persisted.
      const systemContent = extractSystemMessage(request.messages);
      let jsonFormat;
      try {
        jsonFormat = parseResponseFormat(request.response_format);
      } catch (error) {
        return sendInvalidRequest(
          res,
          errorMessage(error, "Invalid response_format"),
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

      const { turns: outboundTurns, clientCompacted } = persistInboundTurns(
        deps,
        conversationId,
        turns,
      );

      await handleChatRequest(
        req,
        res,
        deps,
        request,
        outboundTurns,
        conversationId,
        request.stream ?? false,
        instructions,
        injectInto,
        effectiveTools,
        augmented.clientTools,
        undefined,
        clientCompacted,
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
  clientCompacted = false,
): Promise<void> {
  const id = generateChatCompletionId();
  const created = nowEpoch();
  const {
    name: model,
    tier,
    enableReasoning,
    surfaceThinking,
  } = resolveRequestTier(request.model, request.reasoning_effort);
  const ctx = buildRequestContext(
    deps,
    conversationId,
    effectiveTools,
    imageBaseUrlFor(req),
  );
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
    emitter.setDebugLabel(`chatcmpl:${id.slice(0, 14)}:${model}`);
    attachSseDiagnostics(res, `chatcmpl:${id.slice(0, 14)}:${model}`);
    streamDebug("chatcmpl.start", {
      id,
      model,
      conversationId: conversationId ?? null,
      toolCount: effectiveTools?.length ?? 0,
    });
  } else {
    streamDebug("chatcmpl.json", {
      id,
      model,
      conversationId: conversationId ?? null,
      toolCount: effectiveTools?.length ?? 0,
    });
  }

  // Client-disconnect abort (ESC/stop): see attachDisconnectAbort.
  const signal = attachDisconnectAbort(req, res);

  let accumulatedText = "";
  let reasoningContent: string | undefined;
  let toolCalls: typeof processor.toolCallsEmitted | undefined;
  let usage = toOpenAIChatUsage();
  let finishState: FinishState | undefined;

  // Wire translation (wire-translation.ts): the detector sees the client's
  // names AND the wire names advertised to Lumo, and every emitted call is
  // mapped back into client space (desktop aliases, agent_skill, fs_search
  // routing, argument repair) — the native SSE path shares the same resolver.
  const wireTranslation = createToolWireTranslation(effectiveTools);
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
      wireTranslation,
    );

  let processor = newProcessor();

  const commandResult = await tryExecuteCommand(turns, ctx.commandContext);
  if (commandResult) {
    accumulatedText = commandResult.response;
    if (!jsonMode) {
      emitter?.emitContentDelta(accumulatedText);
    }
  } else {
    // Normal flow: call Lumo; the shared failover skeleton owns the
    // reservation-floor pre-flight and the single retry on the failover
    // account (nothing emitted yet).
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
              onReasoning:
                surfaceThinking && emitter
                  ? (text) => emitter.emitReasoningDelta(text)
                  : undefined,
              clientTools,
              conversationId: conversationId ?? null,
              projectName,
              streamText: null,
              signal,
              clientCompacted,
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
          usage = toOpenAIChatUsage(result.usage, result.clientPromptTokens);
          finishState = result.finishState;
          return result.finishState ?? "stop";
        },
        // Floor sentinel: never calls upstream; finishState alone signals
        // the wall (rendering below keys off it).
        runFloor: () => {
          finishState = FINISH_STATE_LIMIT_REACHED;
          return FINISH_STATE_LIMIT_REACHED;
        },
        isQuotaWall: (fs) => fs === FINISH_STATE_LIMIT_REACHED,
        // Retry only when NOTHING reached the client yet — a retry after
        // any emission would duplicate output.
        canRetry: () =>
          !accumulatedText &&
          processor.toolCallsEmitted.length === 0 &&
          !reasoningContent &&
          !commandResult,
        resetForRetry: () => {
          accumulatedText = "";
          reasoningContent = undefined;
          toolCalls = undefined;
          usage = toOpenAIChatUsage();
          finishState = undefined;
          processor = newProcessor();
        },
        respondError: (error) => {
          respondToRouteError(res, error, { emitter });
        },
      } satisfies QuotaFailoverCallbacks<FinishState>,
    );
    if (outcome === undefined) return; // exhausted or errored: rendered
  }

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
      // Server-side throttle: same rate-limit shape, own message, so the
      // agent backs off instead of re-firing into the intervention window.
      if (finishState === FINISH_STATE_SERVER_THROTTLED) {
        emitter.emitRateLimit(SERVER_THROTTLED_MESSAGE);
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
        res.status(429).json(quotaExhaustedErrorBody());
        return;
      }
      if (finishState === FINISH_STATE_SERVER_THROTTLED) {
        res.status(429).json(serverThrottledErrorBody());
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
