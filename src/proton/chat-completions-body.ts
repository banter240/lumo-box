/**
 * Chat/completions wire constants and types shared across the box.
 *
 * The request BODY itself is built exclusively by the synced upstream
 * builder (packages/lumo lumo-api-client core/chat-completions.ts,
 * toChatCompletionsBody) — the local dialect builder that used to live
 * here was dead code (never called in production, superseded by the
 * upstream builder) and carried a misleading hardcoded
 * `client_type: "frontend"`; it was removed. What remains are the
 * type/constant exports the rest of the tree imports.
 */

import { Role, type LumoModelTier } from "../lumo-client/types.js";

export type { LumoModelTier };

/** Lumo 2.0 unified endpoint (replaces the legacy `ai/v1/chat`). */
export const LUMO_CHAT_ENDPOINT = "ai/v1/chat/completions";

/** Which completion is requested; a title is a separate targeted completion. */
export type LumoCompletionTarget = "message" | "title";

/** Map a tier to the wire `model` value. `auto` -> `lumo` (Proton routes). */
export function resolveChatModel(tier: LumoModelTier): string {
  return tier === "auto" ? "lumo" : tier;
}

/** Map a Turn role to the chat/completions message role (see serializeMessages).
 * Exported for mocks/tests that must match the WIRE roles loop-appended
 * turns serialize to (Role.ToolResult -> "tool", Role.ToolCall ->
 * "lumo_tool_call"), not the Turn enum names. */
export function messageRole(role: Role): string {
  switch (role) {
    case Role.ToolResult:
      return "tool";
    case Role.ToolCall:
      return "lumo_tool_call";
    default:
      return role; // 'user' | 'assistant' | 'system' are already wire values
  }
}

/** Client-defined function tools (OpenAI shape), executed by the caller.
 * Same wire shape as upstream ChatCompletionsFunctionTool. */
export interface FunctionTool {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters?: Record<string, unknown>;
  };
}
