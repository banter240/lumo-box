/**
 * Lumo 2.0 chat/completions SSE parser.
 *
 * Normalizes the OpenAI-style stream returned by `ai/v1/chat/completions` into
 * a small message union the LumoClient consumes. Mirrors the dispatch logic of
 * ProtonMail/WebClients packages/lumo-api-client/core/streaming.ts
 * (processOpenAiChunk / processDelta / processToolCallDelta / chat.tool_call|result),
 * kept as a local adapter scoped to what this proxy needs.
 *
 * Content and reasoning arrive encrypted (U2L) and are decrypted by the caller
 * using the per-request AD; this parser only surfaces the `encrypted` flag.
 */

import type { LumoUsage } from "../lumo-client/types.js";
import { logger } from "../app/logger.js";
import { contentForLog } from "../app/log-content.js";

function pickString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function pickBool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

export type V2StreamMessage =
  | {
      type: "token_data";
      target: "message" | "reasoning" | "tool_call";
      content: string;
      encrypted?: boolean;
    }
  | {
      type: "server_tool_call";
      call_id?: string;
      name: string;
      arguments?: string;
      encrypted?: boolean;
    }
  | {
      type: "server_tool_result";
      call_id?: string;
      content: string;
      encrypted?: boolean;
    }
  /** Generated/edited image (`lumo.image_data`); `data` is base64 (U2L ciphertext when encrypted). */
  | {
      type: "image_data";
      image_id: string;
      data: string;
      seed?: number;
      encrypted?: boolean;
    }
  | { type: "usage"; usage: LumoUsage }
  | { type: "harmful" }
  | { type: "error"; message?: string; code?: string }
  /** Legacy terminal failures (types-api.ts TimeoutMessage/RejectedMessage):
   * the server ends the stream with these instead of an OpenAI error chunk. */
  | { type: "timeout" }
  | { type: "rejected" }
  | { type: "done" };

interface OpenAiDelta {
  content?: string;
  reasoning_content?: string;
  reasoning?: string;
  encrypted?: boolean;
  target?: string;
  tool_calls?: Array<{
    index?: number;
    id?: string;
    function?: { name?: string; arguments?: string };
  }>;
}

/**
 * Stateful line-buffered SSE parser. Feed raw decoded chunks to `processChunk`
 * and flush any trailing buffered line with `finalize`.
 */
export class V2StreamProcessor {
  private buffer = "";
  /** Accumulates streamed tool-call name/arguments by index. */
  private toolCalls = new Map<
    number,
    { name: string; arguments: string; id?: string }
  >();

  processChunk(chunk: string): V2StreamMessage[] {
    this.buffer += chunk;
    const messages: V2StreamMessage[] = [];
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      this.handleLine(line, messages);
    }
    return messages;
  }

  /** Whether any tool-call delta arrived (accumulated for finalize()). */
  hasToolCallDeltas(): boolean {
    return this.toolCalls.size > 0;
  }

  finalize(): V2StreamMessage[] {
    const messages: V2StreamMessage[] = [];
    if (this.buffer.length > 0) {
      this.handleLine(this.buffer, messages);
      this.buffer = "";
    }
    this.flushToolCalls(messages);
    return messages;
  }

  private handleLine(rawLine: string, out: V2StreamMessage[]): void {
    // Tolerate CRLF and the optional "data:" SSE prefix.
    let line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    line = line.replace(/^data:\s*/, "").trim();
    if (!line || line.startsWith(":")) {
      return; // blank line or SSE comment
    }
    if (line === "[DONE]") {
      out.push({ type: "done" });
      return;
    }
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line);
    } catch {
      // Upstream warns on every unparsable data line (streaming.ts); silent
      // drops hide wire corruption and schema shifts from us entirely.
      logger.warn(
        { raw: contentForLog(line) },
        "Unparsable SSE data line",
      );
      return;
    }
    this.dispatch(obj, out);
  }

  private dispatch(obj: Record<string, unknown>, out: V2StreamMessage[]): void {
    const objectType = obj.object;

    // Legacy terminal messages (types-api.ts): `{type:'timeout'|'rejected'}`
    // and `{type:'harmful'}` lines end the stream without an OpenAI error
    // chunk. Upstream classifies timeout/rejected as serverFailure; dropping
    // them silently produced an empty "stop" completion instead of an error.
    if (objectType === undefined && typeof obj.type === "string") {
      if (obj.type === "timeout" || obj.type === "rejected" || obj.type === "harmful") {
        out.push({ type: obj.type });
        return;
      }
    }

    if (objectType === "chat.tool_call") {
      const tc = (obj.tool_call ?? {}) as {
        id?: string;
        name?: string;
        arguments?: string;
        encrypted?: boolean;
      };
      if (tc.name) {
        out.push({
          type: "server_tool_call",
          call_id: tc.id,
          name: tc.name,
          ...(tc.arguments !== undefined ? { arguments: tc.arguments } : {}),
          ...(tc.encrypted ? { encrypted: true } : {}),
        });
      }
      return;
    }

    if (objectType === "chat.tool_result") {
      const tr = (obj.tool_result ?? {}) as {
        call_id?: string;
        content?: string;
        encrypted?: boolean;
      };
      out.push({
        type: "server_tool_result",
        call_id: tr.call_id,
        content: tr.content ?? "",
        ...(tr.encrypted ? { encrypted: true } : {}),
      });
      return;
    }

    if (objectType === "lumo.image_data") {
      // Upstream processLumoImageDataChunk: { image: { id, data, seed?, encrypted? } }
      const img = (obj.image ?? {}) as {
        id?: unknown;
        data?: unknown;
        seed?: unknown;
        encrypted?: unknown;
      };
      const imageId = pickString(img.id);
      const data = pickString(img.data);
      if (imageId && data) {
        out.push({
          type: "image_data",
          image_id: imageId,
          data,
          ...(typeof img.seed === "number" ? { seed: img.seed } : {}),
          ...(pickBool(img.encrypted) ? { encrypted: true } : {}),
        });
      }
      return;
    }

    // OpenAI-style completion chunk.
    if (obj.error) {
      const err = obj.error as { message?: string; code?: string };
      // Upstream mapStreamErrorCode (generation-terminal.ts): preserve the
      // stable terminal codes timeout/rejected instead of collapsing every
      // failure into a generic error.
      if (err.code === "timeout" || err.code === "rejected") {
        out.push({ type: err.code });
        return;
      }
      out.push({
        type: "error",
        message: err.message ?? err.code,
        code: err.code,
      });
      return;
    }

    if (obj.usage) {
      const raw = obj.usage as LumoUsage;
      const usage: LumoUsage = {
        ...raw,
        ...(raw.model === undefined && typeof obj.model === "string"
          ? { model: obj.model }
          : {}),
      };
      out.push({ type: "usage", usage });
    }

    const choices = obj.choices as
      Array<{ finish_reason?: string; delta?: OpenAiDelta }> | undefined;
    if (!choices || choices.length === 0) {
      return;
    }
    const choice = choices[0];
    if (choice.finish_reason === "content_filter") {
      out.push({ type: "harmful" });
      return;
    }
    if (!choice.delta) {
      return;
    }
    const topTarget = typeof obj.target === "string" ? obj.target : undefined;
    this.processDelta(choice.delta, topTarget, out);
  }

  private processDelta(
    delta: OpenAiDelta,
    topTarget: string | undefined,
    out: V2StreamMessage[],
  ): void {
    // Honor an explicit reasoning target; otherwise content is message text.
    const rawTarget = delta.target ?? topTarget ?? "message";
    const contentTarget: "message" | "reasoning" | "tool_call" =
      rawTarget === "reasoning" || rawTarget === "tool_call"
        ? rawTarget
        : "message";

    if (typeof delta.content === "string" && delta.content.length > 0) {
      out.push({
        type: "token_data",
        target: contentTarget,
        content: delta.content,
        encrypted: delta.encrypted,
      });
    }
    const reasoning = delta.reasoning_content ?? delta.reasoning;
    if (typeof reasoning === "string" && reasoning.length > 0) {
      out.push({
        type: "token_data",
        target: "reasoning",
        content: reasoning,
        encrypted: delta.encrypted,
      });
    }
    // Accumulate tool-call deltas; a single complete call is emitted in finalize()
    // so the consumer sees full arguments (not an early empty-argument snapshot).
    // The delta's call id rides along (upstream processToolCallDelta keeps it in
    // every emitted frame); the processor's id-based dedup relies on it.
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        this.accumulateToolCall(tc);
      }
    }
  }

  /** Accumulate one streamed tool-call delta by index. */
  private accumulateToolCall(tc: {
    index?: number;
    id?: string;
    function?: { name?: string; arguments?: string };
  }): void {
    const index = tc.index ?? 0;
    const existing =
      this.toolCalls.get(index) ?? { name: "", arguments: "" };
    if (tc.id) {
      existing.id = tc.id;
    }
    if (tc.function?.name) {
      existing.name = tc.function.name;
    }
    if (tc.function?.arguments) {
      existing.arguments += tc.function.arguments;
    }
    this.toolCalls.set(index, existing);
  }

  /** Emit one complete token_data tool_call per accumulated index. */
  private flushToolCalls(out: V2StreamMessage[]): void {
    for (const tc of this.toolCalls.values()) {
      if (!tc.name) {
        continue;
      }
      let args: unknown = {};
      if (tc.arguments) {
        try {
          args = JSON.parse(tc.arguments);
        } catch {
          args = tc.arguments; // incomplete/invalid JSON: pass through raw
        }
      }
      // Upstream parity (streaming.ts processToolCallDelta): the emitted
      // frame carries the model-issued call id so the processor's id-based
      // dedup stage can collapse the announce/dispatch ghost pair.
      out.push({
        type: "token_data",
        target: "tool_call",
        content: JSON.stringify({
          ...(tc.id ? { id: tc.id } : {}),
          name: tc.name,
          arguments: args,
        }),
      });
    }
    this.toolCalls.clear();
  }
}
