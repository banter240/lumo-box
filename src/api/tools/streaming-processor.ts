/**
 * Streaming tool processor
 *
 * Separates tool call JSON from normal text during streaming.
 * Uses StreamingToolDetector for detection and generateCallId for ID generation.
 */

import { logger } from "../../app/logger.js";
import { contentForLog } from "../../app/log-content.js";
import { StreamingToolDetector } from "./streaming-tool-detector.js";
import type { ToolSignature } from "./prefix.js";
import { generateCallId, isSyntheticCallId } from "./call-id.js";
import type { ToolWireTranslation } from "./wire-translation.js";
import type { ParsedToolCall } from "./types.js";
import type { OpenAIToolCall } from "../types.js";

// ── Streaming tool processor ───────────────────────────────────────

export interface StreamingToolEmitter {
  /** Emit a text delta chunk. */
  emitTextDelta(text: string): void;
  /** Emit a completed tool call. */
  emitToolCall(callId: string, toolCall: ParsedToolCall): void;
}

export interface StreamingToolProcessor {
  /** Process an incoming chunk from Lumo. */
  onChunk(chunk: string): void;
  /** Finalize after stream ends; emits remaining buffered content. */
  finalize(): void;
  /** All tool calls emitted during streaming. */
  toolCallsEmitted: OpenAIToolCall[];
  /** Unregistered names the stream tried to call, with counts. */
  getRejectedToolNames(): Array<{ name: string; count: number }>;
}

/**
 * Create a streaming tool processor that separates tool call JSON
 * from normal text during streaming.
 *
 * Handlers provide format-specific emitter callbacks.
 */
export function createStreamingToolProcessor(
  hasCustomTools: boolean,
  emitter: StreamingToolEmitter,
  knownToolNames?: Iterable<string>,
  toolSignatures?: ToolSignature[],
  wireTranslation?: ToolWireTranslation,
): StreamingToolProcessor {
  // The detector must also execute WIRE names (desktop aliases, agent_skill)
  // with the extra wire names; the translation then maps each detected call
  // back into client space before it is emitted.
  // knownToolNames may already include the wire aliases; dedupe so the
  // "detector on" log does not list every tool twice.
  const mergedKnownNames = [
    ...new Set([
      ...(knownToolNames ?? []),
      ...(wireTranslation?.knownToolNames ?? []),
    ]),
  ];
  if (!hasCustomTools) {
    logger.info(
      "[tools] detector off (customTools disabled or client sent no tools[])",
    );
  } else {
    logger.info({ known: mergedKnownNames }, "[tools] detector on");
  }
  const detector = hasCustomTools
    ? new StreamingToolDetector({
        knownToolNames: mergedKnownNames,
        toolSignatures,
      })
    : null;
  const toolCallsEmitted: OpenAIToolCall[] = [];

  function processToolCalls(completedToolCalls: ParsedToolCall[]): void {
    for (const detected of completedToolCalls) {
      const tc = wireTranslation
        ? wireTranslation.resolveCall(detected)
        : detected;
      // Preserve the model's own call id when the frame carried one (upstream
      // parity, client-tools.ts PendingClientToolCall.id): Desktop replays
      // {id,name,arguments} verbatim, and Proton's tool bookkeeping pairs
      // results against that id. Minting a synthetic id here (previous
      // behaviour) dropped the pairing key — the replayed history then
      // described calls the server could not associate with its issued ids.
      // Synthetic ids themselves are still excluded from the wire content
      // (nativeToolCallContent) because Lumo never issued them.
      const callId =
        tc.id && !isSyntheticCallId(tc.id)
          ? tc.id
          : generateCallId(tc.name, true);
      toolCallsEmitted.push({
        id: callId,
        type: "function",
        function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
      });
      emitter.emitToolCall(callId, tc);
      logger.info(
        { tool: tc.name, callId, args: contentForLog(tc.arguments) },
        "[tools] executed (emitted to client)",
      );
    }
  }

  return {
    toolCallsEmitted,
    onChunk(chunk: string): void {
      if (detector) {
        const { textToEmit, completedToolCalls } = detector.processChunk(chunk);
        if (textToEmit) emitter.emitTextDelta(textToEmit);
        processToolCalls(completedToolCalls);
      } else {
        emitter.emitTextDelta(chunk);
      }
    },
    finalize(): void {
      if (detector) {
        const { textToEmit, completedToolCalls } = detector.finalize();
        if (textToEmit) emitter.emitTextDelta(textToEmit);
        processToolCalls(completedToolCalls);
        const rejected = detector.getRejectedToolNames();
        if (rejected.length > 0) {
          logger.warn(
            { rejected },
            "[tools] stream ended with rejected tool names",
          );
        }
      }
    },
    getRejectedToolNames(): Array<{ name: string; count: number }> {
      return detector ? detector.getRejectedToolNames() : [];
    },
  };
}

// ── Accumulating tool processor (for non-streaming requests) ───────

export interface AccumulatingToolProcessor {
  /** The underlying streaming processor */
  processor: StreamingToolProcessor;
  /** Get all accumulated text after processing */
  getAccumulatedText: () => string;
}

/**
 * Create a tool processor that accumulates text instead of emitting.
 * Used for non-streaming requests that still process the Lumo stream.
 */
export function createAccumulatingToolProcessor(
  hasCustomTools: boolean,
  knownToolNames?: Iterable<string>,
): AccumulatingToolProcessor {
  let accumulatedText = "";

  const processor = createStreamingToolProcessor(
    hasCustomTools,
    {
      emitTextDelta(text) {
        accumulatedText += text;
      },
      emitToolCall(_callId, _tc) {
        /* tool calls tracked in processor.toolCallsEmitted */
      },
    },
    knownToolNames,
  );

  return {
    processor,
    getAccumulatedText: () => accumulatedText,
  };
}
