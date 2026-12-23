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
import {
  DESKTOP_FS_SEARCH,
  fromDesktopWireName,
  resolveFsSearchCall,
  translateDesktopArgs,
} from "./desktop-tool-alias.js";
import { getCustomToolsConfig } from "../../app/config.js";
import { getMetrics } from "../../app/metrics.js";
import { logger } from "../../app/logger.js";
import { contentForLog } from "../../app/log-content.js";
import stableStringify from "../../shims/json-stable-stringify.js";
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
 *
 * `desktopAliasReverseMap` resolves desktop connector wire names
 * (`bash__run`, `filesystem__fs_*`) back to the internal names advertised
 * on this request, and translates desktop snake_case argument keys to
 * OpenCode ones (desktop-tool-alias.ts). An empty map leaves everything
 * untouched (legacy pin / no mapped tools).
 */
function parseToolCallJson(
  json: string,
  desktopAliasReverseMap: ReadonlyMap<string, string> = new Map(),
): ParsedToolCall | null {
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

    // Double-encode corruption guard: a frame carrying only {value:"{...}"}
    // holds the real payload in that JSON string — unwrap it, so a single
    // stray frame cannot leak the wrapper shape into replayed history
    // (the model imitates history verbatim) and downstream tool schemas
    // see the real keys instead of a bogus `value` argument.
    if (
      typeof args === "object" &&
      args !== null &&
      Object.keys(args).length === 1 &&
      typeof (args as Record<string, unknown>).value === "string"
    ) {
      try {
        const inner = JSON.parse(
          (args as Record<string, unknown>).value as string,
        );
        if (inner && typeof inner === "object" && !Array.isArray(inner)) {
          args = inner;
        }
      } catch {
        // not nested JSON — leave untouched
      }
    }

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

    // Wire alias (agent-skill-alias.ts): `agent_skill` on the wire is the
    // host's `skill` tool — map back before the name reaches the loop,
    // routes, or persistence, all of which speak the host name.
    // Desktop connector alias (desktop-tool-alias.ts) resolves AFTER the
    // agent-skill step, against what THIS request advertised, and repairs
    // desktop snake_case args to OpenCode keys (caller keys win). The arg
    // table is keyed by the WIRE name (bash__run, filesystem__fs_*); the
    // resolved internal name is only the resulting tool surface.
    const agentSkillResolved = fromWireToolName(parsed.name);
    const desktopAliasResolved = fromDesktopWireName(
      agentSkillResolved,
      desktopAliasReverseMap,
    );
    // Desktop unified search (filesystem__fs_search): one wire tool covering
    // TWO OpenCode targets — routed by `mode` (name→glob, content→grep) and
    // args translated (query→pattern, root→path, max_results→limit). The
    // reverse map still resolves the name to itself; the route override
    // replaces the result when the name is the desktop search tool.
    const fsSearchRouted =
      desktopAliasResolved === DESKTOP_FS_SEARCH
        ? resolveFsSearchCall(
            desktopAliasResolved,
            args,
            desktopAliasReverseMap.has(DESKTOP_FS_SEARCH),
          )
        : undefined;
    const finalName = fsSearchRouted?.name ?? desktopAliasResolved;
    const finalArgs = fsSearchRouted
      ? fsSearchRouted.arguments
      : translateDesktopArgs(
          agentSkillResolved,
          typeof args === "object" && args !== null ? args : {},
        );
    return {
      name: finalName,
      arguments: finalArgs as Record<string, unknown>,
      // Upstream parity (PendingClientToolCall.id / ServerToolCallMessage.call_id):
      // carry the frame's call id so the dedup in feedToolCall can collapse the
      // announce/dispatch pair that shares it.
      ...(typeof parsed.id === "string" ? { id: parsed.id } : {}),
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
 * Mirrors upstream getToolCallContentLines: web_search results carry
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
  /** Upstream parity (mergePendingClientToolCalls, client-tools.ts:70-99):
   * dedup stage 1 — client calls keyed by their OpenAI call id. The announce
   * (empty/degraded args) and the real dispatch frame share the id; the
   * entry with real arguments wins. Missing ids land on unique synthetic keys. */
  private clientCallById = new Map<string, ParsedToolCall>();
  /** Dedup stage 2 memory: canonical content keys `${name}:${args}` already kept. */
  private seenContentKeys = new Set<string>();
  /** Counter for synthetic map keys of calls whose frame carried no id. */
  private syntheticKeySeq = 0;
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
     * channel. Client-tool calls do NOT fire
     * this — they surface as function_call events on the routes. */
    private onNativeActivity?: (label: string) => void,
    /** Desktop connector alias (desktop-tool-alias.ts): wire name → the
     * internal name advertised on this request. Empty map = no desktop
     * aliasing (legacy mode or no mapped tools); unknown wire names then
     * pass through untouched. */
    private desktopAliasReverseMap: ReadonlyMap<string, string> = new Map(),
  ) {}

  /** Feed tool_call SSE content. Returns true if should abort early. */
  feedToolCall(content: string): boolean {
    for (const json of this.toolCallTracker.feed(content)) {
      const toolCall = parseToolCallJson(json, this.desktopAliasReverseMap);
      if (!toolCall) continue;

      // Surface Cloud-native tool activity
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
        this.addClientToolCall(toolCall);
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
      // Upstream getToolCallContentLines: surface the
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

  /** Canonical content key for dedup stage 2: `name:arguments` over
   * STABLE-stringified arguments so key order differences collapse at ANY
   * nesting depth (upstream mergePendingClientToolCalls compares the raw
   * strings; we canonicalize because our arguments are parsed objects).
   * Reuses the project-wide stableStringify shim — same tool as the
   * repeat-guard, no hand-rolled sorting (nested objects defeated the
   * previous top-level sort). */
  private static contentKey(call: ParsedToolCall): string {
    return `${call.name}:${stableStringify(call.arguments) ?? ""}`;
  }

  /** Two-stage client-call dedup (upstream mergePendingClientToolCalls
   * semantics, applied incrementally as the stream feeds calls):
   * stage 1 collapses entries sharing a call id — the entry with real
   * (non-empty) arguments replaces a degraded announce; stage 2 collapses
   * exact content duplicates arriving under different/missing ids.
   * Parity note: legitimate parallel identical calls collapse too — upstream
   * accepts the same trade-off; parity > clever. */
  private addClientToolCall(call: ParsedToolCall): void {
    const hasRealArgs = Object.keys(call.arguments).length > 0;
    // Namespace-separate real frame ids from synthetic keys so a (buggy or
    // hostile) frame id literally shaped "#nocallid:…" cannot collide with
    // an unrelated id-less call's slot.
    const mapKey =
      call.id !== undefined
        ? `real:${call.id}`
        : `#nocallid:${this.syntheticKeySeq++}:${call.name}`;
    const existing = this.clientCallById.get(mapKey);
    if (existing) {
      // Stage 1 hit: same id again. Real args beat the degraded announce;
      // a second degraded/empty copy is the announce ghost — drop it.
      if (!hasRealArgs) return;
      const index = this.allClientToolCalls.indexOf(existing);
      if (index < 0) return;
      this.seenContentKeys.delete(NativeToolCallProcessor.contentKey(existing));
      this.allClientToolCalls[index] = call;
      this.clientCallById.set(mapKey, call);
      this.seenContentKeys.add(NativeToolCallProcessor.contentKey(call));
      return;
    }
    const key = NativeToolCallProcessor.contentKey(call);
    if (this.seenContentKeys.has(key)) return;
    this.allClientToolCalls.push(call);
    this.clientCallById.set(mapKey, call);
    this.seenContentKeys.add(key);
  }
}
