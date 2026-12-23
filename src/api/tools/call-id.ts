/**
 * Tool call ID utilities
 *
 * - call_id format: `toolname__uuid` (embeds tool name for extraction)
 * - Text-extracted (custom) calls use `toolname__synth__uuid` so a later
 *   request can recognize them without process-local state.
 * - Completion tracking with deduplication
 * - Lumo-specific prefixing for function_call_output
 */

import { randomUUID } from "crypto";
import { getCustomToolsConfig } from "../../app/config.js";
import { logger } from "../../app/logger.js";
import { getMetrics } from "../../app/metrics.js";
import { TOOL_RESULT_PREFIX } from "../../lumo-client/types.js";

/** Marker baked into call_ids that lumo-box invented (not issued by Lumo). */
const SYNTHETIC_TAG = "synth";
const SYNTHETIC_ID_RE = new RegExp(`__${SYNTHETIC_TAG}__[a-f0-9]+$`);
const CALL_ID_RE = new RegExp(`^(.+?)__(?:${SYNTHETIC_TAG}__)?([a-f0-9]+)$`);

// ── Call ID generation ────────────────────────────────────────────────

/**
 * Generate a call_id for tool calls.
 * Format: `toolname__uuid`, or `toolname__synth__uuid` when `synthetic`.
 */
export function generateCallId(toolName: string, synthetic = false): string {
  const hex = randomUUID().replace(/-/g, "").slice(0, 24);
  return synthetic
    ? `${toolName}__${SYNTHETIC_TAG}__${hex}`
    : `${toolName}__${hex}`;
}

/**
 * True when this call_id was minted by lumo-box for a text-extracted tool call.
 * Lumo never issued these IDs; echoing them back as function_call_output 400s.
 */
export function isSyntheticCallId(callId: string): boolean {
  return SYNTHETIC_ID_RE.test(callId);
}

/**
 * Extract tool name from call_id format: `toolname__uuid` or `toolname__synth__uuid`.
 * Returns undefined if call_id doesn't match the expected format.
 */
export function extractToolNameFromCallId(callId: string): string | undefined {
  const match = callId.match(CALL_ID_RE);
  return match?.[1];
}

/**
 * Upstream verbatim (missingResultFor, core/client.ts): an empty executor
 * result is never sent raw. Whether "empty" means "done, nothing found" or
 * "not ready yet" is contextual — deciding it here would just rebuild the
 * wait-vs-stuck heuristic trap the repeat-guard fell into.
 */
export function emptyToolResultContent(toolName: string): string {
  return JSON.stringify({
    error: `The ${toolName} tool returned no result. Try again.`,
  });
}

/**
 * Flatten a synthetic tool result into a normal user turn.
 * Lumo has no matching native call_id, so the result must not stay
 * a function_call_output / role:tool item.
 */
export function formatSyntheticToolResult(
  toolName: string,
  output: string,
): string {
  const body = output.trim() === "" ? emptyToolResultContent(toolName) : output;
  return `${TOOL_RESULT_PREFIX} ${toolName}]\n${body}`;
}

/** Past tool call as Lumo should emit it: a ```json fence with prefixed name. */
export function formatClientToolCall(toolName: string, args?: unknown): string {
  const prefix = getCustomToolsConfig().prefix;
  const name =
    prefix && !toolName.startsWith(prefix) ? `${prefix}${toolName}` : toolName;
  // Legacy JSON-in-text protocol: pinned behavior, untouched by native
  // evolution (generation-aware split).
  const payload = JSON.stringify({
    name,
    arguments: argsToObject(args, { native: false }),
  });
  return "```json\n" + payload + "\n```";
}

/**
 * NATIVE mode: past tool call as the official client sends it: a dedicated
 * tool_call turn whose content is the RAW call frame.
 *
 * Parity pin (upstream lumo-api-client core/client.ts appendClientToolResults):
 * the frame is `{"id","name","arguments"}` — the `id` MUST be present when a
 * real (client-issued) tool_call_id exists, and the args key MUST be
 * `arguments` (Proton's encoder only reads `arguments`; `parameters` args are
 * DROPPED, and the model imitates history verbatim).
 *
 * Synthetic ids (`toolname__synth__…`) are lumo-box inventions Lumo never
 * issued; they are omitted from the frame consistently (upstream always has a
 * real id, so omission is the only stable choice for minted ones).
 */
export function nativeToolCallContent(
  toolName: string,
  args?: unknown,
  callId?: string,
): string {
  const frame: Record<string, unknown> = {
    name: toolName,
    // Native frames ride the strict wire contract: arguments must be a
    // real object (recursively repaired from string/double-encoded input).
    arguments: argsToObject(args, { native: true }),
  };
  if (callId && !isSyntheticCallId(callId)) {
    return JSON.stringify({ id: callId, ...frame });
  }
  return JSON.stringify(frame);
}

/**
 * NATIVE mode: past tool result as the OFFICIAL CLIENT sends it.
 * Upstream: packages/lumo/src/lib/lumo-api-client/utils.ts createToolResultTurn.
 */
export function nativeToolResultContent(
  toolName: string,
  output: string,
): string {
  if (output.trim() === "") return emptyToolResultContent(toolName);
  return output;
}

/** Whether client tools ride the request as native function schemas
 * (mode "native") rather than the legacy JSON-in-text protocol. */
export function isNativeToolMode(): boolean {
  try {
    return getCustomToolsConfig().mode === "native";
  } catch {
    return false;
  }
}

/**
 * Coerce a client-supplied argument blob into the object shape Proton's
 * encoder requires (`arguments` MUST be the real object). Two generations
 * share this coercion, and their contracts differ:
 *
 * - `native: true` — STRICT wire parity (desktop-lumo contract). The frame
 *   leaving the box must carry `arguments` as a real JSON object, so every
 *   string payload is parsed (recursively unwrapping the double-encoded
 *   `{value: "{...}"}` corruption before it can enter replayed history —
 *   the model imitates history verbatim). Anything that cannot become an
 *   object lands under the neutral `input` key, never under a format the
 *   upstream encoder or the model could learn as a shape.
 * - `native: false` — LEGACY, pinned: exactly the behavior the legacy
 *   JSON-in-text protocol has shipped forever. Left untouched so the
 *   frozen legacy path cannot drift when native evolves.
 */
function argsToObject(
  args: unknown,
  opts: { native: boolean } = { native: true },
): Record<string, unknown> {
  if (args === undefined || args === null) return {};
  if (typeof args === "string") {
    return coerceArgsString(args, opts);
  }
  if (typeof args === "object" && !Array.isArray(args)) {
    const obj = args as Record<string, unknown>;
    const keys = Object.keys(obj);
    // {value: X} with no siblings: flatten when X carries the payload —
    // the historical wrapper this function itself produced.
    if (
      keys.length === 1 &&
      keys[0] === "value" &&
      (typeof obj.value === "string" || typeof obj.value === "object")
    ) {
      return argsToObject(obj.value, opts);
    }
    return obj;
  }
  return { input: args };
}

function coerceArgsString(
  raw: string,
  opts: { native: boolean },
): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "{}" || trimmed === "null") return {};
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return argsToObject(parsed, opts);
    }
    return { input: parsed };
  } catch {
    // Plain text (not JSON): keep readable under the neutral key.
    return { input: trimmed };
  }
}

/** Best-effort name from a client call_id / name field. */
export function resolveClientToolName(callId?: string, name?: string): string {
  if (name && name.trim()) return name;
  if (callId) {
    const extracted = extractToolNameFromCallId(callId);
    if (extracted) return extracted;
  }
  return "tool";
}

function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  return JSON.stringify(value);
}

/**
 * Flattened OpenAI tool item. "tool_call"/"tool_result" occur in NATIVE
 * mode only (official-client wire roles; mapped to lumo_tool_call / tool
 * by proton/chat-completions-body.ts serializeMessages).
 */
export interface FlattenedToolTurn {
  role: "user" | "assistant" | "tool_call" | "tool_result";
  content: string;
  /** OpenAI call id when the shape carried one, for dedup. */
  callId?: string;
}

/**
 * Flatten one OpenAI tool item into wire turns; the single
 * OpenAI-to-Lumo tool mapping. Null for non-tool items, empty content
 * means "drop the item".
 */
export function flattenToolItem(
  item: unknown,
): FlattenedToolTurn | FlattenedToolTurn[] | null {
  if (typeof item !== "object" || item === null) return null;
  const obj = item as Record<string, unknown>;

  if (obj.type === "function_call_output") {
    const callId = typeof obj.call_id === "string" ? obj.call_id : undefined;
    const name = resolveClientToolName(
      callId,
      typeof obj.name === "string" ? obj.name : undefined,
    );
    if (isNativeToolMode()) {
      return {
        role: "tool_result",
        content: nativeToolResultContent(name, asText(obj.output)),
        callId,
      };
    }
    return {
      role: "user",
      content: formatSyntheticToolResult(name, asText(obj.output)),
      callId,
    };
  }

  if (obj.role === "tool") {
    const callId =
      typeof obj.tool_call_id === "string" ? obj.tool_call_id : undefined;
    const name = resolveClientToolName(
      callId,
      typeof obj.name === "string" ? obj.name : undefined,
    );
    if (isNativeToolMode()) {
      return {
        role: "tool_result",
        content: nativeToolResultContent(name, asText(obj.content)),
        callId,
      };
    }
    return {
      role: "user",
      content: formatSyntheticToolResult(name, asText(obj.content)),
      callId,
    };
  }

  if (obj.type === "function_call") {
    const callId = typeof obj.call_id === "string" ? obj.call_id : undefined;
    const name = resolveClientToolName(
      callId,
      typeof obj.name === "string" ? obj.name : undefined,
    );
    if (isNativeToolMode()) {
      return {
        role: "tool_call",
        content: nativeToolCallContent(name, obj.arguments, callId),
        callId,
      };
    }
    return {
      role: "assistant",
      content: formatClientToolCall(name, obj.arguments),
      callId,
    };
  }

  if (obj.role === "assistant" && Array.isArray(obj.tool_calls)) {
    const native = isNativeToolMode();
    const content = typeof obj.content === "string" ? obj.content : "";
    if (native) {
      const turns: FlattenedToolTurn[] = [];
      if (content) {
        turns.push({ role: "assistant", content });
      }
      for (const tc of obj.tool_calls as Array<{
        id?: string;
        function?: { name?: string; arguments?: unknown };
      }>) {
        turns.push({
          role: "tool_call",
          content: nativeToolCallContent(
            resolveClientToolName(tc.id, tc.function?.name),
            tc.function?.arguments,
            tc.id,
          ),
          callId: tc.id,
        });
      }
      return turns.length === 1 ? turns[0]! : turns;
    }
    const calls = (
      obj.tool_calls as Array<{
        id?: string;
        function?: { name?: string; arguments?: unknown };
      }>
    )
      .map((tc) =>
        formatClientToolCall(
          resolveClientToolName(tc.id, tc.function?.name),
          tc.function?.arguments,
        ),
      )
      .join("\n");
    const text = [content, calls].filter(Boolean).join("\n");
    return { role: "assistant", content: text };
  }

  return null;
}

export function flattenClientToolItems<T>(items: T[]): T[] {
  const result: T[] = [];

  for (const item of items) {
    const flat = flattenToolItem(item);
    if (flat === null) {
      result.push(item);
      continue;
    }
    for (const turn of Array.isArray(flat) ? flat : [flat]) {
      // Empty CONTENT on a tool_call/tool_result turn must NOT drop the
      // turn: the model would see a call without its result (or a result
      // without a call) and repeat the call — observed as tool-call loops
      // after (no output) results. Empty turns are turned into a single
      // space so the pairing survives; only a genuinely EMPTY FLATTENED
      // ITEM (assistant text-only fragment, upstream flattenToolItem
      // returning "" means "drop") loses nothing on the wire.
      const content =
        turn.content === "" &&
        (turn.role === "tool_call" || turn.role === "tool_result")
          ? " "
          : turn.content;
      if (content !== "") {
        result.push({ role: turn.role, content } as T);
      }
    }
  }

  return result;
}

/** ALL call ids one OpenAI item carries: result items (function_call_output,
 * role:"tool") AND call items (function_call, assistant.tool_calls[]).
 * Single source of truth for in-batch tool-item dedup keying. */
function clientToolCallIds(item: unknown): string[] {
  if (typeof item !== "object" || item === null) return [];
  const obj = item as Record<string, unknown>;
  if (typeof obj.call_id === "string" && obj.type === "function_call_output")
    return [obj.call_id];
  if (typeof obj.tool_call_id === "string" && obj.role === "tool")
    return [obj.tool_call_id];
  if (typeof obj.call_id === "string" && obj.type === "function_call")
    return [obj.call_id];
  if (obj.role === "assistant" && Array.isArray(obj.tool_calls)) {
    return (obj.tool_calls as Array<{ id?: unknown }>)
      .map((tc) => (typeof tc.id === "string" ? tc.id : undefined))
      .filter((id): id is string => id !== undefined);
  }
  return [];
}

/** First call id on an item (completion tracking keeps its per-result view). */
function clientToolCallId(item: unknown): string | undefined {
  return clientToolCallIds(item)[0];
}

/** True for RESULT items (function_call_output / role:"tool"): these are the
 * complements of call items and legitimately share their call_id. */
function isToolResultItem(item: unknown): boolean {
  if (typeof item !== "object" || item === null) return false;
  const obj = item as Record<string, unknown>;
  return (
    (obj.type === "function_call_output" && typeof obj.call_id === "string") ||
    (obj.role === "tool" && typeof obj.tool_call_id === "string")
  );
}

/** Drop tool items whose call id already appeared EARLIER IN THE SAME
 * request batch — a client sending the same call twice (e.g. an assistant
 * tool_calls message AND the Responses function_call item for the same
 * call, or a duplicated function_call_output) would otherwise double-feed
 * the model and double-append the store. First occurrence wins; items
 * without call ids pass through untouched (text, images, empty turns).
 * Calls and results are deduped in SEPARATE namespaces: a call and its
 * matching result legitimately share one call_id — only a second CALL or
 * a second RESULT for an already-seen id is a ghost. Mirrors the two-stage
 * stream dedup in NativeToolCallProcessor: same id twice in one batch,
 * within its kind, is never legitimate. */
function dedupeToolItemsInBatch<T>(items: T[]): T[] {
  const seenCallIds = new Set<string>();
  const seenResultIds = new Set<string>();
  return items.filter((item) => {
    const ids = clientToolCallIds(item);
    if (ids.length === 0) return true;
    const seen = isToolResultItem(item) ? seenResultIds : seenCallIds;
    const fresh = ids.filter((id) => !seen.has(id));
    if (fresh.length === 0) return false;
    for (const id of ids) seen.add(id);
    return true;
  });
}

/**
 * Track completed client tool ids, dedupe duplicate tool items within this
 * request batch, then flatten toward the Lumo turn shape. NATIVE mode passes
 * through (deduped): the wire mapping happens once in the message converter,
 * and route validation must still see the original OpenAI shapes (role:"tool"
 * / type:"function_call_output").
 */
export function flattenAndTrackClientTools<T>(items: T[]): T[] {
  const deduped = dedupeToolItemsInBatch(items);
  for (const item of deduped) {
    const callId = clientToolCallId(item);
    if (callId) trackCustomToolCompletion(callId);
  }
  return isNativeToolMode()
    ? deduped
    : flattenClientToolItems(deduped);
}

// ── Completion tracking ───────────────────────────────────────────────

/**
 * Set of call_ids that have been tracked as completed.
 * Prevents double-counting on duplicate requests (both stateful and stateless).
 */
const completedCallIds = new Set<string>();

/**
 * Track completion of a custom tool call.
 * Extracts tool name from call_id format (toolname__uuid).
 * Deduplicates via completedCallIds Set.
 */
export function trackCustomToolCompletion(callId: string): void {
  // Text-extracted calls never went through Lumo's tool pipeline.
  if (isSyntheticCallId(callId)) return;
  if (completedCallIds.has(callId)) return;
  completedCallIds.add(callId);

  const toolName = extractToolNameFromCallId(callId);
  if (!toolName) return;

  logger.info({ toolName, call_id: callId }, "Custom tool call completed");
  getMetrics()?.toolCallsTotal.inc({
    type: "custom",
    status: "completed",
    tool_name: toolName,
  });
}

// ── Lumo prefixing ────────────────────────────────────────────────────

/**
 * Add tool_name with prefix to function_call_output JSON for Lumo context.
 * Extracts tool name from call_id and re-prefixes it.
 */
export function addToolNameToFunctionOutput(content: string): string {
  try {
    const parsed = JSON.parse(content);
    if (parsed.type === "function_call_output" && parsed.call_id) {
      const toolName = extractToolNameFromCallId(String(parsed.call_id));
      if (toolName) {
        const prefix = getCustomToolsConfig().prefix;
        const prefixedToolName = prefix ? `${prefix}${toolName}` : toolName;
        return JSON.stringify({
          ...parsed,
          tool_name: prefixedToolName,
        });
      }
    }
  } catch {
    // Not valid JSON, return as-is
  }
  return content;
}
