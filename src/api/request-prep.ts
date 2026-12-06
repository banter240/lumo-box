/**
 * Shared request prep for /v1/chat/completions and /v1/responses.
 * Keep route files as glue; put ID, validation, and instruction assembly here.
 */

import { logger } from "../app/logger.js";
import {
  getConversationsConfig,
  getCustomToolsConfig,
  getReasoningConfig,
  getServerConfig,
  getServerInstructionsConfig,
  getSkillsConfig,
} from "../app/config.js";
import { deterministicUUID } from "../app/id-generator.js";
import { getMetrics } from "../app/metrics.js";
import {
  advertisedModelIds,
  canonicalModelId,
  effectiveExtras,
  isModelAllowed,
  isValidReasoningEffort,
  normalizeModelId,
  resolveModel,
  resolveReasoning,
} from "../lumo-client/model-tier.js";
import type { LumoModelTier } from "../lumo-client/types.js";
import type { FunctionTool } from "../proton/chat-completions-body.js";
import {
  buildInstructions,
  buildNativeModuleInstructions,
} from "./instructions.js";
import {
  parseToolChoice,
  toolChoiceInstruction,
  toolsForChoice,
} from "./tools/tool-choice.js";
import { normalizeClientTools } from "../proton/client-tools-normalize.js";
import type { ConversationId } from "../conversations/types.js";
import {
  CODE_MODE_HINT_INSTRUCTION,
  hasCodeModeExecutor,
} from "./tools/code-mode-hint.js";
import { getTerseConfig } from "../app/config.js";
import type { EndpointDependencies, OpenAITool } from "./types.js";
import type { Turn } from "../lumo-client/index.js";
import {
  skillFunctionTools,
  formatSkillCatalogue,
} from "../skills/skill-tools.js";
import type { SkillRuntime } from "../skills/runtime.js";

export function conversationIdFromUser(user: string): ConversationId {
  return deterministicUUID(`user:${user}`);
}

export function conversationIdFromClient(clientId: string): ConversationId {
  return deterministicUUID(`conversation:${clientId}`);
}

export function conversationIdFromUserField(
  user?: string,
): ConversationId | undefined {
  if (!getConversationsConfig()?.deriveIdFromUser || !user) {
    return undefined;
  }
  return conversationIdFromUser(user);
}

/** Counts as user input: user role, tool result, or function_call_output
 * (the latter two flatten to user turns before hitting Lumo). */
export function isUserishMessage(message: unknown): boolean {
  if (typeof message !== "object" || message === null) return false;
  const m = message as { role?: string; type?: string };
  return (
    m.role === "user" || m.role === "tool" || m.type === "function_call_output"
  );
}

/** Injection position:
 * - native mode: always "system" — a leading role:"system" message; the
 *   server.instructions.injectInto toggle never applies.
 * - legacy with client tools: "last" — the JSON protocol relies on
 *   user-turn visibility and can fall out of the attention window otherwise.
 * - legacy without tools: the configured toggle. */
export function resolveInjectInto(
  toolCount: number | undefined,
): "first" | "last" | "system" {
  const configured = getServerInstructionsConfig().injectInto;
  const customTools = getCustomToolsConfig();
  if (customTools.mode === "native") return "system";
  if (toolCount && toolCount > 0 && customTools.enabled) {
    return "last";
  }
  return configured;
}

export function appendInstructions(
  ...parts: Array<string | undefined>
): string {
  return parts
    .filter((part): part is string => !!part && part.trim().length > 0)
    .join("\n\n");
}

export interface InvalidField {
  message: string;
  param: string;
  code: string;
}

export function invalidModelOrEffort(
  model: unknown,
  effort: unknown,
  effortParam: "reasoning_effort" | "reasoning.effort",
): InvalidField | null {
  if (model !== undefined && model !== null) {
    const cfg = getServerConfig();
    const extras = effectiveExtras(
      cfg.allowedModels,
      cfg.extraModels,
      getReasoningConfig().autoVariants,
    );
    const allowed = advertisedModelIds(cfg.allowedModels, extras);
    const normalized = typeof model === "string" ? normalizeModelId(model) : "";
    const canonical = canonicalModelId(normalized);
    const listed =
      typeof model === "string" &&
      (isModelAllowed(normalized, allowed) ||
        isModelAllowed(canonical, allowed));
    if (!listed) {
      return {
        message: `Unknown model '${String(model)}'. Allowed models: ${allowed.join(", ")}`,
        param: "model",
        code: "model_not_found",
      };
    }
  }
  if (!isValidReasoningEffort(effort)) {
    return {
      message: `Invalid ${effortParam} '${String(effort)}'. Allowed: none, minimal, low, medium, high, xhigh, default`,
      param: effortParam,
      code: "invalid_reasoning_effort",
    };
  }
  return null;
}

export function resolveRequestTier(
  model: unknown,
  effort: unknown,
): {
  name: string;
  tier: LumoModelTier;
  enableReasoning: boolean;
  surfaceThinking: boolean;
} {
  const serverConfig = getServerConfig();
  const reasoningConfig = getReasoningConfig();
  const resolved = resolveModel(
    model,
    serverConfig.allowedModels,
    effectiveExtras(
      serverConfig.allowedModels,
      serverConfig.extraModels,
      reasoningConfig.autoVariants,
    ),
    serverConfig.defaultModelTier,
  );
  const tier = resolved?.tier ?? serverConfig.defaultModelTier;
  return {
    name:
      typeof model === "string" && model ? model : serverConfig.apiModelName,
    tier,
    enableReasoning: resolveReasoning(
      typeof effort === "string" ? effort : undefined,
      reasoningConfig.default === "high",
      tier,
      resolved?.reasoning,
      resolved?.pinned,
    ),
    surfaceThinking: reasoningConfig.surfaceThinking,
  };
}

export type PreparedTools = {
  tools?: OpenAITool[];
  instructions: string;
  injectInto: "first" | "last" | "system";
  /** Native mode: tools converted for the request tools array. */
  clientTools?: FunctionTool[];
};

/** Pinned into every native-mode request so long histories don't tempt the
 * model back into emitting tool calls as text. */
const NATIVE_TOOL_PIN_INSTRUCTION =
  "When you need a tool, ALWAYS use the native function-calling mechanism (the provided tool schemas). NEVER emit tool calls as JSON text or code fences.";

/** Terse-mode instruction.
 *
 * "no-system": only when the client sends NO system prompt (conflicting
 * verbosity rules cause friction).
 * "always": append even under client system prompts.
 *
 * Suppressed in JSON mode: brevity advice could nudge the model toward
 * dropping required fields. */
export function terseInstruction(
  hasClientSystem: boolean,
  jsonMode: boolean,
): string | undefined {
  const config = getTerseConfig();
  if (!config.enabled || jsonMode) return undefined;
  if (hasClientSystem && config.appliesTo === "no-system") return undefined;
  const prompt = config.prompt.trim();
  return prompt.length > 0 ? prompt : undefined;
}

/** Append the server-executed skill tool schemas to a native-mode prepared
 * request. Gating (getSkillsConfig): enabled only — when a catalogue
 * exists, every native-mode request with tools[] gets the skill family
 * (the old intent heuristic starved skill-driven research; same call as
 * web search). Nothing
 * is injected into the instructions: the schemas ARE the protocol.
 *
 * Prepared mid-pipeline by the routes AFTER tryPrepareTools so it can also
 * fire on client-less requests (the nativeMode gate above requires client
 * tools; skills must stay native without them). */
export function augmentWithSkillTools(
  prepared: PreparedTools,
  /** The live skill runtime; its sync inventory feeds the catalogue. */
  runtime: import("../skills/runtime.js").SkillRuntime | undefined,
  instructions?: string,
): PreparedTools {
  const config = getSkillsConfig();
  if (!config.enabled || !runtime) return prepared;
  // Skills ride the native path only — in legacy mode there is no
  // structured channel for them and injecting text would poison history.
  if (getCustomToolsConfig().mode !== "native") return prepared;
  const skills = runtime.sync.listSkills();
  const catalogue = formatSkillCatalogue(skills);
  // No catalogue (nothing enabled / nothing synced): offer nothing — the
  // tools would only produce "unknown skill" errors.
  if (!catalogue) return prepared;
  const skillTools = skillFunctionTools();
  return {
    ...prepared,
    clientTools: [...(prepared.clientTools ?? []), ...skillTools],
    // Upstream helper.ts: the catalogue travels in the system turn (inside
    // the encrypted channel); skill names never appear in the schemas.
    // Base = prepared.instructions (the caller's `instructions` param is the
    // RAW system prompt, not the prepared one — using it here dropped the
    // prepared base when both existed).
    instructions: [prepared.instructions, catalogue]
      .filter(Boolean)
      .join("\n\n"),
    // Keep request.tools clean: the client never sees server-executed tools.
  };
}

export function prepareToolsAndInstructions(
  toolsRaw: OpenAITool[] | undefined,
  rawChoice: unknown,
  clientInstructions?: string,
  extraInstructions?: string,
  compact = false,
): PreparedTools {
  const choice = parseToolChoice(rawChoice);
  const tools = normalizeClientTools(toolsRaw);
  const effective = toolsForChoice(tools, choice);
  const nativeMode = getCustomToolsConfig().mode === "native";

  if (nativeMode && effective && effective.length > 0) {
    // Structured tools ride the request; injected text is the client/system
    // instructions plus native-mode module prompts, never the legacy
    // JSON-in-text protocol boilerplate.
    const codeModeHint =
      getCustomToolsConfig().codeModeHint !== false &&
      hasCodeModeExecutor(effective)
        ? CODE_MODE_HINT_INSTRUCTION
        : undefined;
    const terse = terseInstruction(
      Boolean(clientInstructions),
      Boolean(extraInstructions),
    );
    return {
      tools: effective,
      instructions: appendInstructions(
        clientInstructions,
        buildNativeModuleInstructions(),
        codeModeHint,
        terse,
        NATIVE_TOOL_PIN_INSTRUCTION,
        extraInstructions,
      ),
      injectInto: resolveInjectInto(0),
      clientTools: effective.map((tool) => ({
        type: "function",
        function: {
          name: tool.function.name,
          description: tool.function.description ?? "",
          parameters: tool.function.parameters as
            Record<string, unknown> | undefined,
        },
      })),
    };
  }

  // Legacy/no-tools path: terse rides the same gating (no client system
  // prompt → append; JSON mode suppressed via extraInstructions).
  const terse = terseInstruction(
    Boolean(clientInstructions),
    Boolean(extraInstructions),
  );
  return {
    tools: effective,
    instructions: appendInstructions(
      buildInstructions(effective, clientInstructions, { compact }),
      terse,
      toolChoiceInstruction(choice),
      extraInstructions,
    ),
    injectInto: resolveInjectInto(effective?.length),
  };
}

export function tryPrepareTools(
  tools: OpenAITool[] | undefined,
  rawChoice: unknown,
  clientInstructions?: string,
  extraInstructions?: string,
  compact = false,
): { ok: true; prepared: PreparedTools } | { ok: false; message: string } {
  try {
    return {
      ok: true,
      prepared: prepareToolsAndInstructions(
        tools,
        rawChoice,
        clientInstructions,
        extraInstructions,
        compact,
      ),
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "Invalid tool_choice",
    };
  }
}

/** Title generation is a second Lumo call. Only worth it when we sync to Proton. */
export function shouldRequestTitle(
  deps: EndpointDependencies,
  conversationId: ConversationId | undefined,
): boolean {
  if (!conversationId || !deps.syncInitialized) {
    return false;
  }
  return (
    deps.conversationStore?.get(conversationId)?.title === "New Conversation"
  );
}

export function persistInboundTurns(
  deps: EndpointDependencies,
  conversationId: ConversationId | undefined,
  turns: Turn[],
): void {
  if (conversationId && deps.conversationStore && turns.length > 0) {
    deps.conversationStore.appendMessages(conversationId, turns);
    logger.debug(
      { conversationId, messageCount: turns.length },
      "Persisted conversation messages",
    );
    return;
  }
  if (!conversationId) {
    getMetrics()?.messagesTotal.inc({ role: "user" });
  }
}

export function isDebugLogging(): boolean {
  const debug = (logger as { isLevelEnabled?: (level: string) => boolean })
    .isLevelEnabled;
  return typeof debug === "function" && debug.call(logger, "debug");
}
