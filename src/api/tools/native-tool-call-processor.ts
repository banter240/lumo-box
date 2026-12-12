/**
 * Processes native tool calls from Lumo's SSE tool_call/tool_result targets.
 *
 * Lumo's SSE stream sends tool calls via `target: 'tool_call'` with JSON content
 * like `{"name":"web_search","parameters":{"search_term":"..."}}`.
 * Tool results arrive via `target: 'tool_result'` with content like
 * `{"error":true}` (on failure) or actual result data (on success).
 *
 * This processor:
 * - Parses streaming JSON via JsonBraceTracker
 * - Detects misrouted custom tools (custom tools Lumo mistakenly routed through native pipeline)
 * - Tracks success/failure metrics
 */

import { JsonBraceTracker } from "./json-brace-tracker.js";
import { stripToolPrefix } from "./prefix.js";
import { fromWireToolName } from "./agent-skill-alias.js";
import { getCustomToolsConfig } from "../../app/config.js";
import { getMetrics } from "../../app/metrics.js";
import { logger } from "../../app/logger.js";
import { contentForLog } from "../../app/log-content.js";
import type { ParsedToolCall } from "./types.js";

const KNOWN_NATIVE_TOOLS = new Set([
  "proton_info",
  "web_search",
  "web_extract",
  "weather",
  "stock",
  "cryptocurrency",
  "generate_image",
  "edit_image",
  "describe_image",
]);

// ── Internal helpers ─────────────────────────────────────────────────

/**
 * Parse a single complete JSON string as a native tool call.
 * Normalizes Lumo's `parameters` key to `arguments` for consistency with ParsedToolCall.
 * Returns null if JSON is invalid or doesn't contain a tool name.
 *
 * Handles Lumo's internal format quirk where `arguments` may be an object containing
 * `{arguments, name, parameters}` - in that case, extract `parameters` from the nested structure.
 */
function parseToolCallJson(json: string): ParsedToolCall | null {
  try {
    const parsed = JSON.parse(json);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      typeof parsed.name !== "string"
    ) {
      return null;
    }

    // Lumo uses 'parameters', our ParsedToolCall uses 'arguments'
    let args = parsed.arguments ?? parsed.parameters ?? {};

    // Handle Lumo's internal format quirk: if arguments contains nested {arguments, name, parameters},
    // extract the actual parameters from that nested structure
    if (
      typeof args === "object" &&
      args !== null &&
      "parameters" in args &&
      typeof args.parameters === "object"
    ) {
      args = args.parameters ?? {};
    }

    return {
      // Wire alias (agent-skill-alias.ts): `agent_skill` on the wire is the
      // host's `skill` tool — map back before the name reaches the loop,
      // routes, or persistence, all of which speak the host name.
      name: fromWireToolName(parsed.name),
      arguments: typeof args === "object" && args !== null ? args : {},
    };
  } catch {
    return null;
  }
}

/**
 * Human-readable activity label for one Cloud-NATIVE tool call, mirroring
 * the desktop ThinkingPath wording (getToolCallLabel) enriched with the
 * query/location payload where present. Emitted through onNativeActivity
 * into the reasoning channel — never a turn, never a tool event.
 */
function nativeActivityLabel(toolCall: ParsedToolCall): string {
  const args = toolCall.arguments as Record<string, unknown> | undefined;
  const q =
    args && typeof args === "object"
      ? (args.query ?? args.search_term ?? args.url ?? args.location)
      : undefined;
  const detail = typeof q === "string" && q.length > 0 ? `: ${q}` : "";
  switch (toolCall.name) {
    case "web_search":
      return `Websuche läuft${detail}…`;
    case "web_extract":
      return `Seite wird gelesen${detail}…`;
    case "proton_info":
      return "Proton-Wissen wird abgerufen…";
    case "weather":
      return `Wetter wird geprüft${detail}…`;
    case "stock":
      return `Aktienkurse werden geprüft${detail}…`;
    case "cryptocurrency":
      return `Kryptokurse werden geprüft${detail}…`;
    case "generate_image":
      return "Bild wird generiert…";
    case "edit_image":
      return "Bild wird bearbeitet…";
    case "describe_image":
      return "Bild wird analysiert…";
    default:
      return `Natives Tool ${toolCall.name} läuft…`;
  }
}

/**
 * Result label for one completed Cloud-native tool call — desktop
 * ThinkingPath parity (getToolCallContentLines): web_search results carry
 * their hit URLs, web_extract the extracted page URLs, weather/stock simply
 * confirm completion. Null = nothing worth surfacing for this tool.
 */
function nativeActivityResultLabel(
  toolCall: ParsedToolCall,
  resultJson: string,
): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(resultJson);
  } catch {
    return null;
  }
  const obj = parsed as Record<string, unknown> | null;
  if (typeof obj !== "object" || obj === null) return null;

  const urls: string[] = [];
  if (obj.results && Array.isArray(obj.results)) {
    for (const r of obj.results) {
      const url = (r as Record<string, unknown>)?.url;
      if (typeof url === "string" && url.length > 0) urls.push(url);
    }
  }
  if (obj.failedUrls && Array.isArray(obj.failedUrls)) {
    for (const r of obj.failedUrls) {
      const url = (r as Record<string, unknown>)?.url;
      if (typeof url === "string" && url.length > 0) urls.push(url);
    }
  }
  switch (toolCall.name) {
    case "web_search":
      return urls.length > 0
        ? `Websuche abgeschlossen — ${urls.length} Treffer:\n${urls.join("\n")}`
        : "Websuche abgeschlossen";
    case "web_extract":
      return urls.length > 0
        ? `Seite gelesen:\n${urls.join("\n")}`
        : "Seite gelesen";
    case "weather":
      return "Wetterdaten abgerufen";
    case "stock":
      return "Aktienkurse abgerufen";
    case "cryptocurrency":
      return "Kryptokurse abgerufen";
    case "proton_info":
      return "Proton-Wissen abgerufen";
    case "generate_image":
      return "Bild generiert";
    case "edit_image":
      return "Bild bearbeitet";
    case "describe_image":
      return "Bild analysiert";
    default:
      return null;
  }
}

/**
 * Check if a complete tool_result JSON string indicates an error.
 * Returns true if the parsed JSON contains `"error": true`.
 */
function isErrorResult(json: string): boolean {
  try {
    const parsed = JSON.parse(json);
    return (
      typeof parsed === "object" && parsed !== null && parsed.error === true
    );
  } catch {
    return false;
  }
}

// ── Exported types and class ─────────────────────────────────────────

export interface NativeToolCallResult {
  toolCall: ParsedToolCall | undefined;
  /** Raw tool_result JSON string from SSE (if any) */
  toolResult: string | undefined;
  failed: boolean;
  /** True if a misrouted custom tool was detected */
  misrouted: boolean;
  /** Native mode: all client-tool calls from the stream. Empty in legacy mode
   * (legacy parses JSON blocks from the message text instead). */
  clientToolCalls: ParsedToolCall[];
}

/**
 * Processes native tool calls from Lumo's SSE tool_call/tool_result targets.
 * Detects misrouted custom tools and tracks metrics.
 */
export class NativeToolCallProcessor {
  private toolCallTracker = new JsonBraceTracker();
  private toolResultTracker = new JsonBraceTracker();
  private firstToolCall: ParsedToolCall | null = null;
  /** Native mode: every client-tool call in stream order (parallel calls allowed). */
  private allClientToolCalls: ParsedToolCall[] = [];
  private firstToolResult: string | null = null;
  private failed = false;
  private _misrouted = false;
  /** Latest Cloud-native call awaiting its result (for result surfacing). */
  private pendingNativeCall: ParsedToolCall | null = null;

  constructor(
    /** When true, do not abort on a misrouted tool (title / bounce completions). */
    private suppressBounce = false,
    /** Native mode: client tools advertised on this request. */
    private expectedToolNames: ReadonlySet<string> = new Set(),
    /** Live visibility hook for Cloud-NATIVE tool activity (web_search,
     * web_extract, proton_info, …). Fired once per parsed call/result with a
     * human-readable label; implementers forward to the reasoning/thinking
     * channel (desktop ThinkingPath parity). Client-tool calls do NOT fire
     * this — they surface as function_call events on the routes. */
    private onNativeActivity?: (label: string) => void,
  ) {}

  /** Feed tool_call SSE content. Returns true if should abort early. */
  feedToolCall(content: string): boolean {
    for (const json of this.toolCallTracker.feed(content)) {
      const toolCall = parseToolCallJson(json);
      if (!toolCall) continue;

      // Desktop ThinkingPath parity: surface Cloud-native tool activity
      // (web_search & friends) as live labels. Client-tool calls are exempt:
      // they already surface as function_call events on the routes.
      if (
        this.onNativeActivity &&
        KNOWN_NATIVE_TOOLS.has(toolCall.name) &&
        !this.expectedToolNames.has(toolCall.name)
      ) {
        this.onNativeActivity(nativeActivityLabel(toolCall));
        this.pendingNativeCall = toolCall;
      }

      // Save first for result (used by bounce logic)
      if (!this.firstToolCall) {
        this.firstToolCall = toolCall;
      }

      if (this.expectedToolNames.has(toolCall.name)) {
        this.allClientToolCalls.push(toolCall);
      }

      if (this.isMisrouted(toolCall)) {
        const strippedName = stripToolPrefix(
          toolCall.name,
          getCustomToolsConfig().prefix,
        );
        getMetrics()?.toolCallsTotal.inc({
          type: "custom",
          status: "misrouted",
          tool_name: strippedName,
        });
        logger.info(
          {
            tool: toolCall.name,
            suppressBounce: this.suppressBounce,
            args: contentForLog(toolCall.arguments),
          },
          "[tools] Lumo used native pipeline (misrouted)",
        );

        // Only abort on first misroute when bounce handling is enabled.
        if (!this.suppressBounce && toolCall === this.firstToolCall) {
          this._misrouted = true;
          return true;
        }
      } else {
        // Native tool - no success/failed distinction (unreliable)
        getMetrics()?.toolCallsTotal.inc({
          type: "native",
          status: "detected",
          tool_name: toolCall.name,
        });
        logger.info(
          { tool: toolCall.name, raw: contentForLog(json) },
          "[tools] Lumo native SSE tool_call",
        );
      }
    }
    return false;
  }

  /** Feed tool_result SSE content. */
  feedToolResult(content: string): void {
    for (const json of this.toolResultTracker.feed(content)) {
      logger.debug({ raw: contentForLog(json, 500) }, "Native SSE tool_result");
      // Store first tool result for persistence
      if (!this.firstToolResult) {
        this.firstToolResult = json;
      }
      // Desktop ThinkingPath parity (getToolCallContentLines): surface the
      // RESULT of the pending Cloud-native call — search hits / extracted
      // URLs — so the thinking stream shows what was found, not only that
      // a search ran. Reset afterwards: one call, one result packet.
      if (this.onNativeActivity && this.pendingNativeCall) {
        const done = nativeActivityResultLabel(this.pendingNativeCall, json);
        if (done) this.onNativeActivity(done);
        this.pendingNativeCall = null;
      }
      if (this.firstToolCall && !this.failed && isErrorResult(json)) {
        this.failed = true;
      }
    }
  }

  /** Finalize processing. Call after stream ends. */
  finalize(): void {
    // Metrics tracked per tool call in feedToolCall()
  }

  /** Get the result after stream completes. */
  getResult(): NativeToolCallResult {
    return {
      toolCall: this.firstToolCall ?? undefined,
      toolResult: this.firstToolResult ?? undefined,
      failed: this.failed,
      misrouted: this._misrouted,
      clientToolCalls: this.allClientToolCalls,
    };
  }

  private isMisrouted(toolCall: ParsedToolCall): boolean {
    if (this.expectedToolNames.has(toolCall.name)) return false;
    return !KNOWN_NATIVE_TOOLS.has(toolCall.name);
  }
}
