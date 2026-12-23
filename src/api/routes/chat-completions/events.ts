import { Response } from "express";
import { OpenAIStreamChunk, OpenAIToolCall } from "../../types.js";
import type { FinishState } from "../../../lumo-client/types.js";
import {
  OPENAI_ERROR_TYPE_RATE_LIMIT,
  WIRE_ERROR_CODE_LIMIT_REACHED,
} from "../../../lumo-client/wire-constants.js";
import { sseWrite, streamDebug } from "../../../app/stream-debug.js";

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
  private label = "chatcmpl";
  private id: string;
  private created: number;
  private model: string;
  private toolCallIndex = 0;
  /** Whether this completion traveled to Proton U2L-encrypted (the box's
   * upstream hop). Mirrored onto every chunk at the top level — the same
   * wire family as Proton's per-delta `encrypted` flag — but as metadata
   * (true) rather than a per-delta decryption hint, since the box hands
   * the client PLAINTEXT deltas; a client treating a flagged delta as
   * ciphertext would try to decrypt plaintext. */
  private encrypted: boolean;

  constructor(
    res: Response,
    id: string,
    created: number,
    model: string,
    encrypted = false,
  ) {
    this.res = res;
    this.id = id;
    this.created = created;
    this.model = model;
    this.encrypted = encrypted;
  }

  private wrap(
    chunk: Omit<OpenAIStreamChunk, "id" | "object" | "created" | "model">,
  ): string {
    const full = {
      id: this.id,
      object: "chat.completion.chunk",
      created: this.created,
      model: this.model,
      ...(this.encrypted ? { encrypted: true } : {}),
      ...chunk,
    } satisfies OpenAIStreamChunk;
    return `data: ${JSON.stringify(full)}\n\n`;
  }

  /** Label used in stream-debug log tags (which route/response this is). */
  setDebugLabel(label: string): void {
    this.label = label;
  }

  private write(payload: string): void {
    if (!sseWrite(this.res, this.label, payload)) {
      streamDebug(`${this.label}.write.dropped`, { bytes: payload.length });
    }
  }

  emitContentDelta(content: string): void {
    if (!content) return;
    this.write(
      this.wrap({
        choices: [{ index: 0, delta: { content }, finish_reason: null }],
      }),
    );
  }

  emitReasoningDelta(reasoning: string): void {
    if (!reasoning) return;
    this.write(
      this.wrap({
        choices: [
          {
            index: 0,
            delta: { reasoning_content: reasoning },
            finish_reason: null,
          },
        ],
      }),
    );
  }

  emitToolCallDelta(
    callId: string,
    name: string,
    args: Record<string, unknown>,
  ): void {
    this.write(
      this.wrap({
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
      }),
    );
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
    this.write(
      this.wrap({
        choices: [
          {
            index: 0,
            delta: {},
            finish_reason: toOpenAiFinishReason(finishState, toolCalls),
          },
        ],
        ...(usage ? { usage } : {}),
      }),
    );
    this.write("data: [DONE]\n\n");
    streamDebug(`${this.label}.end`, { reason: "done" });
    this.res.end();
  }

  emitError(error: Error): void {
    const errorChunk = {
      error: { message: error.message, type: "server_error" },
    };
    streamDebug(`${this.label}.emitError`, {
      message: error.message,
      name: error.name,
      stack: error.stack?.split("\n").slice(0, 4),
    });
    this.write(`data: ${JSON.stringify(errorChunk)}\n\n`);
    streamDebug(`${this.label}.end`, { reason: "error" });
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
        type: OPENAI_ERROR_TYPE_RATE_LIMIT,
        code: WIRE_ERROR_CODE_LIMIT_REACHED,
      },
    };
    streamDebug(`${this.label}.emitRateLimit`, { message });
    this.write(`data: ${JSON.stringify(errorChunk)}\n\n`);
    streamDebug(`${this.label}.end`, { reason: "rate_limit" });
    this.res.end();
  }
}
