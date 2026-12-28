/**
 * Local types for the Lumo client
 * Re-exports upstream types and adds local-only types
 */

// Re-export upstream types
export type {
  AesGcmCryptoKey,
  GenerationResponseMessage,
  LumoApiGenerationRequest,
  RequestId,
  ToolName,
  Turn,
} from "@lumo/lib/lumo-api-client/index.js";

import type { Turn } from "@lumo/lib/lumo-api-client/index.js";
import { Role } from "@lumo/types-api.js";

export { Role };

export const TOOL_RESULT_PREFIX = "[Tool Result:";

/** Legacy-mode tool-result content: a user turn wrapping the prefixed
 * tool output (native wire turns use Role.ToolResult instead). */
export function isToolResultContent(turn: Turn): boolean {
  return (
    turn.role === Role.User &&
    (turn.content ?? "").trimStart().startsWith(TOOL_RESULT_PREFIX)
  );
}
import type { ToolName } from "@lumo/lib/lumo-api-client/index.js";
import type { FunctionTool } from "../proton/chat-completions-body.js";
// Local-only types

// API adapter interface
export interface ProtonApiOptions {
  url: string;
  method: "get" | "post" | "put" | "delete";
  data?: unknown;
  signal?: AbortSignal;
  output?: "stream" | "json";
  silence?: boolean;
  /** Extra request headers (e.g. x-lumo-resume-token). Auth headers set by
   * the adapter always win over these. */
  headers?: Record<string, string>;
}

export type ProtonApi = (
  options: ProtonApiOptions,
) => Promise<ReadableStream<Uint8Array> | unknown>;

/**
 * Error thrown by the ProtonApi transport for non-2xx responses.
 * Carries the full Proton error context so callers can decode terminal errors
 * (e.g. app-version rejection, tier/quota limits) from the response body.
 */
export interface ProtonApiError extends Error {
  /** HTTP status code */
  status?: number;
  /** Proton API error code (from the response body's `Code` field) */
  Code?: number;
  /** Parsed JSON error body, if the response was JSON */
  data?: unknown;
  /** Raw response body text */
  body?: string;
}

// Cached user keys structure (for persistence without core/v4/users scope)
export interface CachedUserKey {
  ID: string;
  PrivateKey: string; // Armored PGP private key
  Primary: number; // 1 = primary
  Active: number; // 1 = active
  // Local-only fields (not from Proton)
  isLocalOnly?: boolean; // true if generated locally (cannot sync)
  createdAt?: string; // ISO timestamp of key generation
}

// Cached master key structure (for persistence without lumo/v1/masterkeys scope)
export interface CachedMasterKey {
  ID: string;
  MasterKey: string; // PGP-encrypted master key (base64)
  IsLatest: boolean;
  Version: number;
  // Local-only fields (not from Proton)
  isLocalOnly?: boolean; // true if generated locally (cannot sync)
  createdAt?: string; // ISO timestamp of key generation
}

// Persisted session metadata (from Proton localStorage ps-{localID})
// Note: keyPassword is now stored directly in StoredTokens, not encrypted here
export interface PersistedSessionData {
  localID: number;
  UserID: string;
  UID: string;
  persistedAt: number;
  // Legacy fields - only present in old vaults that need re-auth
  blob?: string;
  payloadVersion?: 1 | 2 | 3;
  clientKey?: string;
}

// Decrypted session blob structure (used during extraction only)
export interface DecryptedSessionBlob {
  keyPassword: string; // The mailbox password
  type: "default" | "offline";
  offlineKeyPassword?: string;
}

// Native tool call types (parsed from Lumo SSE stream)

/** Parsed native tool call from SSE tool_call target. */
export interface ParsedToolCall {
  name: string;
  arguments: Record<string, unknown>;
  /**
   * Upstream parity (PendingClientToolCall.id): the OpenAI call id the frame
   * carried, when present. Announce + dispatch share it; the dedup in
   * NativeToolCallProcessor collapses them.
   */
  id?: string;
}

/**
 * Assistant message data ready for persistence.
 *
 * Subset of upstream MessagePriv with required content (LumoClient always provides it).
 * Could be typed as `Required<Pick<MessagePriv, 'content'>> & Pick<MessagePriv, 'blocks'>`
 * but a named interface is clearer for the LumoClient contract.
 */
export interface AssistantMessageData {
  content: string;
  /** JSON string of tool call (native tools only) */
  toolCall?: string;
  /** JSON string of tool result (native tools only) */
  toolResult?: string;
}

// LumoClient types

import type { LumoModelTier } from "./model-tier.js";

/** OpenAI-style model id selecting the Lumo tier (defined in model-tier.ts). */
export type { LumoModelTier };

/** Terminal states of a completion; maps to OpenAI finish_reason. */
export type FinishState =
  "stop" | "length" | "content_filter" | "limit_reached" | "server_throttled";

/**
 * Usage/limit info from the chat/completions `usage` SSE chunk.
 * Proton reports completion tokens + limit metadata + the real prompt
 * token count (with prompt_tokens_details carrying cached_tokens). It is
 * cached_tokens). It is used as-is; only when a chunk carries no
 * prompt_tokens does the byte-based estimate from the request body fill
 * the gap (clients like OpenCode make compaction decisions off it).
 */
export interface LumoUsage {
  completion_tokens?: number;
  /** Reasoning tokens reported alongside completion_tokens when present:
   * the share of this completion's budget the thinking block spent. */
  completion_tokens_details?: { reasoning_tokens?: number } | null;
  /** Real prompt size when the usage chunk carries one; else the estimate. */
  prompt_tokens?: number;
  /** Sum as reported by the backend when present. */
  total_tokens?: number;
  /** Cached input tokens reported alongside prompt_tokens when present. */
  prompt_tokens_details?: { cached_tokens?: number } | null;
  /** Which tier bucket the request was billed against ('lite' | 'max'). */
  applied_limit_category?: string;
  /** Image allowance was charged for this completion. */
  image_limit_applied?: boolean;
  /** Remaining per-bucket limits (lite/max/images), or null on unlimited plans. */
  remaining_limits?: Record<string, number | null> | null;
  /** Serving model id (hashed for encrypted requests). */
  model?: string;
}

export interface LumoClientOptions {
  enableEncryption?: boolean;
  endpoint?: string;
  requestTitle?: boolean;
  /** Instructions to inject into user turn before sending to Lumo. */
  instructions?: string;
  /** Where to inject instructions: 'first' or 'last' user turn. Default: 'first'. */
  injectInstructionsInto?: "first" | "last" | "system";
  /** Model tier (Lite/Max). Defaults to 'auto'. */
  modelTier?: LumoModelTier;
  /** Thinking mode: request reasoning (reasoning_effort:'high'). */
  enableReasoning?: boolean;
  /** Sink for reasoning/thinking chunks (always drained, even if unused). */
  onReasoning?: (content: string) => void;
  /** Quota sensor: fires with the upstream usage chunk of every
   * completion. `remaining_limits` covers ALL buckets (lite/max/images)
   * regardless of the serving tier — any completion is a full sensor. */
  onUsage?: (usage: LumoUsage) => void;
  /** Quota exhaustion signal: fires when a request ends quota-dead
   * (in-stream limit_reached event or HTTP 429 Code 2028). Carries the
   * bucket the request was billed against. */
  onQuotaExhausted?: (bucket: "lite" | "max") => void;
  /** Free pre-retry probe (GET ai/v1/limits). On a retryable 429 the
   * client consults this before burning a backoff window: when the
   * probe says both message buckets are empty (or the probe is not
   * wired), the 429 is treated as quota exhaustion — fail fast into
   * the failover machinery instead of retrying into a wall. Wired by
   * the app layer, which knows the active account's tokens. */
  quotaProbe?: () => Promise<Record<string, number | null> | null>;
  /** Bounce once when a completion looks like a truncated tool announcement. */
  coachAnnounceWithoutTool?: boolean;
  /** Internal: image tools to offer on a bounce (bounces offer none by default). */
  imageToolsOverride?: ToolName[];
  /** Advertise native Proton tools (proton_info, web_search) to the request.
   * Default true. Set false when custom tools handle transport (e.g. OpenCode)
   * to avoid confusing the model with two competing tool worlds. */
  useNativeTools?: boolean;
  /** Native mode: client function tools (OpenAI shape) ride the request
   * `tools` array; the model answers with structured tool_calls instead of
   * JSON code blocks. Ignored when the config mode is legacy. */
  clientTools?: FunctionTool[];
  /** Aborts the upstream generation when triggered (client disconnects
   * mid-stream, e.g. ESC/stop in the host UI). Rides LumoClientOptions
   * through chatWithHistory into every completion it spawns (main, title,
   * bounce): a disconnected client wants the whole turn dead, not just
   * the visible part. */
  signal?: AbortSignal;
  /** Conversation identity for per-conversation budget calibration
   * (upstream requestCalibration.ts, keyed by conversationId). Drives
   * budget-driven compaction; without it the legacy window heuristic runs. */
  conversationId?: string;
  /** Pacer lane for per-account pacing (bucket routing): each serving
   * account is paced as its own human identity. Undefined = default
   * lane (classic single-active behavior). */
  pacerLane?: string;
  /** The client compacted its own history (not a rewind), or the box still
   * owes its follow-up fold for one. Triggers advanced compaction. */
  clientCompacted?: boolean;
  /** Internal: set on the single retry after a context-length overflow. */
  overflowRetried?: boolean;
  /** Origin (scheme://host[:port]) the client used to reach the box. Generated
   * image links point at `${imageBaseUrl}/images/<file>` so they are clickable
   * instead of a file:// path only the box's own filesystem can open. */
  imageBaseUrl?: string;
}

/** Result from a chat request. */
export interface ChatResult {
  /** Assistant message data ready for persistence */
  message: AssistantMessageData;
  /** Accumulated reasoning/thinking text (when reasoning_effort was high) */
  reasoning?: string;
  /** Usage/limit metadata from the final `usage` chunk */
  usage?: LumoUsage;
  /** prompt_tokens for clients, multiplied provider bookings scaled back
   * (normalizePromptTokens); falls back to usage.prompt_tokens when absent. */
  clientPromptTokens?: number;
  /** Generated conversation title (for new conversations) */
  title?: string;
  /** Whether the native tool call failed server-side (tool_result contained error) */
  nativeToolCallFailed?: boolean;
  /** Whether a misrouted custom tool was detected (routed through native SSE pipeline) */
  misrouted?: boolean;
  /** Native mode: client-tool calls the model made via structured tool_calls,
   * in stream order. Empty in legacy mode (those parse from message text). */
  clientToolCalls?: Array<{ name: string; arguments: unknown }>;
  /**
   * Parsed native tool call (for bounce handling).
   * Only set when misrouted=true, used to build the bounce instruction.
   * @internal
   */
  _nativeToolCallForBounce?: ParsedToolCall;
  /** Why the reply ended; maps to the OpenAI finish_reason. */
  finishState?: FinishState;
  /** Server ended the completion at its hard output-token cap
   * (16384 observed); with reasoning on, thinking usually consumed
   * the whole budget. Drives the thinking-cap guard in chatWithHistory. */
  outputCapHit?: boolean;
}
