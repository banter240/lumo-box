/**
 * Lumo API client (Lumo 2.0).
 *
 * Talks to Proton's unified `ai/v1/chat/completions` endpoint with optional U2L
 * encryption, streams the OpenAI-style SSE response, surfaces reasoning/thinking,
 * detects native tool calls, and bounces misrouted custom tools.
 */

import { basename } from "node:path";
import { decryptString, decryptUint8Array } from "@lumo/crypto/index.js";
import {
  DEFAULT_LUMO_PUB_KEY,
  encryptTurns,
  generateRequestId,
  generateRequestKey,
  RequestEncryptionParams,
  postProcessTitle,
} from "@lumo/lib/lumo-api-client/index.js";
import { extractTitleSourceText } from "@lumo/lib/lumo-api-client/core/title-generation.js";
import { toChatCompletionsBody } from "@lumo/lib/lumo-api-client/core/chat-completions.js";
import {
  callChatEndpoint,
  resumeChatEndpoint,
} from "@lumo/lib/lumo-api-client/core/network.js";
import type { Api as ProtonUpstreamApi } from "@proton/shared/lib/interfaces/Api";
import type { GenerationRecoveryState } from "@lumo/lib/lumo-api-client/core/recovery.js";
import {
  getContextLengthExceededUpstreamMessage,
  isContextLengthExceededApiError,
} from "@lumo/lib/lumo-api-client/core/context-length.js";
import type {
  LumoApiGenerationRequest,
  ChatCompletionsFunctionTool,
} from "@lumo/types-api.js";
import type { LumoClientType } from "@lumo/types-api.js";
import { logger } from "../app/logger.js";
import { BoundedMap } from "../app/bounded-map.js";
import {
  streamDebug,
  streamWarn,
  scanForSuspect,
} from "../app/stream-debug.js";
import { getMetrics } from "../app/metrics.js";
import { CLIENT_DISCONNECTED_MESSAGE, TOOL_BOUNCE } from "../app/const.js";
import {
  Role,
  type AesGcmCryptoKey,
  type ProtonApi,
  type RequestId,
  type ToolName,
  type Turn,
  type ParsedToolCall,
  type AssistantMessageData,
  type LumoClientOptions,
  type LumoModelTier,
  type LumoUsage,
  type ChatResult,
  type ProtonApiError,
  type FinishState,
} from "./types.js";
import {
  FINISH_STATE_LIMIT_REACHED,
  FINISH_STATE_SERVER_THROTTLED,
  SERVER_ABORT_PHRASE,
  isLimitReached,
  isLimitReachedErrorCode,
  isQuotaDrained,
  TRANSIENT_COMPLETION_ERROR_RE,
  WIRE_ERROR_CODE_CONTEXT_LENGTH,
} from "./wire-constants.js";
import {
  getCalibration,
  normalizePromptTokens,
  recordCalibratedPromptUsage,
  recordOverflow,
  resolveRequestBudget,
} from "./request-budget.js";
import {
  LUMO_CHAT_ENDPOINT,
  type LumoCompletionTarget,
  type FunctionTool,
} from "../proton/chat-completions-body.js";
import { decryptToolCallFrame } from "../proton/tool-call-frame.js";
import { V2StreamProcessor } from "../proton/chat-completions-stream.js";
import { selectNativeTools } from "./native-tools.js";
import {
  createPrivacyRestorer,
  maskClientTools,
  maskTurns,
  privacyGuardForRequest,
  type PrivacyRestorer,
} from "./privacy.js";
import {
  backoffThenRetry,
  classifyTurnPacing,
  markThrottled,
  noteResponseVolumeLane,
  paceOutgoingRequest,
  type PacingPlan,
} from "./pacer.js";
import { fromWireToolName } from "../api/tools/agent-skill-alias.js";
import {
  buildDesktopAliasReverseMap,
  fromDesktopWireName,
  type DesktopAliasReverseMap,
} from "../api/tools/desktop-tool-alias.js";
import {
  buildExpectedToolNames,
  translateToolCallContentToWire,
} from "../api/tools/wire-translation.js";
import {
  getInstructionsConfig,
  getServerInstructionsConfig,
  getLogConfig,
  getConfigMode,
  getCustomToolsConfig,
  tryGetServerConfig,
  getClientType,
  getEnableWebSearch,
  getEnableImageTools,
  getImageToolsLoopCap,
  getImagesDelivery,
  getServerConfig,
  getCompactionConfig,
  getPacingConfig,
} from "../app/config.js";
import {
  isAnnounceWithoutToolCall,
  isToolCallNarration,
  isBounceableBlankReply,
} from "../api/tools/announce.js";
import { hasUnexecutedToolCallFence } from "../api/tools/streaming-tool-detector.js";
import {
  estimateImageTokens,
  estimatePromptTokens,
} from "../app/token-estimate.js";
import {
  OUTPUT_TOKEN_CAP,
  IMAGE_FILE_NOTE_PREFIX,
  SYSTEM_NOTE_PREFIX,
  buildOutputCapFooter,
  stripBoxVoice,
} from "./box-notices.js";
import { injectInstructionsIntoTurns } from "./instructions.js";
import { resolveReasoning } from "./model-tier.js";
import {
  NativeToolCallProcessor,
  type NativeToolCallResult,
} from "../api/tools/native-tool-call-processor.js";
import {
  bytesToBase64,
  countImages,
  encryptTurnImages,
  generatedImageMarkdown,
  generatedImageReference,
  hasPlaintextImages,
  imagePayloadChars,
  limitImages,
  lumoImageMarker,
  stripImages,
  selectImageTools,
} from "../proton/image-encryption.js";
import {
  compactTurns,
  estimateTurnTokens,
  hasLargeClientCheckpoint,
  shouldRunSummaryCompaction,
} from "./compaction.js";
import {
  buildCheckpointCandidate,
  clearPendingAdvancedCompaction,
  getPriorCompactionSummary,
  getReusableCompaction,
  hasPendingAdvancedCompaction,
  storeCompactionCheckpoint,
} from "./compaction-checkpoint.js";
import { isCompactionSummaryRequest } from "./compaction-formats.js";
import { compactTurnChain } from "./upstream-compaction.js";
import { buildCompactionPrompt } from "@lumo/llm/compaction/prompt.js";
import { persistGeneratedImage } from "../app/generated-images.js";
import { dropCollidingClientTools, hasHostWebTools } from "./native-tools.js";
import {
  detectRepeatedToolCall,
  buildStuckWarning,
  detectNearRepeatedToolCall,
  buildNearRepeatWarning,
  detectRepeatedFamily,
  buildFamilyBreakerResult,
  buildFamilyStuckWarning,
  NEAR_FAMILY_BREAKER_THRESHOLD,
  BREAKER_ESCALATION_LEVEL,
  shouldBreakRepetition,
  buildBreakerResult,
  countTrailingToolRounds,
  roundFuseStage,
  buildRoundFuseRampInstruction,
  buildRoundFuseWrapUpInstruction,
  buildRoundFuseRefusal,
  ROUND_FUSE_LIMIT,
  ROUND_FUSE_MAX_WRAPUPS,
  repeatTurnsBucket,
} from "./repeat-guard.js";
import { errorMessage } from "../app/errors.js";
import { bucketForModelTier } from "../auth/accounts/plans.js";
import {
  MAX_RESUME_ATTEMPTS,
  RESUME_BACKOFF_MS,
  ReplayGate,
  STREAM_IDLE_TIMEOUT_MS,
  abortableDelay,
  abortableRead,
  isJobGoneStatus,
  newChatRecoveryJob,
} from "./stream-resume.js";

/** Native image tool arguments (describe/edit take an image_id) written as text. */
const IMAGE_ARGS_AS_TEXT_RE = /"image_id"\s*:\s*"/;

// Re-export types for external consumers
export type { LumoClientOptions, ChatResult };

/** Encryption context for decrypting a response stream. */
interface EncryptionContext {
  requestKey: AesGcmCryptoKey;
  requestId: RequestId;
}

/** Raw result of a single chat/completions request. */
interface CompletionResult {
  content: string;
  reasoning: string;
  usage?: LumoUsage;
  native: NativeToolCallResult;
  /** Why the reply ended; maps to the OpenAI finish_reason. */
  finishState: FinishState;
  /** Upstream overflow message when finishState is 'length'
   * (upstream requestCalibration.ts parseRequestedTokens feeds the
   * real prompt size back into the conversation's calibration). */
  overflowMessage?: string;
  /** Local estimate the request was planned against (calibration input). */
  estimatedPromptTokens?: number;
  /** Provider prompt_tokens for clients, with multiplied bookings scaled back
   * to the calibrated expectation (see normalizePromptTokens). */
  clientPromptTokens?: number;
  /** Server ended the completion at its hard output-token cap
   * (16384 observed); with reasoning on, thinking usually consumed
   * the whole budget. Drives the thinking-cap guard in chatWithHistory. */
  outputCapHit?: boolean;
}

/** Terminal states of a completion; maps to OpenAI finish_reason. */
export type { FinishState } from "./types.js";

/** Attach the concurrently generated title to a nested result (bounce,
 * overflow retry) that ran with `requestTitle: false`. */
async function withTitle(
  result: ChatResult,
  titlePromise: Promise<CompletionResult | null> | null,
): Promise<ChatResult> {
  const titleResult = titlePromise ? await titlePromise : null;
  const title = titleResult?.content
    ? postProcessTitle(titleResult.content)
    : result.title;
  return { ...result, title };
}

/** Empty completion carrying only a terminal finish state (normalized
 * HTTP-level failures: quota rejection, pre-stream context overflow). */
function emptyCompletionResult(
  finishState: FinishState,
  extra: Partial<CompletionResult> = {},
): CompletionResult {
  return {
    content: "",
    reasoning: "",
    native: {
      toolCall: undefined,
      toolResult: undefined,
      failed: false,
      misrouted: false,
      clientToolCalls: [],
    },
    finishState,
    estimatedPromptTokens: 0,
    ...extra,
  };
}

/** Build the bounce instruction: config text + the misrouted tool call as JSON example.
 *  Includes the prefix in the example JSON so Lumo outputs it correctly. */
function buildBounceInstruction(toolCall: ParsedToolCall): string {
  const instruction = getInstructionsConfig().forToolBounce;

  // In server mode, add the prefix to the tool name in the example
  // (the tool name in toolCall has already been stripped, so we re-add it)
  let toolName = toolCall.name;
  if (getConfigMode() === "server") {
    const prefix = getCustomToolsConfig().prefix;
    if (prefix && !toolName.startsWith(prefix)) {
      toolName = `${prefix}${toolName}`;
    }
  }

  const toolCallJson = JSON.stringify(
    { name: toolName, arguments: toolCall.arguments },
    null,
    2,
  );
  return `${instruction}\n${toolCallJson}`;
}

// Wire-string constants (finish states, error codes, retry regexes) live in
// ./wire-constants.js — one reviewable place for everything matched on the wire.

/**
 * Escalation counter for the repeat guard (process-local, per conversation:
 * tool:args). Detection firing on every request while the model re-issues
 * anyway is the failure mode — the warning wording
 * escalates with consecutive detections of the SAME call. A changed
 * argument set (model reacted) or a fresh process resets it. Stays
 * advisory: a repeated call can be a legitimate wait the result text
 * merely fails to phrase, so the guard never hard-stops.
 */
const stuckEscalation = new Map<string, number>();

/** Wrap-up rounds sent per conversation (round fuse); reset when the
 * trailing tool streak ends. */
const roundFuseWrapups = new BoundedMap<string, number>(2_000);

/** Gap after which the backend's prompt cache is assumed cold, so shrinking
 * the head costs nothing extra (the next request would re-prefill anyway). */
const IDLE_COMPACTION_GAP_MS = 60 * 60 * 1000;
const lastRequestAt = new BoundedMap<string, number>(2_000);

/** Record a request for the conversation; true when the gap since the previous
 * one was long enough for the cached prefix to be evicted. */
function noteRequestActivity(
  conversationId: string,
  now = Date.now(),
): boolean {
  const previous = lastRequestAt.get(conversationId);
  lastRequestAt.set(conversationId, now);
  return previous !== undefined && now - previous >= IDLE_COMPACTION_GAP_MS;
}

/**
 * Index of the LAST tool-result turn in a copy (native Role.ToolResult).
 * -1 = none found (e.g. legacy wrapped shape). Used by the repetition
 * breaker to know where its refusal turn attaches.
 */
function findLastToolResultIndex(turns: Turn[]): number {
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role === Role.ToolResult) return i;
  }
  return -1;
}

/** Bounce instruction for a malformed tool-call fence (broken JSON the
 * detector suppressed). Mirrors the terse note Lumo used to send to the
 * CLIENT — now sent back to LUMO as a corrective user turn instead. */
const MALFORMED_BOUNCE_INSTRUCTION =
  `${SYSTEM_NOTE_PREFIX} Your last tool call block contained invalid JSON and was not executed. ` +
  "Re-issue the call now with syntactically valid JSON in the required form.";

/** Cap-hit bounce instruction: demands a compressed final answer, not a
 * continuation of the overlong turn that exhausted the budget. */
const CAP_BOUNCE_INSTRUCTION =
  `${SYSTEM_NOTE_PREFIX} Your previous reply hit the server's per-turn output-token cap ` +
  `(${OUTPUT_TOKEN_CAP} completion tokens — reasoning, visible text and tool-call arguments ` +
  "all count). Do NOT redo the reasoning; answer again in the SAME turn with a " +
  "drastically shorter completion: final result first, no preamble, condensed " +
  "supporting facts only, and keep tool calls compact.";

/** Attached by processStream: whether output was already streamed to the client. */
interface RetryableErrorInfo {
  hadPartialOutput?: boolean;
}

function isRetryableCompletionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const info = error as Error & RetryableErrorInfo;
  // Never retry when the client may already have received part of the answer.
  if (info.hadPartialOutput) return false;
  return TRANSIENT_COMPLETION_ERROR_RE.test(error.message);
}

/** The quota bucket a tier bills against. 'auto' means upstream routing;
 * when it dies quota-dead with no applied category we assume max (the
 * premium bucket — worst case the failover checks lite too). */
function quotaBucketFor(tier: LumoModelTier, applied?: string): "lite" | "max" {
  if (applied === "lite") return "lite";
  if (applied === "max") return "max";
  // bucketForModelTier is the SSOT tier→bucket mapping; this client wrapper
  // only ever bills lite or max (images are not a completion bucket).
  return bucketForModelTier(tier) === "lite" ? "lite" : "max";
}

function buildAnnounceBounceInstruction(): string {
  if (getConfigMode() === "server") {
    return getServerInstructionsConfig().forAnnounceBounce;
  }
  return (
    "Note: your last message announced a tool action but did not emit a tool call. " +
    "Output the tool call NOW as JSON text in a ```json code block. No preamble."
  );
}

/** Clean output-cap hit: the cap fired on a "stop" completion that carries
 * no tool traffic (misrouted or native tool calls need their own handling). */
function hitCleanOutputCap(main: CompletionResult): boolean {
  return (
    Boolean(main.outputCapHit) &&
    main.finishState === "stop" &&
    main.native.clientToolCalls.length === 0 &&
    !main.native.toolCall
  );
}

function capHitDebugLog(
  conversationId: string | undefined,
  main: CompletionResult,
) {
  return {
    conversationId,
    completionTokens: main.usage?.completion_tokens,
    reasoningTokens: main.usage?.completion_tokens_details?.reasoning_tokens,
    reasoningPresent: Boolean(main.reasoning),
    contentLength: main.content.length,
  };
}

/** Bounce kinds feeding the tool_bounces_total funnel metric: misroute
 * (native-pipeline escape), cap (output-token cap), image (image-tool args
 * written as text), announce (narration without a call), malformed
 * (unexecuted tool-call fence). */
type BounceKind = "misroute" | "cap" | "image" | "announce" | "malformed";

export class LumoClient {
  constructor(
    private protonApi: ProtonApi,
    private defaultOptions?: Partial<LumoClientOptions>,
  ) {}

  /** Whether completions this client sends to Proton are U2L-encrypted
   * (per-instance default; per-request overrides possible, but the bridge
   * routes everything through the configured client). Mirrors the default
   * in chatWithHistory's destructure — keep both in sync. */
  get u2lEnabled(): boolean {
    return this.defaultOptions?.enableEncryption ?? true;
  }

  /**
   * Send a message and stream the response
   */
  async chat(
    message: string,
    onChunk?: (content: string) => void,
    options: LumoClientOptions = {},
  ): Promise<ChatResult> {
    const turns: Turn[] = [{ role: Role.User, content: message }];
    return this.chatWithHistory(turns, onChunk, options);
  }

  /**
   * Process the OpenAI-style SSE stream: decrypt content/reasoning, drain
   * reasoning to its sink, feed native tool calls/results, capture usage.
   */
  private async processStream(
    stream: ReadableStream<Uint8Array>,
    encryptionContext: EncryptionContext | undefined,
    opts: {
      onChunk?: (content: string) => void;
      onReasoning?: (content: string) => void;
      suppressBounce: boolean;
      expectedToolNames?: ReadonlySet<string>;
      /** Desktop connector translation reverse map (desktop-tool-alias.ts):
       * desktop wire name → client tool + argument mapping for THIS request. */
      desktopAliasReverseMap?: DesktopAliasReverseMap;
      /** Labels for Cloud-native tool activity (web_search & friends),
       * delivered as self-contained "packets" (newline-delimited) through
       * the same callback the routes wire into the thinking channel. */
      onNativeActivity?: (label: string) => void;
      /** Privacy guard (outbound masking ran on this request): restores
       * placeholders in streamed text, reasoning and tool-call arguments. */
      privacyRestorer?: PrivacyRestorer;
      /** Origin for clickable generated-image links; absent = file:// path. */
      imageBaseUrl?: string;
      /** Resumable job (main chat completion only): transport interruptions
       * reopen the job's resume endpoint and continue the same stream. */
      resume?: {
        state: GenerationRecoveryState;
        signal?: AbortSignal;
      };
    },
  ): Promise<CompletionResult> {
    const nativeToolProcessor = new NativeToolCallProcessor(
      opts.suppressBounce,
      opts.expectedToolNames,
      // Wrap as a standalone packet: leading newline when reasoning text is
      // mid-stream, trailing newline so subsequent reasoning starts fresh.
      opts.onNativeActivity
        ? (label) => opts.onNativeActivity?.(`\n[${label}]\n`)
        : undefined,
      opts.desktopAliasReverseMap,
    );

    const processor = new V2StreamProcessor();
    let content = "";
    let reasoning = "";
    let usage: LumoUsage | undefined;
    let suppressChunks = false;
    let abortEarly = false;
    let streamEnded = false;
    let terminalSeen = false;
    let toolActivitySeen = false;
    let messageGate: ReplayGate | undefined;
    let reasoningGate: ReplayGate | undefined;
    let finishState: FinishState = "stop";
    let overflowMessage: string | undefined;
    // Set by the usage chunk: the server hard-caps completions at
    // THINKING_OUTPUT_CAP tokens; at that point reasoning has usually
    // consumed the whole budget and the reply is empty or cut mid-sentence.
    let outputCapHit = false;
    // File paths of generated images, appended after the reply (footer).
    const pendingDiskNotes: string[] = [];

    // Response chunks (text and image) share one AEAD associated-data string
    // (upstream transforms/decrypt.ts); a divergence here silently breaks decryption.
    const responseChunkAd = () =>
      encryptionContext
        ? `lumo.response.${encryptionContext.requestId}.chunk`
        : "";

    // Decrypt an encrypted chunk. On failure, return null so the caller drops
    // the chunk (matching Proton's client) rather than emitting ciphertext.
    const decrypt = async (
      text: string,
      encrypted?: boolean,
    ): Promise<string | null> => {
      if (encrypted && encryptionContext) {
        const adString = responseChunkAd();
        try {
          return await decryptString(
            text,
            encryptionContext.requestKey,
            adString,
          );
        } catch (error) {
          logger.error({ error }, "Failed to decrypt chunk; dropping");
          return null;
        }
      }
      return text;
    };

    const emitMessageText = (text: string) => {
      if (text.length === 0) return;
      const shown = opts.privacyRestorer?.push("message", text) ?? text;
      if (shown.length === 0) return;
      content += shown;
      if (!suppressChunks) {
        opts.onChunk?.(shown);
      }
    };

    const emitReasoningText = (text: string) => {
      if (text.length === 0) return;
      const shown = opts.privacyRestorer?.push("reasoning", text) ?? text;
      if (shown.length === 0) return;
      reasoning += shown;
      opts.onReasoning?.(shown);
    };

    const processMessage = async (
      msg: ReturnType<V2StreamProcessor["processChunk"]>[number],
    ) => {
      switch (msg.type) {
        case "token_data": {
          if (msg.target === "message") {
            const decrypted = await decrypt(msg.content, msg.encrypted);
            if (decrypted === null) break;
            emitMessageText(
              messageGate ? messageGate.feed(decrypted) : decrypted,
            );
          } else if (msg.target === "reasoning") {
            const decrypted = await decrypt(msg.content, msg.encrypted);
            if (decrypted === null) break;
            emitReasoningText(
              reasoningGate ? reasoningGate.feed(decrypted) : decrypted,
            );
          } else if (msg.target === "tool_call") {
            toolActivitySeen = true;
            // Complete tool call; emitted by finalize(). With U2L the scheduler
            // encrypts client-tool arguments into ciphertext strings inside the
            // frame; decryptToolCallFrame mirrors the upstream transform and
            // passes non-encrypted frames through untouched.
            const rawFrame = await decryptToolCallFrame(msg.content, (text) =>
              decrypt(text, true),
            );
            const frame =
              opts.privacyRestorer?.unmaskJson(rawFrame) ?? rawFrame;
            if (nativeToolProcessor.feedToolCall(frame)) {
              suppressChunks = true;
              abortEarly = true;
            }
          }
          break;
        }
        case "server_tool_call": {
          toolActivitySeen = true;
          // Client tools ride the delta.tool_calls channel (upstream executes
          // them from the delta accumulator); the chat.tool_call announce/
          // dispatch pair would feed the processor twice. Skip it.
          // The announce carries the WIRE name (desktop alias: bash__run /
          // filesystem__fs_*, agent-skill alias: agent_skill) while
          // expectedToolNames speaks the INTERNAL names — resolve the alias
          // chain first or the skip misses and the same call gets processed
          // twice (once via announce with degraded args, once via the real
          // frame: the paired ghost-call symptom).
          const announceName = fromDesktopWireName(
            fromWireToolName(msg.name),
            opts.desktopAliasReverseMap ?? new Map(),
            opts.expectedToolNames,
          );
          if (opts.expectedToolNames?.has(announceName)) {
            break;
          }
          // Native tool call (e.g. proton_info); normalize into the tool processor.
          let args =
            msg.arguments !== undefined
              ? await decrypt(msg.arguments, msg.encrypted)
              : "";
          if (args === null) break;
          if (args && opts.privacyRestorer) {
            args = opts.privacyRestorer.unmaskJson(args);
          }
          let parsedArgs: unknown = {};
          let argsParseable = true;
          try {
            parsedArgs = args ? JSON.parse(args) : {};
          } catch {
            // Upstream parity (mergePendingClientToolCalls, client-tools.ts
            // "still-encrypted" guard): calls whose arguments do not parse
            // as JSON are DROPPED, never forwarded with a garbage string.
            argsParseable = false;
          }
          if (
            !argsParseable ||
            (typeof parsedArgs === "object" && parsedArgs === null)
          ) {
            logger.warn(
              { tool: msg.name },
              "[tools] server_tool_call with unparseable arguments — dropping",
            );
            break;
          }
          // Upstream parity (ServerToolCallMessage.call_id): carry the call id
          // so the processor's id-based dedup collapses an announce/dispatch
          // pair that slips past the name-skip filter above.
          const json = JSON.stringify({
            ...(typeof msg.call_id === "string" ? { id: msg.call_id } : {}),
            name: msg.name,
            arguments: parsedArgs,
          });
          if (nativeToolProcessor.feedToolCall(json)) {
            suppressChunks = true;
            abortEarly = true;
          }
          break;
        }
        case "server_tool_result": {
          toolActivitySeen = true;
          const result = await decrypt(msg.content, msg.encrypted);
          if (result === null) break;
          nativeToolProcessor.feedToolResult(result);
          break;
        }
        case "image_data": {
          // Generated/edited image. Encrypted images are AES-GCM ciphertext of the
          // raw bytes under the response AD (upstream transforms/decrypt.ts).
          let base64: string;
          if (msg.encrypted) {
            if (!encryptionContext) {
              logger.error("Encrypted image without request key; dropping");
              break;
            }
            try {
              const adString = responseChunkAd();
              const bytes = await decryptUint8Array(
                msg.data,
                encryptionContext.requestKey,
                adString,
              );
              base64 = bytesToBase64(bytes);
            } catch (error) {
              logger.error({ error }, "Failed to decrypt image; dropping");
              break;
            }
          } else {
            base64 = msg.data;
          }
          logger.info(
            {
              imageId: msg.image_id,
              bytes: Math.floor((base64.length * 3) / 4),
            },
            "Received generated image",
          );
          const onDisk = persistGeneratedImage(msg.image_id, base64);
          // Client sees markdown with the image; persisted text keeps only Lumo's marker.
          content += `\n\n${lumoImageMarker(msg.image_id, "assistant")}\n\n`;
          if (!suppressChunks) {
            const useReference =
              getImagesDelivery() === "reference" && !!onDisk;
            // Clickable link when the caller told us its origin; the
            // /images route serves the same file by id. file:// stays as the
            // fallback for callers that only read the filesystem (CLI).
            const referenceUrl = opts.imageBaseUrl
              ? `${opts.imageBaseUrl.replace(/\/+$/, "")}/images/${basename(onDisk!)}`
              : `file://${onDisk}`;
            opts.onChunk?.(
              useReference
                ? generatedImageReference(msg.image_id, referenceUrl)
                : generatedImageMarkdown(msg.image_id, base64),
            );
            // The file path is appended AFTER the model's reply: image markdown
            // arrives mid-stream during the tool phase, and a note wedged
            // between it and the reply read as part of the answer.
            if (onDisk && !useReference) {
              pendingDiskNotes.push(onDisk);
            }
          }
          break;
        }
        case "usage":
          usage = msg.usage;
          if (
            typeof usage?.completion_tokens === "number" &&
            usage.completion_tokens >= OUTPUT_TOKEN_CAP
          ) {
            outputCapHit = true;
          }
          if (usage?.remaining_limits) {
            const gauges = getMetrics()?.lumoRemainingLimits;
            for (const [bucket, remaining] of Object.entries(
              usage.remaining_limits,
            )) {
              if (remaining !== null && remaining !== undefined) {
                gauges?.set({ bucket }, remaining);
              }
            }
          }
          if (usage?.applied_limit_category) {
            const categories: Record<string, number> = {
              lite: 1,
              max: 2,
              images: 3,
            };
            getMetrics()?.lumoAppliedLimitCategory.set(
              categories[usage.applied_limit_category] ?? 0,
            );
          }
          break;
        case "timeout":
        case "rejected": {
          // Upstream parity (core/client.ts terminal classification): these
          // are stable terminal codes (generation-terminal.ts), classified as
          // serverFailure — not generic errors to swallow silently. Surfacing
          // them as an error keeps our retry/failover machinery from treating
          // a dead generation as a successful empty "stop" completion.
          getMetrics()?.wireAnomaliesTotal.inc({ kind: msg.type });
          throw new Error(`Lumo generation terminated: ${msg.type}`);
        }
        case "harmful":
          // Upstream streams a harmful event and ends normally (the UI shows
          // its own notice); it does not raise. Ending gracefully surfaces
          // finish_reason: content_filter to OpenAI clients instead of a
          // mid-stream error, matching what they expect.
          finishState = "content_filter";
          abortEarly = true;
          break;
        case "error":
          // Upstream maps the context-length error code to a distinct client
          // event, not a crash: end gracefully so OpenAI clients receive
          // finish_reason: length with the partial content they already saw.
          if (msg.code === WIRE_ERROR_CODE_CONTEXT_LENGTH) {
            finishState = "length";
            overflowMessage = msg.message ?? undefined;
            abortEarly = true;
            break;
          }
          // Upstream mapStreamErrorCode (generation-terminal.ts): the stable
          // terminal codes arrive here as error chunks; timeout/rejected mean
          // the generation died server-side — same treatment as the legacy
          // `{type:...}` lines, not a generic retryable error.
          if (msg.code === "timeout" || msg.code === "rejected") {
            getMetrics()?.wireAnomaliesTotal.inc({ kind: msg.code });
            throw new Error(
              `Lumo generation terminated: ${msg.code}${
                msg.message ? `: ${msg.message}` : ""
              }`,
            );
          }
          // Quota exhausted (webapp MaxModelAvailability/
          // unavailable_limit_reached): the webapp pauses the composer and
          // waits; throwing here made OpenCode retry immediately and burn
          // further requests. End the stream gracefully with the quota
          // error surfaced as finish reason, so the agent stops.
          if (isLimitReached(msg.code, msg.message)) {
            getMetrics()?.wireAnomaliesTotal.inc({
              kind: FINISH_STATE_LIMIT_REACHED,
            });
            finishState = FINISH_STATE_LIMIT_REACHED;
            abortEarly = true;
            break;
          }
          // Anomaly tracking: an error that matched neither the known quota
          // code nor the fallback message shape may be a renamed upstream
          // code — count it so a schema shift shows in /metrics before users
          // report opaque failures.
          if (
            msg.code &&
            !isLimitReachedErrorCode(msg.code) &&
            typeof msg.message === "string"
          ) {
            getMetrics()?.wireAnomaliesTotal.inc({
              kind: "unclassified_error",
            });
            logger.warn(
              { code: msg.code, message: msg.message },
              "Unclassified upstream error code — check if a wire constant needs updating",
            );
          }
          throw new Error(
            `API returned error${msg.message ? `: ${msg.message}` : ""}`,
          );
        case "done":
          terminalSeen = true;
          abortEarly = true;
          break;
      }
    };

    let chunkCount = 0;
    let byteCount = 0;
    streamDebug("upstream.open", {
      expectedToolNames: opts.expectedToolNames?.size ?? 0,
    });

    // Drive one byte stream from its current reader into the shared processor
    // and accumulators. `clean` resolves when the stream reached a terminal
    // (or untracked non-resumable end); otherwise a transport interruption.
    const consumeStream = async (
      currentReader: ReadableStreamDefaultReader<Uint8Array>,
      currentDecoder: TextDecoder,
    ): Promise<
      | { clean: true }
      | { clean: false; interrupted: "read"; error: unknown }
      | { clean: false; interrupted: "eof" }
    > => {
      while (true) {
        let readResult: ReadableStreamReadResult<Uint8Array>;
        try {
          readResult = await abortableRead(
            currentReader,
            STREAM_IDLE_TIMEOUT_MS,
            opts.resume?.signal,
          );
        } catch (readError) {
          if (opts.resume?.signal?.aborted) throw readError;
          if (opts.resume && !toolActivitySeen && !abortEarly) {
            streamWarn("upstream.read.interrupted", {
              error: errorMessage(readError),
              chunkCount,
              byteCount,
              contentLen: content.length,
              reasoningLen: reasoning.length,
            });
            return { clean: false, interrupted: "read", error: readError };
          }
          streamWarn("upstream.read.error", {
            error: readError,
            chunkCount,
            byteCount,
            contentLen: content.length,
            reasoningLen: reasoning.length,
          });
          throw readError;
        }
        const { done, value } = readResult;
        if (done) {
          // EOF without a round terminal (done/error/harmful/abortEarly) is a
          // truncated transport, not a finished generation.
          if (
            opts.resume &&
            !abortEarly &&
            !terminalSeen &&
            !toolActivitySeen
          ) {
            streamWarn("upstream.eof.interrupted", {
              chunkCount,
              byteCount,
              contentLen: content.length,
              reasoningLen: reasoning.length,
            });
            return { clean: false, interrupted: "eof" };
          }
          streamEnded = true;
          streamDebug("upstream.done", {
            chunkCount,
            byteCount,
            contentLen: content.length,
            reasoningLen: reasoning.length,
            finishState,
            abortEarly,
          });
          return { clean: true };
        }
        chunkCount += 1;
        byteCount += value.byteLength;
        const chunk = currentDecoder.decode(value, { stream: true });
        for (const msg of processor.processChunk(chunk)) {
          await processMessage(msg);
        }
        if (processor.hasToolCallDeltas()) toolActivitySeen = true;
        if (abortEarly) return { clean: true };
      }
    };

    let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      let reader = stream.getReader();
      activeReader = reader;
      let decoder = new TextDecoder("utf-8");
      let resumesUsed = 0;
      let outcome = await consumeStream(reader, decoder);
      while (!outcome.clean) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
        const resume = opts.resume;
        if (!resume || resume.signal?.aborted) {
          if (outcome.interrupted === "read") throw outcome.error;
          break;
        }
        let resumed: ReadableStream<Uint8Array> | undefined;
        let resumeError: unknown;
        while (resumesUsed < MAX_RESUME_ATTEMPTS) {
          const backoff =
            RESUME_BACKOFF_MS[
              Math.min(resumesUsed, RESUME_BACKOFF_MS.length - 1)
            ];
          resumesUsed += 1;
          await abortableDelay(backoff, resume.signal);
          logger.warn(
            { jobId: resume.state.jobId, attempt: resumesUsed },
            "Resuming interrupted upstream stream",
          );
          try {
            resumed = await resumeChatEndpoint(
              this.protonApi as unknown as ProtonUpstreamApi,
              resume.state,
              resume.signal,
            );
            break;
          } catch (error) {
            resumeError = error;
            const status = (error as ProtonApiError).status;
            if (isJobGoneStatus(status)) {
              logger.warn(
                { jobId: resume.state.jobId, status },
                "Resume job gone; giving up",
              );
              resumesUsed = MAX_RESUME_ATTEMPTS;
              break;
            }
            logger.warn(
              { jobId: resume.state.jobId, status, error: errorMessage(error) },
              "Resume request failed",
            );
          }
        }
        if (!resumed) {
          // No resume left: an interrupted EOF ends the stream gracefully; a
          // read failure surfaces the original read error.
          if (outcome.interrupted === "read") {
            throw outcome.error ?? resumeError;
          }
          break;
        }
        reader = resumed.getReader();
        activeReader = reader;
        decoder = new TextDecoder("utf-8");
        // A resumed stream may replay bytes already seen: gate text per target
        // so the client never gets duplicate content/reasoning.
        messageGate = new ReplayGate(() => content);
        reasoningGate = new ReplayGate(() => reasoning);
        outcome = await consumeStream(reader, decoder);
      }
      // Flush the decoder and any trailing buffered line + accumulated tool calls.
      const tail = decoder.decode();
      if (tail) {
        for (const msg of processor.processChunk(tail)) {
          await processMessage(msg);
        }
      }
      if (messageGate) emitMessageText(messageGate.flush());
      if (reasoningGate) emitReasoningText(reasoningGate.flush());
      for (const msg of processor.finalize()) {
        await processMessage(msg);
      }
      if (opts.privacyRestorer) {
        const tailContent = opts.privacyRestorer.flush("message");
        if (tailContent.length > 0) {
          content += tailContent;
          if (!suppressChunks) opts.onChunk?.(tailContent);
        }
        const tailReasoning = opts.privacyRestorer.flush("reasoning");
        if (tailReasoning.length > 0) {
          reasoning += tailReasoning;
          opts.onReasoning?.(tailReasoning);
        }
      }

      nativeToolProcessor.finalize();
      // Footer: image file paths AFTER the model's reply, one line each.
      if (pendingDiskNotes.length > 0 && !suppressChunks) {
        opts.onChunk?.(
          `\n\n${pendingDiskNotes.map((p) => `${IMAGE_FILE_NOTE_PREFIX}${p}`).join("\n")}\n\n`,
        );
      }
      return {
        content,
        reasoning,
        usage,
        native: nativeToolProcessor.getResult(),
        finishState,
        overflowMessage,
        outputCapHit,
      };
    } catch (error) {
      // Clean retry (nothing emitted) vs. mid-answer failure.
      (error as Error & RetryableErrorInfo).hadPartialOutput =
        content.length > 0 || reasoning.length > 0;
      streamWarn("upstream.error", {
        error,
        chunkCount,
        byteCount,
        contentLen: content.length,
        reasoningLen: reasoning.length,
        finishState,
      });
      throw error;
    } finally {
      // Did the model text we received from Proton carry the client-visible
      // abort phrase? If yes it originated upstream (model/instruction); if
      // never, the client (OpenCode) produced it. WARN either way is too
      // noisy, so only the hit is logged.
      scanForSuspect(content, "upstream.content", {
        reasoningLen: reasoning.length,
      });
      scanForSuspect(reasoning, "upstream.reasoning", {
        contentLen: content.length,
      });
      // Cancel the upstream body if we stopped early (e.g. misrouted-tool abort).
      if (!streamEnded && activeReader) {
        streamDebug("upstream.cancel", {
          chunkCount,
          byteCount,
          abortEarly,
          finishState,
        });
        try {
          await activeReader.cancel();
        } catch {
          // ignore
        }
      }
      try {
        activeReader?.releaseLock();
      } catch {
        // ignore
      }
    }
  }

  /** POST with exponential backoff on retryable errors (429/5xx).
   * Re-throws the last error once attempts are exhausted. When the caller
   * wired a quota probe, a retryable 429 is checked against the live
   * bucket state first: both message buckets empty means quota exhaustion,
   * which never clears inside a backoff window — fail fast into the
   * failover path instead of pacing into a wall. */
  private async postWithRetry(
    endpoint: string,
    body: unknown,
    signal?: AbortSignal,
    recovery?: GenerationRecoveryState,
  ): Promise<ReadableStream<Uint8Array>> {
    let lastError: ProtonApiError | undefined;
    for (let attempt = 0; ; attempt++) {
      // Client disconnected during backoff/wait: stop retrying, fail fast,
      // let the route error path release the queue lane.
      if (signal?.aborted) throw new Error(CLIENT_DISCONNECTED_MESSAGE);
      if (attempt > 0) {
        const reason = String(lastError?.status ?? "unknown");
        await backoffThenRetry(
          attempt,
          reason,
          "Retryable Proton error; backing off before retry",
        );
      }
      try {
        return (await callChatEndpoint(
          this.protonApi as unknown as ProtonUpstreamApi,
          body as Parameters<typeof callChatEndpoint>[1],
          { endpoint, signal, ...(recovery ? { recovery } : {}) },
        )) as ReadableStream<Uint8Array>;
      } catch (error) {
        const status = (error as ProtonApiError).status;
        // Quota exhaustion surfaces as HTTP 429 too, but unlike a plain
        // rate limit it never clears within a backoff window — retrying
        // just burns pacing and spams the API (seen live: 3 pointless
        // retries against a daily quota). Fail fast; the route-level
        // quota handling (finish-state failover / 429 to client) owns
        // the response.
        if (status === 429) {
          const err = error as ProtonApiError;
          if (isLimitReached(err.Code, err.message)) {
            (err as ProtonApiError & RetryableErrorInfo).hadPartialOutput =
              true;
            throw error;
          }
          if (this.defaultOptions?.quotaProbe) {
            try {
              const limits = await this.defaultOptions.quotaProbe();
              if (isQuotaDrained(limits)) {
                logger.warn(
                  "429 with drained buckets (live probe) — treating as quota exhaustion",
                );
                (err as ProtonApiError & RetryableErrorInfo).hadPartialOutput =
                  true;
                throw error;
              }
            } catch (probeError) {
              if (probeError === error) throw error;
              logger.debug(
                { error: probeError },
                "Quota probe during 429 handling failed; falling back to retry",
              );
            }
          }
        }
        const retryable =
          status === 429 ||
          (status !== undefined && status >= 500 && status <= 599);
        if (!retryable || attempt >= getPacingConfig().retry.maxAttempts)
          throw error;
        lastError = error as ProtonApiError;
      }
    }
  }

  /** Encrypt (optionally), build the body, POST, and process one completion. */
  private async runCompletion(
    turns: Turn[],
    params: {
      endpoint: string;
      tier: LumoModelTier;
      enableReasoning: boolean;
      tools: ToolName[];
      /** Native-mode client function tools riding the request tools array. */
      clientTools?: FunctionTool[];
      enableEncryption: boolean;
      target: LumoCompletionTarget;
      onChunk?: (content: string) => void;
      onReasoning?: (content: string) => void;
      suppressBounce: boolean;
      /** Classified from the RAW turns before instruction injection. */
      plan: PacingPlan;
      /** Pacer lane (bucket routing: per-account identity). */
      pacerLane?: string;
      /** Feeds per-conversation calibration from real prompt_tokens. */
      conversationId?: string;
      /** Aborts the upstream fetch when the requesting HTTP client
       * disconnects (ESC/stop). Flow: route listens on req "close",
       * aborts the controller, chain: chatWithHistory -> runCompletion
       * -> postWithRetry -> protonApi -> fetch. Title/bounce completions
       * inherit it — a disconnected client wants the whole turn dead. */
      signal?: AbortSignal;
      /** Origin for clickable generated-image links; absent = file:// path. */
      imageBaseUrl?: string;
      /** Main chat completions only: mark the request resumable and transparently
       * resume the Proton job on transport interruptions. Aux completions
       * (title, compaction summaries) stay plain. */
      resumable?: boolean;
    },
  ): Promise<CompletionResult> {
    let processedTurns = turns;
    // Outbound history translation (wire-translation.ts): a replayed client
    // tool_call frame carries the CLIENT's tool name, but the model is shown
    // the WIRE tool list (aliases applied). Rewrite the frame name to the
    // advertised wire form so history and schemas agree;
    // names not advertised pass through untouched.
    if (turns.some((t) => t.role === Role.ToolCall)) {
      const wireTools = params.clientTools ?? [];
      processedTurns = turns.map((t) =>
        t.role === Role.ToolCall && typeof t.content === "string"
          ? {
              ...t,
              content: translateToolCallContentToWire(t.content, wireTools),
            }
          : t,
      );
    }
    // Privacy guard (Stage 1 patterns): mask the outbound copy only — the
    // caller's turns and persisted history stay raw. Runs after compaction
    // and instruction injection (the callers hand us the request copy) and
    // before encryption. A masking error fails the request (fail closed).
    const privacyGuard = privacyGuardForRequest(params.conversationId);
    let privacyRestorer: PrivacyRestorer | undefined;
    if (privacyGuard) {
      processedTurns = maskTurns(privacyGuard, processedTurns);
      privacyRestorer = createPrivacyRestorer(privacyGuard);
    }
    let encryption: { requestKeyEncB64: string; requestId: string } | undefined;
    let encryptionContext: EncryptionContext | undefined;

    if (params.enableEncryption) {
      const requestKey = await generateRequestKey();
      const requestId = generateRequestId();
      const encryptionParams = new RequestEncryptionParams(
        requestKey,
        requestId,
      );
      const requestKeyEncB64 =
        await encryptionParams.encryptRequestKey(DEFAULT_LUMO_PUB_KEY);
      processedTurns = await encryptTurnImages(
        await encryptTurns(processedTurns, encryptionParams),
        encryptionParams,
      );
      if (hasPlaintextImages(processedTurns)) {
        // Never let an image leave the proxy unencrypted when U2L is on.
        throw new Error(
          "Refusing to send unencrypted image with encryption enabled",
        );
      }
      encryption = { requestKeyEncB64, requestId: encryptionParams.requestId };
      encryptionContext = {
        requestKey: encryptionParams.requestKey,
        requestId: encryptionParams.requestId,
      };
      logger.debug(
        { requestId: encryptionParams.requestId },
        "Completion encryption context",
      );
    }

    // Native tools win name collisions with host tools (native-tools.ts):
    // filter BEFORE merging so the wire never carries two same-named schemas
    // and expectedToolNames below stays consistent with what was advertised.
    const mergedClientTools = dropCollidingClientTools(
      privacyGuard
        ? maskClientTools(privacyGuard, params.clientTools)
        : params.clientTools,
      params.tools,
    );
    // The request body is built by the synced upstream
    // builder (toChatCompletionsBody), not our local dialect. Server tools
    // ride request.options.tools; client (agent) tools ride options.clientTools
    // so upstream's ordering ([...server, ...client]) and shapes apply.
    const generationRequest: LumoApiGenerationRequest = {
      type: "generation_request",
      turns: processedTurns as unknown as LumoApiGenerationRequest["turns"],
      options: { tools: params.tools },
      ...(encryption
        ? {
            request_key: encryption.requestKeyEncB64,
            request_id: encryption.requestId,
          }
        : {}),
    };
    const body = toChatCompletionsBody(generationRequest, {
      modelTier: params.tier,
      enableReasoning: params.enableReasoning,
      clientTools: (mergedClientTools ??
        []) as unknown as ChatCompletionsFunctionTool[],
      // Headless: pin the configured identity (server.clientType, default
      // lumo_desktop). The upstream default (isDesktopEnvironment()
      // ? LumoDesktop : Frontend) would always resolve to 'frontend' in Node.
      clientType: getClientType() as LumoClientType,
      ...(params.target ? { target: params.target } : {}),
      ...(encryption
        ? {
            requestKey: encryption.requestKeyEncB64,
            requestId: encryption.requestId,
          }
        : {}),
    });

    // Resumable job id + token for the main chat completion.
    const recoveryJob = params.resumable ? newChatRecoveryJob() : undefined;
    const attemptBody = body;

    // Byte-based estimate, used ONLY as fallback when the usage chunk
    // carries no prompt_tokens. Images count flat per image (upstream
    // estimateRequestContextUsage); their base64 payload is subtracted
    // because it is not text.
    const imageCount = countImages(processedTurns);
    const bytes = Math.max(
      0,
      Buffer.byteLength(JSON.stringify(attemptBody), "utf8") -
        imagePayloadChars(processedTurns),
    );
    const estimatedPromptTokens =
      estimatePromptTokens(bytes) + estimateImageTokens(imageCount);

    // Human-like pacing; the caller classified the plan from the raw turns.
    // Lane-scoped: a pooled serving account paces on its own identity.
    await paceOutgoingRequest(params.plan, params.pacerLane);

    // Retry only when nothing was streamed yet; backoff and re-dispatch
    // go through the pacer like any other request.
    for (let attempt = 0; ; attempt++) {
      if (attempt > 0) {
        await backoffThenRetry(
          attempt,
          "stream",
          "Backing off before completion retry",
        );
        await paceOutgoingRequest(params.plan, params.pacerLane);
      }
      try {
        // Desktop connector aliases (desktop-tool-alias.ts): the merged
        // tools on the wire may carry desktop names (bash__run,
        // filesystem__fs_*) that the internal surfaces must never see.
        // expectedToolNames keeps INTERNAL names (fromDesktopWireName after
        // the agent-skill fromWireToolName) so misroute detection matches
        // what the processor resolves incoming calls to; the processor gets
        // the same reverse map so it can resolve + repair desktop calls.
        const desktopAliasReverseMap =
          buildDesktopAliasReverseMap(mergedClientTools);
        // expectedToolNames speaks INTERNAL names (shared alias chain in
        // wire-translation.ts) so misroute detection matches what the
        // processor resolves incoming calls to.
        const expectedToolNames = buildExpectedToolNames(mergedClientTools);
        const stream = await this.postWithRetry(
          params.endpoint,
          attemptBody,
          params.signal,
          recoveryJob,
        );

        const result = await this.processStream(stream, encryptionContext, {
          ...(recoveryJob
            ? { resume: { state: recoveryJob, signal: params.signal } }
            : {}),
          onChunk: params.onChunk,
          onReasoning: params.onReasoning,
          suppressBounce: params.suppressBounce,
          expectedToolNames,
          desktopAliasReverseMap,
          // Cloud-native tool activity rides the reasoning channel: the
          // routes wire onReasoning into the thinking/reasoning event stream,
          // so web_search & co. render live (ThinkingPath behavior).
          onNativeActivity: params.onReasoning,
          privacyRestorer,
          imageBaseUrl: params.imageBaseUrl,
        });

        if (params.target === "message")
          noteResponseVolumeLane(
            params.pacerLane ?? undefined,
            result.content.length,
          );

        // Proton reports the real prompt_tokens in the `usage` SSE chunk.
        // Take it; fall back to the byte estimate only when it is absent,
        // and log real vs estimated so the estimator can be verified
        // against real traffic.
        if (result.usage) {
          const realPromptTokens = result.usage.prompt_tokens;
          const hasReal =
            typeof realPromptTokens === "number" && realPromptTokens > 0;
          if (hasReal && estimatedPromptTokens > 0) {
            logger.debug(
              {
                realPromptTokens,
                estimatedPromptTokens,
                ratio: Number(
                  (realPromptTokens / estimatedPromptTokens).toFixed(3),
                ),
              },
              "prompt token calibration sample",
            );
            // Upstream requestCalibration.ts recordPromptUsage: blend
            // the real/estimate ratio into the per-conversation calibration
            // so future budgets compare local units against the real window.
            if (params.conversationId && params.target === "message") {
              // Calibration must be fed the SAME estimate scale that
              // compactTurns compares against the budget (turn chars/4),
              // not the encrypted-body byte estimate — otherwise the ratio
              // absorbs transport/encryption overhead and the budget path
              // stays blind (ratio ~1.07 vs real ~1.8 on the turn scale).
              const turnEstimate = estimateTurnTokens(turns);
              if (turnEstimate > 0) {
                result.clientPromptTokens = normalizePromptTokens(
                  realPromptTokens,
                  turnEstimate,
                  getCalibration(params.conversationId),
                );
                recordCalibratedPromptUsage(
                  params.conversationId,
                  turnEstimate,
                  realPromptTokens,
                );
              }
            }
          }
          if (!hasReal) {
            result.usage.prompt_tokens = estimatedPromptTokens;
          }
        }

        // The local estimate survives on the result so the overflow path
        // (recordOverflow) can calibrate even when usage was absent.
        result.estimatedPromptTokens = estimatedPromptTokens;

        return result;
      } catch (error) {
        const message = errorMessage(error);
        // Client disconnect (ESC/stop): never retry — the requester is
        // gone; the lane must free immediately, not back off and re-run.
        if (params.signal?.aborted) {
          logger.info("Completion aborted by client disconnect");
          throw error;
        }
        if (
          attempt >= getPacingConfig().retry.maxAttempts - 1 ||
          !isRetryableCompletionError(error)
        ) {
          logger.warn({ error: message }, "Completion failed (not retryable)");
          throw error;
        }
        logger.warn(
          { attempt: attempt + 1, error: message },
          "Transient completion error; retrying",
        );
      }
    }
  }

  /** Re-ask after appending the assistant reply and a corrective user
   * turn. Runs at bounceDepth+1 (no title of its own) and carries the
   * concurrent title so it isn't wasted or re-derived from the synthetic
   * bounce transcript. `kind` feeds the tool_bounces_total funnel metric
   * (misroute / cap / image / announce). */
  /** Aux completions (compaction summary, title): explicit `tools: []` (a
   * bounce/title request must never advertise tools), no bounce repair, aux
   * plan, same pacer lane as the serving account. Compaction summaries are
   * judgment work on dense text and take the configured summarizer model and
   * reasoning mode; titles stay on the fast tier without reasoning. */
  private async runAuxCompletion(
    content: string,
    opts: {
      endpoint: string;
      enableEncryption: boolean;
      target: "message" | "title";
      tier?: LumoModelTier;
      enableReasoning?: boolean;
      pacerLane?: string;
      signal?: AbortSignal;
      onUsage?: (usage: LumoUsage) => void;
    },
  ): Promise<CompletionResult> {
    const result = await this.runCompletion([{ role: Role.User, content }], {
      endpoint: opts.endpoint,
      tier: opts.tier ?? "lumo-lite",
      enableReasoning: opts.enableReasoning ?? false,
      tools: [],
      enableEncryption: opts.enableEncryption,
      target: opts.target,
      suppressBounce: true,
      plan: { kind: "aux" },
      pacerLane: opts.pacerLane,
      signal: opts.signal,
    });
    // Aux completions bill too when Proton reports a category; they are box
    // traffic, so the burn ledger counts them like any other completion.
    if (result.usage) {
      opts.onUsage?.(result.usage);
    }
    return result;
  }

  private async bounceOnce(
    turns: Turn[],
    assistantReply: string,
    instruction: string,
    onChunk: ((content: string) => void) | undefined,
    options: LumoClientOptions,
    titlePromise: Promise<CompletionResult | null> | null,
    kind: BounceKind,
    bounceDepth: number,
  ): Promise<ChatResult> {
    getMetrics()?.toolBouncesTotal.inc({ kind, result: "fired" });
    const bounced = await this.chatWithHistory(
      [
        ...turns,
        { role: Role.Assistant, content: assistantReply },
        { role: Role.User, content: instruction },
      ],
      onChunk,
      options,
      bounceDepth + 1,
    );
    // Funnel outcome for the retryable kinds. misrouted is the hard signal;
    // cap recovers when the retry no longer ends at the token cap.
    const recovered =
      kind === "cap" ? bounced.finishState !== "length" : !bounced.misrouted;
    getMetrics()?.toolBouncesTotal.inc({
      kind,
      result: recovered ? "recovered" : "exhausted",
    });
    return withTitle(bounced, titlePromise);
  }

  /**
   * Multi-turn conversation support.
   *
   * Titles use a separate `lumo.target:'title'` completion (Lumo 2.0 no longer
   * co-streams title with the message); it runs concurrently and is non-fatal.
   */
  async chatWithHistory(
    turns: Turn[],
    onChunk?: (content: string) => void,
    options: LumoClientOptions = {},
    /** Internal: corrective-bounce depth of THIS completion. Prevents
     * infinite bounce loops (capped at TOOL_BOUNCE.MAX_DEPTH) while allowing
     * one nested retry after a failed first bounce. Do not set externally. */
    bounceDepth = 0,
  ): Promise<ChatResult> {
    // Box-voice notices (exhausted-bounce footers, cap hints, legacy terse
    // notes) are caller-facing diagnostics, not conversation history: the
    // model must never read them back as instructions. Strip them from every
    // assistant turn before any upstream-facing transformation.
    turns = turns.flatMap((turn) => {
      if (turn.role !== Role.Assistant) return [turn];
      const cleaned = stripBoxVoice(turn.content ?? "");
      if (cleaned === turn.content) return [turn];
      return cleaned.trim() ? [{ ...turn, content: cleaned }] : [];
    });

    const isBounce = bounceDepth > 0;
    const canBounceBase = bounceDepth < TOOL_BOUNCE.MAX_DEPTH;
    const {
      enableEncryption = this.defaultOptions?.enableEncryption ?? true,
      endpoint = LUMO_CHAT_ENDPOINT,
      requestTitle = false,
      instructions,
      injectInstructionsInto = "first" as "first" | "last" | "system",
      modelTier = this.defaultOptions?.modelTier ?? "auto",
      enableReasoning = this.defaultOptions?.enableReasoning ?? false,
      onReasoning = this.defaultOptions?.onReasoning,
      onUsage = this.defaultOptions?.onUsage,
      onQuotaExhausted = this.defaultOptions?.onQuotaExhausted,
      coachAnnounceWithoutTool = this.defaultOptions
        ?.coachAnnounceWithoutTool ?? false,
      clientTools = this.defaultOptions?.clientTools,
      conversationId,
      signal,
      clientCompacted = false,
      overflowRetried = false,
      imageBaseUrl,
    } = options;

    const coldCache = conversationId
      ? noteRequestActivity(conversationId)
      : false;

    // Native mode turns off the legacy heuristics. These config sections are
    // server-only; the CLI gets undefined and falls back to the defaults.
    const serverConfig = tryGetServerConfig();
    // Native transport when the server config says so; the CLI opts in per
    // call by passing clientTools (nothing to honor otherwise).
    const nativeMode =
      clientTools !== undefined &&
      (serverConfig?.customTools.mode ?? "native") === "native";
    const activeClientTools = nativeMode ? clientTools : undefined;
    const coachAnnounce = coachAnnounceWithoutTool && !isBounce && !nativeMode;

    // Repeat guard: agent tool loops close OUTSIDE the proxy. Fires only on
    // ACTIONABLE repeated results (definitive empty-success, failure, uniform
    // success); inconclusive ones ("still running") repeat legitimately. The
    // warning carries the last result verbatim so the model can judge false
    // flags itself. Rides the non-persisted instruction channel.
    //
    // Escalation counter (process-local, per conversation): detection firing
    // EVERY request while the model keeps re-issuing anyway is the failure
    // mode. The
    // wording escalates — stays advisory, never a hard stop, because a
    // repeated call CAN be a legitimate wait the result text merely fails
    // to phrase ("not ready yet" — the inconclusive exemption exists for it).
    const repeatThreshold =
      serverConfig?.customTools.recovery.repeatWarnThreshold ?? 3;

    // Round fuse: staged escalation on a trailing tool tail without a text
    // turn (advisory ramp, then tool-free wrap-up rounds, then a refusal). A
    // progress line from the model resets the count. Bounces are safe by
    // construction: bounceOnce appends assistant+user text turns, so a
    // bounced roundtrip's history never ends in tool pairs.
    const toolRoundLimit =
      serverConfig?.customTools.recovery.toolRoundLimit ?? ROUND_FUSE_LIMIT;
    const fuseCount = isBounce ? 0 : countTrailingToolRounds(turns);
    const fuseStage = isBounce
      ? null
      : roundFuseStage(fuseCount, toolRoundLimit);
    // No conversationId: no stable streak identity, so the wrap-up cap
    // applies only to keyed conversations (the ramp still fires everywhere).
    const fuseKey = conversationId;
    const roundFuseWrapUp = fuseStage === "wrapup";
    // The wrap-up round has no tools: a "misrouted" tool-call bounce has
    // nothing to correct, the reply is expected to be text.
    const canBounceAgain = canBounceBase && !roundFuseWrapUp;
    let fuseInstruction: string | undefined;
    if (fuseStage === null) {
      if (fuseKey) roundFuseWrapups.delete(fuseKey);
    } else if (fuseStage === "warn" || fuseStage === "final") {
      if (fuseKey) roundFuseWrapups.delete(fuseKey);
      fuseInstruction = buildRoundFuseRampInstruction(
        fuseStage,
        fuseCount,
        toolRoundLimit,
      );
      logger.info(
        { rounds: fuseCount, limit: toolRoundLimit, stage: fuseStage },
        "Round fuse ramp: nudging the model toward a text turn",
      );
      getMetrics()?.roundFuseTotal.inc({ stage: fuseStage });
    } else {
      const priorWrapUps = fuseKey ? (roundFuseWrapups.get(fuseKey) ?? 0) : 0;
      if (fuseKey && priorWrapUps >= ROUND_FUSE_MAX_WRAPUPS) {
        logger.warn(
          {
            rounds: fuseCount,
            limit: toolRoundLimit,
            wrapUps: priorWrapUps,
          },
          "Round fuse backstop: refusing runaway tool history without forwarding",
        );
        getMetrics()?.roundFuseTotal.inc({ stage: "refusal" });
        const refusal = buildRoundFuseRefusal(fuseCount, toolRoundLimit);
        // Stream the refusal like any other reply: routes accumulate their
        // response text from onChunk, while the persisted assistant turn is
        // message.content. Without this the client gets an empty reply, adds a
        // placeholder turn of its own, and the store diverges from the client
        // at this index on every later request.
        onChunk?.(refusal);
        return {
          message: {
            content: refusal,
          },
          finishState: "stop",
        } satisfies ChatResult;
      }
      if (fuseKey) roundFuseWrapups.set(fuseKey, priorWrapUps + 1);
      fuseInstruction = buildRoundFuseWrapUpInstruction(
        fuseCount,
        toolRoundLimit,
      );
      logger.info(
        {
          rounds: fuseCount,
          limit: toolRoundLimit,
          wrapUps: priorWrapUps + 1,
        },
        "Round fuse wrap-up: forwarding one round with tools disabled",
      );
      getMetrics()?.roundFuseTotal.inc({ stage: "wrapup" });
    }

    const stuckCall =
      repeatThreshold > 0 && !isBounce && !roundFuseWrapUp
        ? detectRepeatedToolCall(turns, repeatThreshold)
        : null;
    let stuckInstruction: string | undefined;
    let breakerResult: string | undefined;
    let nearInstruction: string | undefined;
    if (stuckCall) {
      // Key: conversation + tool only. A loop mutates trivial details in
      // its arguments (pipe tweaks, numeric suffixes); keying the
      // escalation by the full args made every mutation start a fresh
      // level-1 streak, so the breaker never armed for exactly the
      // loops that vary. Distinct calls do not escalate the same key —
      // they never repeat enough to fire detection in the first place.
      const stuckKey = `${conversationId ?? "stateless"}:${stuckCall.name}`;
      const priorLevel = stuckEscalation.get(stuckKey) ?? 0;
      const level = priorLevel + 1;
      stuckEscalation.set(stuckKey, level);
      logger.warn(
        {
          tool: stuckCall.name,
          count: stuckCall.count,
          kind: stuckCall.kind,
          escalation: level,
        },
        "Detected stuck tool-call loop; warning the model",
      );
      stuckInstruction = buildStuckWarning(stuckCall, level);
      // Breaker stage: the advisory warning has fired BREAKER_ESCALATION_LEVEL
      // times for this exact call and was ignored. Alongside the (still
      // advisory-worded) instruction, a breaker tool-result turn is appended
      // to the NON-PERSISTED copy — the persisted history keeps the verbatim
      // result untouched (evidence for the model, never falsified).
      let exactOutcome: "warned" | "broken" = "warned";
      if (shouldBreakRepetition(stuckCall, level, repeatThreshold)) {
        logger.warn(
          { tool: stuckCall.name, count: stuckCall.count, escalation: level },
          "Repetition breaker armed: appending blocking tool-result",
        );
        breakerResult = buildBreakerResult(stuckCall);
        exactOutcome = "broken";
      }
      // Telemetry only (observation): the detection outcome never feeds back
      // into the advisory/breaker decision above.
      getMetrics()?.repeatStreaksTotal.inc({
        kind: "exact",
        count: String(stuckCall.count),
        outcome: exactOutcome,
      });
      getMetrics()?.repeatStreakTurns.inc({
        turns_bucket: repeatTurnsBucket(turns.length),
      });
    }

    // Variation-tolerant near-repeat detection: fires ONLY when the exact
    // detector did not. Advisory pre-warning for iterating shapes, and a
    // separate breaker-eligible FAMILY escalation for the stuck shape:
    // trivially-varied arguments AND informationally identical results
    // (durations, timestamps, counters masked). The family threshold is
    // deliberately higher (NEAR_FAMILY_BREAKER_THRESHOLD) and the family
    // escalation shares the conversation+tool key, so a jittering loop
    // cannot dodge enforcement by mutating one argument character at a
    // time. Distinct results (paging through real data, reading
    // different files) never arm it.
    if (!stuckCall && repeatThreshold > 0 && !isBounce && !roundFuseWrapUp) {
      const nearCall = detectNearRepeatedToolCall(turns, repeatThreshold);
      if (nearCall) {
        logger.info(
          { tool: nearCall.name, count: nearCall.count },
          "Near-repeat streak detected; pre-warning the model",
        );
        nearInstruction = buildNearRepeatWarning(nearCall);
        // Telemetry only: near-repeat is advisory by design (never breaks).
        getMetrics()?.repeatStreaksTotal.inc({
          kind: "near",
          count: String(nearCall.count),
          outcome: "warned",
        });
        getMetrics()?.repeatStreakTurns.inc({
          turns_bucket: repeatTurnsBucket(turns.length),
        });
      }
      const familyCall = detectRepeatedFamily(
        turns,
        Math.max(repeatThreshold, NEAR_FAMILY_BREAKER_THRESHOLD),
      );
      if (familyCall) {
        const familyKey = `${conversationId ?? "stateless"}:${familyCall.name}`;
        const priorLevel = stuckEscalation.get(familyKey) ?? 0;
        const level = priorLevel + 1;
        stuckEscalation.set(familyKey, level);
        logger.warn(
          { tool: familyCall.name, count: familyCall.count, escalation: level },
          "Repeated call family with identical results; escalating",
        );
        nearInstruction = buildFamilyStuckWarning(familyCall, level);
        let familyOutcome: "warned" | "broken" = "warned";
        if (level >= BREAKER_ESCALATION_LEVEL) {
          logger.warn(
            {
              tool: familyCall.name,
              count: familyCall.count,
              escalation: level,
            },
            "Family repetition breaker armed: appending blocking tool-result",
          );
          breakerResult = buildFamilyBreakerResult(familyCall);
          familyOutcome = "broken";
        }
        // Telemetry only (observation): detection outcome is recorded, never
        // used to alter the advisory/breaker path.
        getMetrics()?.repeatStreaksTotal.inc({
          kind: "family",
          count: String(familyCall.count),
          outcome: familyOutcome,
        });
        getMetrics()?.repeatStreakTurns.inc({
          turns_bucket: repeatTurnsBucket(turns.length),
        });
      }
    }

    // Routing config (upstream lumo-api-client chat-completions.ts):
    // server-side native tools and client function tools ride ONE request —
    // `[...serverTools, ...clientTools]`, server tools first. The old "auto"
    // (hide natives when the client brings tools) starved the model: agents
    // with their own image/web tools fell back to them instead of Lumo's
    // natives. "auto" now always advertises natives; "never" opts out.
    const routingMode = serverConfig?.customTools.routing.nativeTools ?? "auto";
    const useNativeTools = routingMode === "never" ? false : true;
    // Coach-announce holds back bounce-worthy openings (blank reply, dangling
    // colon, narrated tool call) so the client never sees them. Those calls
    // settle within the hold window; past it the reply can no longer bounce,
    // so the rest streams live instead of arriving as a lump. 0 disables the
    // hold entirely.
    const holdWindowChars =
      serverConfig?.customTools.recovery.holdWindowChars ?? 0;
    const bufferedChunks: string[] = [];
    let holding = coachAnnounce && holdWindowChars > 0;
    let streamedAny = false;
    const emitChunk = (chunk: string) => {
      if (onChunk) streamedAny = true;
      onChunk?.(chunk);
    };
    const flushHeld = () => {
      if (!holding) return;
      holding = false;
      if (bufferedChunks.length > 0) emitChunk(bufferedChunks.join(""));
      bufferedChunks.length = 0;
    };
    const mainOnChunk = coachAnnounce
      ? (chunk: string) => {
          if (!holding) {
            emitChunk(chunk);
            return;
          }
          bufferedChunks.push(chunk);
          const held = bufferedChunks.join("");
          if (held.length > holdWindowChars && !isToolCallNarration(held)) {
            flushHeld();
          }
        }
      : (chunk: string) => emitChunk(chunk);

    // Only the most recent images are sent (upstream MAX_IMAGES_PER_REQUEST).
    const imageCount = countImages(turns);
    if (imageCount > 0) {
      const limited = limitImages(turns);
      const dropped = imageCount - countImages(limited);
      logger.info(
        { images: imageCount - dropped, dropped },
        "Sending image input",
      );
      turns = limited;
    }

    const turn = turns[turns.length - 1];
    const logConfig = getLogConfig();

    // Structured per-request anchor: correlates the stream logs that follow
    // (tool detections, bounces, rejections) with this completion.
    logger.debug(
      {
        tier: modelTier,
        turns: turns.length,
        images: countImages(turns),
        encrypted: enableEncryption,
        isBounce,
      },
      "Completion request",
    );

    if (logConfig.messageContent) {
      logger.info(
        `[${turn.role}] ${
          turn.content && turn.content.length > 200
            ? turn.content.substring(0, 200) + "..."
            : turn.content
        } `,
      );
    }

    // Never on bounces (unless the bounce is about an image tool) or on the
    // round-fuse wrap-up round (tools withdrawn); otherwise only when this
    // turn is about images.
    const offerImageTools =
      roundFuseWrapUp || !getEnableImageTools()
        ? []
        : options.imageToolsOverride
          ? options.imageToolsOverride
          : !isBounce
            ? selectImageTools(turns, instructions, getImageToolsLoopCap())
            : [];
    if (offerImageTools.length > 0)
      logger.info(
        { tools: offerImageTools },
        "Offering image tools on this request",
      );

    // Web tools follow the upstream client contract (lumo-api-client
    // getTools): externalTools ride EVERY request while the config toggle is
    // on — no intent gating. The old asksForWeb heuristic starved skill-driven
    // research: a loaded skill instructs the model to search, but the tool
    // was only advertised when the user's message contained trigger words,
    // so Lumo reported "web search toggle OFF" mid-research. The config
    // toggle (enableWebSearch) remains the single budget control.
    //
    // EXCEPTION: when the client brings its OWN web fetch/search tools
    // (OpenCode webfetch/websearch), the native web pair is withheld —
    // functional duplicates invite misrouted calls.
    // weather/stock/cryptocurrency still ride along (no host equivalents).
    const offerWebTools =
      !roundFuseWrapUp &&
      getEnableWebSearch() &&
      !(nativeMode && hasHostWebTools(activeClientTools));
    if (offerWebTools && !useNativeTools)
      logger.info("Offering web search tools on this agent request");

    // Read from config - applies to both server and CLI modes. The wrap-up
    // round withdraws every tool: the reply must be text.
    const tools = roundFuseWrapUp
      ? []
      : selectNativeTools({
          includeInternal: useNativeTools,
          webSearch: offerWebTools,
          imageTools: offerImageTools,
        });

    // Client-side compaction is detected once per request in request-prep
    // (store reset + info log); the client view is forwarded as-is.
    const requestBudget = conversationId
      ? resolveRequestBudget({
          modelTier,
          reasoning: enableReasoning,
          conversationId,
        })
      : undefined;

    // Inject instructions at the last moment (kept out of persisted turns).
    // Project instructions keep their configured placement; the stuck-loop
    // warning does NOT join them — injected "first" it sat miles away from
    // the loop it must interrupt (ignored when placed first). It rides
    // the same non-persisted channel but lands on the LAST user turn, right
    // where the repeated rounds end, regardless of injectInstructionsInto.
    const compressedTurns = compactTurns(turns, requestBudget, {
      // Keep the hard boundary cut as the last resort only; summary-based
      // compaction (upstream engine) gets first chance when it is available.
      allowBoundaryCut: !requestBudget,
      // After an idle gap the cached prefix is cold anyway: shrink it now
      // while re-prefilling costs the same.
      force: coldCache,
    });
    let turnsWithInstructions = compressedTurns;
    /** Maps an index in turnsWithInstructions back to the client turns. */
    let toClientIndex = (index: number) => index;

    // A previous request of this conversation already compacted the box
    // view. Reuse that summary while the client only appended to the history
    // it sent back then, instead of summarizing the same head every round.
    // A client compaction/rewind starts a new history era: its checkpoint
    // was dropped, and it is never reused for the compaction request itself.
    if (
      requestBudget &&
      !clientCompacted &&
      !isCompactionSummaryRequest(turns)
    ) {
      const reusable = getReusableCompaction(conversationId, turns);
      if (reusable) {
        const candidate = buildCheckpointCandidate(
          reusable.summaryTurn,
          reusable.keptStart,
          compressedTurns,
          turns,
        );
        if (estimateTurnTokens(candidate) <= requestBudget.inputBudget) {
          turnsWithInstructions = candidate;
          toClientIndex = (index: number) =>
            index === 0 ? -1 : reusable.keptStart + index - 1;
        }
      }
    }

    const advancedPending = hasPendingAdvancedCompaction(conversationId);
    if (
      requestBudget &&
      turnsWithInstructions.length >= 2 &&
      !isCompactionSummaryRequest(turns) &&
      shouldRunSummaryCompaction(
        estimateTurnTokens(turnsWithInstructions),
        requestBudget,
        {
          clientCompacted:
            clientCompacted || overflowRetried || advancedPending,
          hasLargeCheckpoint: hasLargeClientCheckpoint(turnsWithInstructions),
        },
      )
    ) {
      // Upstream progressive compaction (clear tool results -> drop tool
      // pairs -> strip context -> isolated LLM summary). Fallback chain: if
      // the summary call fails or reclaims too little, the boundary cut below
      // still protects the backend window.
      const advancedConfig = getCompactionConfig().advanced;
      const summarize = async (transcript: string): Promise<string> => {
        const result = await this.runAuxCompletion(
          buildCompactionPrompt(transcript),
          {
            endpoint,
            enableEncryption,
            target: "message",
            tier: advancedConfig.summarizerModel,
            enableReasoning: resolveReasoning(
              advancedConfig.summarizerReasoning,
              true,
            ),
            pacerLane: options.pacerLane,
            signal,
            onUsage,
          },
        );
        const text = (result.content ?? "").trim();
        if (!text) throw new Error("Compaction summary was empty");
        return text;
      };
      try {
        const sourceTurns = turnsWithInstructions;
        // A client checkpoint summary is a text turn: clear_tool_results and
        // drop_tool_pairs never touch it, so the cheaper strategies "fit"
        // the head by just copying it. Force the LLM step to fold it into a
        // real summary whenever the chain carries a large checkpoint.
        const foldCheckpoint = hasLargeClientCheckpoint(sourceTurns);
        // A client compaction replaced the history our previous summary
        // covered: carry that summary into this fold so its knowledge rides
        // forward in the new summary (the client never saw it). Skipped when
        // the chain already carries it (reused checkpoint as summary turn).
        const priorSummary = getPriorCompactionSummary(conversationId);
        const carryPriorSummary =
          priorSummary !== undefined &&
          !sourceTurns.some(
            (t) => (t.content ?? "").trim() === priorSummary.trim(),
          )
            ? priorSummary
            : undefined;
        const outcome = await compactTurnChain(sourceTurns, {
          targetTokens: requestBudget.compactionTargetTokens,
          keepRecentTokenBudget: requestBudget.keepRecentTokens,
          summarize,
          signal,
          forceLlmSummary: foldCheckpoint,
          priorSummary: carryPriorSummary,
        });
        logger.info(
          {
            conversationId,
            tokensBefore: outcome.result.stats.tokensBefore,
            tokensAfter: outcome.result.stats.tokensAfter,
            strategies: outcome.result.stats.appliedStrategies,
            usedLlmSummary: outcome.result.stats.usedLlmSummary,
            foldedCheckpoint: foldCheckpoint,
            turns: outcome.turns.length,
          },
          "Upstream compaction applied",
        );
        turnsWithInstructions = outcome.turns;
        const keptStart = Math.min(
          ...outcome.result.keptMessageIds.map((id) =>
            toClientIndex(Number(String(id).replace("turn-", ""))),
          ),
        );
        storeCompactionCheckpoint(
          conversationId,
          turns,
          outcome.turns[0],
          Number.isFinite(keptStart) ? keptStart : -1,
        );
        clearPendingAdvancedCompaction(conversationId);
      } catch (error) {
        logger.warn(
          { error: errorMessage(error) },
          "Upstream compaction unavailable — falling back to boundary cut",
        );
        turnsWithInstructions = compactTurns(
          turnsWithInstructions,
          requestBudget,
        );
        // The attempt is spent either way; retrying every round would hammer
        // a failing summary call. The hard wall still triggers a new pass.
        clearPendingAdvancedCompaction(conversationId);
      }
    }
    if (instructions) {
      turnsWithInstructions = injectInstructionsIntoTurns(
        turnsWithInstructions,
        instructions,
        injectInstructionsInto,
      );
    }
    // Guard notices (repeat warnings, round-fuse ramp/wrap-up) ride a
    // trailing user turn on the OUTBOUND copy only, the corrective channel
    // bounceOnce uses. injectInstructionsIntoTurns("last") would hit the
    // original opener in a native tool loop — far away from the tool tail
    // the notice is about.
    for (const notice of [stuckInstruction, nearInstruction, fuseInstruction]) {
      if (!notice) continue;
      turnsWithInstructions = [
        ...turnsWithInstructions,
        { role: Role.User, content: notice } as Turn,
      ];
    }
    if (breakerResult) {
      // Append the breaker as an EXTRA tool_result turn at the very tail of
      // the non-persisted copy (skill-loop decline style: a structured
      // refusal the model reads right next to its last verbatim result,
      // which stays untouched). Compaction may have stubbed earlier results,
      // so the tail is located on the ALREADY-COMPACTED copy.
      const lastResultIdx = findLastToolResultIndex(turnsWithInstructions);
      if (lastResultIdx !== -1) {
        const withBreaker = [...turnsWithInstructions];
        withBreaker.splice(lastResultIdx + 1, 0, {
          role: Role.ToolResult,
          content: breakerResult,
        } as Turn);
        turnsWithInstructions = withBreaker;
      } else {
        // No tool-result turn found (legacy wrapped shape): fall back to a
        // bare system message so the refusal still reaches the model.
        turnsWithInstructions = [
          ...turnsWithInstructions,
          {
            role: Role.System as Turn["role"],
            content: `${SYSTEM_NOTE_PREFIX} ${breakerResult}`,
          },
        ];
      }
    }

    // Classify before injection: the injected block would defeat the
    // [Tool Result: prefix check and inflate the typing measurement.
    const pacingPlan = classifyTurnPacing(turns, isBounce);

    // Title generation is a separate, concurrent, non-fatal completion.
    // The title request carries the extracted source text
    // (user turns, capped lines), never the full history, and runs on the
    // lite tier regardless of the conversation's model.
    const titlePromise =
      requestTitle && !isBounce
        ? this.runAuxCompletion(extractTitleSourceText(turns) ?? "", {
            endpoint,
            enableEncryption,
            target: "title",
            pacerLane: options.pacerLane,
            signal,
            onUsage,
          }).catch((error) => {
            logger.warn({ error }, "Title generation failed");
            return null;
          })
        : null;

    const main: CompletionResult = await this.runCompletion(
      turnsWithInstructions,
      {
        endpoint,
        tier: modelTier,
        enableReasoning,
        tools,
        clientTools: roundFuseWrapUp ? undefined : activeClientTools,
        enableEncryption,
        target: "message",
        onChunk: mainOnChunk,
        onReasoning,
        suppressBounce: isBounce || roundFuseWrapUp,
        plan: pacingPlan,
        pacerLane: options.pacerLane,
        conversationId,
        signal,
        imageBaseUrl,
        resumable: true,
      },
    ).catch((error) => {
      // HTTP-level quota rejection (Code 2028 on the POST itself, never a
      // stream): normalize into the same finish-state the in-stream quota
      // event produces, so routes treat both quota signals identically —
      // non-streaming requests reach the account-failover branch, streaming
      // ones surface the 429 instead of a generic upstream error.
      const err = error as ProtonApiError;
      // Pre-stream context overflow: the backend answers HTTP 400 with a
      // context-length body instead of opening the stream (upstream
      // context-length.ts). Normalize into the same finish state as the
      // in-stream `context_length_exceeded` chunk so the reactive retry
      // below handles both shapes.
      if (isContextLengthExceededApiError(err)) {
        return emptyCompletionResult("length", {
          overflowMessage: getContextLengthExceededUpstreamMessage(err),
        });
      }
      if (err?.status === 429 && isLimitReached(err.Code, err.message)) {
        getMetrics()?.wireAnomaliesTotal.inc({
          kind: FINISH_STATE_LIMIT_REACHED,
        });
        return emptyCompletionResult(FINISH_STATE_LIMIT_REACHED);
      }
      throw error;
    });

    // Quota exhausted: skip every bounce/recovery heuristic below — a
    // blank-reply or narration bounce would fire another completion at the
    // already-exhausted bucket. Return the stop-signal immediately.
    if (main.finishState === FINISH_STATE_LIMIT_REACHED) {
      flushHeld();
      onQuotaExhausted?.(
        quotaBucketFor(modelTier, main.usage?.applied_limit_category),
      );
      return {
        message: { content: "" },
        finishState: FINISH_STATE_LIMIT_REACHED,
      } satisfies ChatResult;
    }

    // Quota sensor: report the usage chunk upward (remaining_limits covers
    // ALL buckets regardless of the serving tier — any completion is a
    // full sensor for the tracker/UI).
    if (main.usage) {
      onUsage?.(main.usage);
    }

    // Proton server-side throttle: the canned abort arrived as ordinary
    // assistant content ("...repeated errors while using my tools...").
    // Convert it from an invisible intervention into a real signal:
    // finish_state server_throttled (routes map it to a rate-limit-shaped
    // error so agents stop instead of re-firing into the closing window)
    // + a lane cooldown in the pacer (the trigger correlates with request
    // tempo, so this identity goes quiet for 2 minutes). Checked BEFORE
    // every bounce heuristic: bouncing would re-dispatch into the throttle.
    if (
      main.finishState === "stop" &&
      main.content.trim() === SERVER_ABORT_PHRASE
    ) {
      logger.warn(
        {
          conversationId,
          tier: modelTier,
          promptTokens: main.usage?.prompt_tokens,
          completionTokens: main.usage?.completion_tokens,
          remaining: main.usage?.remaining_limits,
        },
        "Upstream server-side intervention: canned abort phrase served as ordinary stop reply",
      );
      getMetrics()?.wireAnomaliesTotal.inc({
        kind: FINISH_STATE_SERVER_THROTTLED,
      });
      markThrottled(options.pacerLane);
      return {
        message: { content: main.content },
        finishState: FINISH_STATE_SERVER_THROTTLED,
      } satisfies ChatResult;
    }

    logger.debug(
      {
        usage: main.usage,
        tier: modelTier,
        enableReasoning,
      },
      "Lumo completion usage",
    );

    // Upstream requestCalibration.ts recordOverflow: an overflow
    // recalibrates the conversation so the NEXT request plans smaller
    // budgets. We surface finish_reason: length either way (OpenCode
    // compacts on its side); this only closes the loop on our estimates.
    if (main.finishState === "length" && conversationId) {
      // Calibrate against the turn-scale estimate compaction compares to the
      // budget, not the provider's prompt_tokens: a pre-stream overflow has
      // neither usage nor a byte estimate (emptyCompletionResult), and the
      // turn estimate is the figure that must shrink for the retry.
      const estimated = estimateTurnTokens(turnsWithInstructions);
      recordOverflow(conversationId, estimated, main.overflowMessage);
      logger.warn(
        {
          conversationId,
          estimated,
          overflowMessage: main.overflowMessage,
        },
        "Context length exceeded; calibration raised for this conversation",
      );
    }

    // Reactive overflow retry: the backend refused the prompt as too long
    // before any visible output. The recalibration above shrank the budget,
    // so one retry runs the normal compaction path against it instead of
    // ending the turn with finish_reason: length and a dead session.
    if (
      main.finishState === "length" &&
      !main.outputCapHit &&
      !streamedAny &&
      main.content.length === 0 &&
      !overflowRetried &&
      !isBounce &&
      conversationId &&
      requestBudget
    ) {
      logger.warn(
        { conversationId, overflowMessage: main.overflowMessage },
        "Context length overflow before any output; compacting and retrying once",
      );
      const retried = await this.chatWithHistory(
        turns,
        onChunk,
        { ...options, requestTitle: false, overflowRetried: true },
        bounceDepth,
      );
      return withTitle(retried, titlePromise);
    }

    // Output-cap guard: the server ended this completion at its hard
    // per-turn output cap (16384 completion tokens — reasoning, visible
    // text and tool-call args all count). The reply is empty or severed
    // mid-sentence; "stop" would tell the agent everything is fine.
    // Bounce it like a misrouted tool call: the severed reply goes back
    // in history plus one corrective user turn demanding a shorter
    // retry, so the model answers in-session instead of ending the
    // agent's turn with an in-band footer it can only read as text.
    if (!isBounce && canBounceAgain && hitCleanOutputCap(main)) {
      logger.warn(
        capHitDebugLog(conversationId, main),
        "Completion hit the server output-token cap; bouncing once with a shorter-path instruction",
      );
      return this.bounceOnce(
        turns,
        main.content,
        CAP_BOUNCE_INSTRUCTION,
        onChunk,
        options,
        titlePromise,
        "cap",
        bounceDepth,
      );
    }
    // Cap hit on an already-bounced completion (or at depth cap): give up
    // honestly instead of looping.
    if (hitCleanOutputCap(main)) {
      const reasoningTokens =
        main.usage?.completion_tokens_details?.reasoning_tokens;
      logger.warn(
        capHitDebugLog(conversationId, main),
        "Completion hit the server output-token cap again; surfacing as length",
      );
      main.finishState = "length";
      main.overflowMessage =
        "Generation ended at the server's completion-token cap; this turn's " +
        "total output (reasoning included) exhausted the budget.";
      const footer = buildOutputCapFooter(reasoningTokens);
      main.content += footer;
      onChunk?.(footer);
    }

    // Quota transparency (upstream usageLimitsStore): one line per
    // request with what Proton actually booked, so a burn-down is visible
    // in logs instead of only in Prometheus gauges.
    if (main.usage) {
      const u = main.usage;
      const cached = u.prompt_tokens_details?.cached_tokens ?? 0;
      logger.info(
        {
          conversationId,
          tier: modelTier,
          category: u.applied_limit_category,
          promptTokens: u.prompt_tokens,
          cachedTokens: cached,
          freshTokens:
            typeof u.prompt_tokens === "number"
              ? u.prompt_tokens - cached
              : undefined,
          completionTokens: u.completion_tokens,
          remaining: u.remaining_limits,
        },
        "Lumo quota usage",
      );
    }

    if (logConfig.messageContent) {
      const responsePreview =
        main.content.length > 200
          ? main.content.substring(0, 200) + "..."
          : main.content;
      logger.info(`[Lumo] ${responsePreview}`);
    }

    // Bounce misrouted tool calls: ask Lumo to re-output as JSON text.
    // Depth-capped (TOOL_BOUNCE.MAX_DEPTH): a SECOND misroute after the
    // first bounce used to fall through silently — the turn ended with the
    // correct call visible to nobody. Now it gets one more chance; at the
    // cap the turn ends honestly with a visible footer + exhausted metric.
    if (main.native.misrouted && main.native.toolCall) {
      if (canBounceAgain) {
        const bounceInstruction = buildBounceInstruction(main.native.toolCall);
        logger.info(
          { tool: main.native.toolCall.name, bounceDepth },
          "Bouncing misrouted tool call",
        );

        return this.bounceOnce(
          turns,
          main.content,
          bounceInstruction,
          onChunk,
          options,
          titlePromise,
          "misroute",
          bounceDepth,
        );
      }
      // Exhausted: surface instead of dropping the turn silently.
      getMetrics()?.toolBouncesTotal.inc({
        kind: "misroute",
        result: "exhausted",
      });
      logger.warn(
        { tool: main.native.toolCall.name, bounceDepth },
        "Misrouted tool call persisted after corrective bounces; giving up",
      );
    }

    // Unexecuted tool-call fence: the detector suppressed a call-shaped fence
    // (a terse "[System] … invalid JSON" note must not be shown to the client).
    // Bounce it back to LUMO so it re-issues a valid call in the same turn.
    if (
      !main.native.toolCall &&
      main.native.clientToolCalls.length === 0 &&
      hasUnexecutedToolCallFence(main.content)
    ) {
      if (canBounceAgain) {
        logger.info(
          { bounceDepth },
          "Bouncing malformed tool-call fence back to Lumo",
        );
        return this.bounceOnce(
          turns,
          main.content,
          MALFORMED_BOUNCE_INSTRUCTION,
          onChunk,
          options,
          titlePromise,
          "malformed",
          bounceDepth,
        );
      }
      // Exhausted: end the turn without leaking a [System] diagnostic into the
      // caller's chat or history (box-voice notices are internal only).
      getMetrics()?.toolBouncesTotal.inc({
        kind: "malformed",
        result: "exhausted",
      });
      logger.warn(
        { bounceDepth },
        "Malformed tool-call fence persisted after corrective bounces; giving up",
      );
    }

    // Image tool arguments written as text ({"image_id": …} in a code block)
    // instead of calling the native function: nothing runs and the agent
    // stops. Ask once more, with the same image tools offered.
    if (
      canBounceAgain &&
      offerImageTools.length > 0 &&
      !main.native.toolCall &&
      IMAGE_ARGS_AS_TEXT_RE.test(main.content)
    ) {
      logger.info(
        { tools: offerImageTools },
        "Bouncing image tool call written as text",
      );
      const instruction =
        `Note: you wrote the image tool's arguments as text, so nothing ran. ` +
        `Call your built-in ${offerImageTools.join(" / ")} function directly now ` +
        `(native function calling, not a JSON code block), then continue.`;
      return this.bounceOnce(
        turns,
        main.content,
        instruction,
        onChunk,
        {
          ...options,
          imageToolsOverride: offerImageTools,
        },
        titlePromise,
        "image",
        bounceDepth,
      );
    }

    if (
      coachAnnounce &&
      (isBounceableBlankReply(main.content) ||
        isAnnounceWithoutToolCall(main.content) ||
        isToolCallNarration(main.content))
    ) {
      const bounceInstruction = buildAnnounceBounceInstruction();
      logger.info("Bouncing announce-without-tool narration");
      return this.bounceOnce(
        turns,
        main.content,
        bounceInstruction,
        onChunk,
        options,
        titlePromise,
        "announce",
        bounceDepth,
      );
    }

    flushHeld();

    // Build message data for persistence.
    const message: AssistantMessageData = { content: main.content };
    if (main.native.toolCall && !main.native.misrouted) {
      message.toolCall = JSON.stringify({
        name: main.native.toolCall.name,
        arguments: main.native.toolCall.arguments,
      });
      if (main.native.toolResult) {
        message.toolResult = main.native.toolResult;
      }
    }

    const titleResult = titlePromise ? await titlePromise : null;
    const title = titleResult?.content
      ? postProcessTitle(titleResult.content)
      : undefined;

    return {
      message,
      reasoning: main.reasoning || undefined,
      usage: main.usage,
      clientPromptTokens: main.clientPromptTokens,
      title,
      nativeToolCallFailed: main.native.toolCall
        ? main.native.failed
        : undefined,
      misrouted: main.native.misrouted,
      clientToolCalls: main.native.clientToolCalls.length
        ? main.native.clientToolCalls
        : undefined,
      finishState: main.finishState,
    };
  }
}
