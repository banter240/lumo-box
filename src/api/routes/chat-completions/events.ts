import { Response } from "express";
import { OpenAIStreamChunk, OpenAIToolCall } from "../../types.js";
import type { FinishState } from "../../../lumo-client/types.js";

/**
 * OpenAI finish_reason parity (single mapping for streaming and JSON).
 * Upstream signals: context_length_exceeded error chunk and the
 * content_filter finish_reason — everything else ended naturally.
 */
export function toOpenAiFinishReason(
  finishState: FinishState | undefined,
  toolCalls: unknown,
): "stop" | "tool_calls" | "length" | "content_filter" {
  if (finishState === "content_filter") return "content_filter";
  if (finishState === "length") return "length";
  return toolCalls ? "tool_calls" : "stop";
}

export class ChatCompletionEventEmitter {
  private res: Response;
  private id: string;
  private created: number;
  private model: string;
  private toolCallIndex = 0;

  constructor(res: Response, id: string, created: number, model: string) {
    this.res = res;
    this.id = id;
    this.created = created;
    this.model = model;
  }

  emitContentDelta(content: string): void {
    if (!content) return;
    const chunk: OpenAIStreamChunk = {
      id: this.id,
      object: "chat.completion.chunk",
      created: this.created,
      model: this.model,
      choices: [{ index: 0, delta: { content }, finish_reason: null }],
    };
    this.res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }

  emitReasoningDelta(reasoning: string): void {
    if (!reasoning) return;
    const chunk: OpenAIStreamChunk = {
      id: this.id,
      object: "chat.completion.chunk",
      created: this.created,
      model: this.model,
      choices: [
        {
          index: 0,
          delta: { reasoning_content: reasoning },
          finish_reason: null,
        },
      ],
    };
    this.res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }

  emitToolCallDelta(
    callId: string,
    name: string,
    args: Record<string, unknown>,
  ): void {
    const chunk: OpenAIStreamChunk = {
      id: this.id,
      object: "chat.completion.chunk",
      created: this.created,
      model: this.model,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: this.toolCallIndex++,
                id: callId,
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    };
    this.res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }

  emitDone(
    toolCalls: OpenAIToolCall[] | undefined,
    usage?: {
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
    },
    finishState?: FinishState,
  ): void {
    const finalChunk: OpenAIStreamChunk = {
      id: this.id,
      object: "chat.completion.chunk",
      created: this.created,
      model: this.model,
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: toOpenAiFinishReason(finishState, toolCalls),
        },
      ],
      ...(usage ? { usage } : {}),
    };
    this.res.write(`data: ${JSON.stringify(finalChunk)}\n\n`);
    this.res.write("data: [DONE]\n\n");
    this.res.end();
  }

  emitError(error: Error): void {
    const errorChunk = {
      error: { message: error.message, type: "server_error" },
    };
    this.res.write(`data: ${JSON.stringify(errorChunk)}\n\n`);
    this.res.end();
  }

  /** Quota exhausted (webapp unavailable_limit_reached): surface as an
   * OpenAI rate_limit_error so agents apply their own backoff and stop
   * burning retries, then end the stream. Mirrors emitError's shape but
   * with the recognizable type/code. */
  emitRateLimit(message: string): void {
    const errorChunk = {
      error: {
        message,
        type: "rate_limit_error",
        code: "unavailable_limit_reached",
      },
    };
    this.res.write(`data: ${JSON.stringify(errorChunk)}\n\n`);
    this.res.end();
  }
}
