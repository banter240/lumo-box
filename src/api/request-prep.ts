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
import {
  DESKTOP_ALIASED_FROM,
  DESKTOP_ALIAS_PAIRS,
  desktopAliasPairs,
  desktopAliasedFrom,
} from "./tools/desktop-tool-alias.js";
import {
  NEW_CONVERSATION_TITLE,
  type ConversationId,
} from "../conversations/types.js";
import type {
  ConversationStore,
  FallbackStore,
} from "../conversations/index.js";
import type { MessageForStore as MessageForStoreView } from "../conversations/types.js";
import {
  CODE_MODE_EXECUTOR_DESCRIPTION_ADDON,
  CODE_MODE_HINT_INSTRUCTION,
  enrichCodeModeExecutorDescriptions,
  hasCodeModeExecutor,
} from "./tools/code-mode-hint.js";
import { getTerseConfig } from "../app/config.js";
import {
  diagnoseContinuation,
  logContinuationDiagnosis,
  healContinuation,
} from "../conversations/history-heal.js";
import {
  classifyClientHistoryChange,
  noteClientCompactionState,
} from "../lumo-client/client-compaction.js";
import { isCompactionSummaryRequest } from "../lumo-client/compaction-formats.js";
import {
  dropCompactionCheckpoint,
  dropPriorCompactionSummary,
  markPendingAdvancedCompaction,
} from "../lumo-client/compaction-checkpoint.js";
import type { EndpointDependencies, OpenAITool } from "./types.js";
import type { Turn } from "../lumo-client/index.js";
import {
  skillFunctionTools,
  formatSkillCatalogue,
} from "../skills/skill-tools.js";
import type { SkillRuntime } from "../skills/runtime.js";
import { errorMessage } from "../app/errors.js";
import { resolveClientSession, type ClientSession } from "./client-session.js";
import { BoundedMap } from "../app/bounded-map.js";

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

/**
 * Resolve the conversation a request belongs to, the way the web client
 * implies one per chat: explicit sources first, then the opening user
 * message, whose identity defines the session. Order:
 *
 * 1. `user` field (legacy deriveIdFromUser path, e.g. Home Assistant)
 * 2. `x-lumo-conversation` header value (agent clients like OpenCode that
 *    cannot stamp the body but can send headers)
 * 3. The FIRST user message of the history: an agent session starts with
 *    a distinct opening prompt, so hashing it yields one stable
 *    conversation per session — a session resumed after compaction keeps
 *    the same id because agents retain the opening prompt in the
 *    compacted history.
 *
 * Returning undefined keeps the stateless path (no persistence, no
 * title): only when even a user message is absent (pure continuation
 * requests must not synthesize a new conversation).
 */
export function resolveConversationId(
  user: string | undefined,
  headerConversation: string | undefined,
  firstUserMessage: string | undefined,
): ConversationId | undefined {
  const fromUserField = conversationIdFromUserField(user);
  if (fromUserField) return fromUserField;

  if (headerConversation && headerConversation.trim()) {
    return conversationIdFromClient(headerConversation.trim());
  }

  if (firstUserMessage && firstUserMessage.trim()) {
    // Prefix only: agent-side compaction may drop the full first message,
    // but the opening characters of the session's first prompt are the
    // most stable anchor available. (Header support remains the
    // reliable route for agents that can set one.)
    return conversationIdFromClient(firstUserMessage.slice(0, 256));
  }
  return undefined;
}

/**
 * Detect OpenCode's internal title-summarize request (small_model): its
 * only user message is OpenCode's own title prompt template
 * ("Here is the first message of the conversation … Reply with only the
 * title."). Left alone, resolveConversationId hashes that prompt into its
 * own conversation id — creating a second, junk "New Conversation" chat in
 * Proton for every real session (the known 2-chats issue). These requests
 * must run stateless: the completion still answers OpenCode (it uses the
 * text for its local chat title), but nothing is persisted or pushed.
 */
export function isAgentInternalTitleRequest(
  firstUserContent: string | undefined,
): boolean {
  if (!firstUserContent) return false;
  return (
    firstUserContent.includes(
      "Here is the first message of the conversation",
    ) && firstUserContent.includes("Reply with only the title")
  );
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
      message: `Invalid ${effortParam} '${String(effort)}'. Lumo supports only fast or thinking: send "none" (fast) or "high" (thinking), or "default" for the configured default. Clients that cannot send an effort can request a -thinking model instead.`,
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
 * "agentic": only when the client brings its own tools[] — agent traffic
 * (OpenCode, Lumo Code) where turn length burns the per-turn output cap;
 * human-facing clients (voice, chat integrations, scripts) never see it.
 *
 * Suppressed in JSON mode: brevity advice could nudge the model toward
 * dropping required fields.
 *
 * Dedupe: when the client's OWN system prompt already carries a brevity
 * rule (Lumo Code's /terse appends exactly that), the server's copy is
 * redundant — the same instruction twice in one system turn wastes
 * tokens and can double-weight the constraint. Pass the raw client
 * system text to let this skip; without it, behavior is unchanged. */
const CLIENT_BREVITY_RE =
  /\b(?:concise|conciseness|concisely|brevity|terse|tersely)\b|\bbrief(?:ly)?\s+(?:repl(?:y|ies)|answ(?:er|ers)|response[s]?)\b|\b(?:repl(?:y|ies)|answ(?:er|ers)|response[s]?)\s+brief(?:ly)?\b|\b(?:be\s+|stay\s+|style:\s*)brief\b|keep\s+(?:repl(?:y|ies)|answ(?:er|ers)|it|the\s+answer|response[s]?)\s+(?:short|brief)\b/i;

export function terseInstruction(
  hasClientSystem: boolean,
  jsonMode: boolean,
  hasClientTools = false,
  clientSystemText?: string,
): string | undefined {
  const config = getTerseConfig();
  if (!config.enabled || jsonMode) return undefined;
  if (hasClientSystem && config.appliesTo === "no-system") return undefined;
  if (config.appliesTo === "agentic" && !hasClientTools) return undefined;
  if (
    clientSystemText !== undefined &&
    CLIENT_BREVITY_RE.test(clientSystemText)
  ) {
    return undefined;
  }
  const prompt = config.prompt.trim();
  return prompt.length > 0 ? prompt : undefined;
}

/** Append the server-executed skill tool schemas to a native-mode prepared
 * request. Gating (getSkillsConfig): enabled only — when a catalogue
 * exists, every native-mode request with tools[] gets the skill family
 * (an intent heuristic starves skill-driven research; same call as web
 * search). Nothing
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
    // Schema-channel code-mode enrichment (cf. the instruction hint below):
    // the enumeration contract rides the execute tool's OWN description —
    // the channel the desktop goldstandard uses for its tool catalogs
    // (connectors.ts carries the deferred-tool catalog inside the
    // tool_search__search_tools description). Mechanical wording only, no
    // claims about session composition.
    const effectiveFinal =
      hasCodeModeExecutor(effective) &&
      getCustomToolsConfig().codeModeExecutorDescription !== false
        ? enrichCodeModeExecutorDescriptions(effective)
        : effective;
    // Structured tools ride the request; injected text is the client/system
    // instructions plus native-mode module prompts, never the legacy
    // JSON-in-text protocol boilerplate.
    const codeModeHint =
      getCustomToolsConfig().codeModeHint !== false &&
      hasCodeModeExecutor(effective)
        ? CODE_MODE_HINT_INSTRUCTION
        : undefined;
    // Desktop parity switch: the desktop app sends the system prompt
    // unmodified. toolPin=false drops the native-function-calling pin on top
    // of that (customTools.native.toolPin=false, default true).
    const toolPin =
      getCustomToolsConfig().native?.toolPin === false
        ? undefined
        : NATIVE_TOOL_PIN_INSTRUCTION;
    const terse = terseInstruction(
      Boolean(clientInstructions),
      Boolean(extraInstructions),
      effective.length > 0,
      clientInstructions,
    );
    return {
      tools: effectiveFinal,
      instructions: appendInstructions(
        clientInstructions,
        buildNativeModuleInstructions(),
        codeModeHint,
        terse,
        toolPin,
        extraInstructions,
      ),
      injectInto: resolveInjectInto(0),
      clientTools: effectiveFinal.map((tool) => ({
        type: "function",
        function: {
          name: tool.function.name,
          description: tool.function.description ?? "",
          parameters: tool.function.parameters as
            Record<string, unknown> | undefined,
          // Provenance for the desktop alias reverse map (desktop-tool-alias.ts):
          // survives the rebuild so reverse-map building can tell a renamed
          // tool from a client tool that genuinely bears a desktop wire name.
          ...(desktopAliasedFrom(tool) !== undefined
            ? {
                [DESKTOP_ALIASED_FROM]: desktopAliasedFrom(tool),
                [DESKTOP_ALIAS_PAIRS]: desktopAliasPairs(tool),
              }
            : {}),
        },
      })),
    };
  }

  // Legacy/no-tools path: terse rides the same gating (no client system
  // prompt → append; JSON mode suppressed via extraInstructions). Agentic
  // mode never fires here — this path means the client brought no tools.
  const terse = terseInstruction(
    Boolean(clientInstructions),
    Boolean(extraInstructions),
    false,
    clientInstructions,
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
      message: errorMessage(error, "Invalid tool_choice"),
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
    deps.conversationStore?.get(conversationId)?.title ===
    NEW_CONVERSATION_TITLE
  );
}

/** Project-space routing: the agent client may stamp a per-request project
 * name (`x-lumo-project` header; OpenCode can set provider headers per
 * project via opencode.json, which is cwd-isomorphic). Undefined falls
 * back to the configured default space. Sanitized like titles: trimmed,
 * bounded, non-empty required. */
export function resolveProjectName(
  headerProject: string | undefined,
): string | undefined {
  if (typeof headerProject !== "string") return undefined;
  const trimmed = headerProject.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, 100);
}

/**
 * Shared conversation resolution for the OpenAI-compatible routes.
 *
 * Resolves the conversation id from an explicit id (header sources win) or,
 * for conversation-less agent sessions, from the session's opening user
 * prompt (see resolveConversationId). Agent-internal title-summarize
 * requests are detected and answered stateless: they carry the agent's own
 * title prompt as the only user message and must not spawn a second junk
 * conversation.
 */
export function resolveRouteConversation(
  userField: string | undefined,
  req: { headers: Record<string, unknown> },
  firstUserContent: string | undefined,
  explicit: ConversationId | undefined = undefined,
): ConversationId | undefined {
  const conversationId =
    explicit ??
    (() => {
      const headerConversation =
        typeof req.headers["x-lumo-conversation"] === "string"
          ? (req.headers["x-lumo-conversation"] as string)
          : undefined;
      return resolveConversationId(
        userField,
        headerConversation,
        firstUserContent,
      );
    })();
  if (conversationId && isAgentInternalTitleRequest(firstUserContent)) {
    return undefined; // agent-internal title request: stateless
  }
  const clientSession = resolveClientSession(req);
  logClientSession(conversationId, clientSession);
  return conversationId;
}

const loggedClientSeen = new BoundedMap<string, string>(2_000);

/** One info line per conversation and client session, so every later log
 * referencing the conversation id can be traced back to the client session
 * (and not repeated on every request of that session). */
function logClientSession(
  conversationId: ConversationId | undefined,
  clientSession: ClientSession,
): void {
  if (!conversationId) return;
  if (!clientSession.harness && !clientSession.sessionId) return;
  const key = `${clientSession.harness ?? ""}:${clientSession.sessionId ?? ""}`;
  if (loggedClientSeen.get(conversationId) === key) return;
  loggedClientSeen.set(conversationId, key);
  logger.info(
    { conversationId, ...clientSession },
    "Client session mapped to conversation",
  );
}

/** Conversation persistence store for a request: the global default, or
 * the per-project view when the request carries x-lumo-project. Existing
 * conversations keep their original space either way (their spaceId is
 * stored on the conversation); the project only places NEW ones. */
export function storeForRequest(
  deps: EndpointDependencies,
  projectName: string | undefined,
): ConversationStore | FallbackStore | undefined {
  const store = deps.conversationStore;
  if (!projectName || !store) return store;
  if (typeof (store as ConversationStore).forProject === "function") {
    return (store as ConversationStore).forProject(projectName);
  }
  return store;
}

export type PersistedInboundTurns = {
  /** Turns to forward upstream (always the incoming client view). */
  turns: Turn[];
  /** True only when the client compacted its own history (rewound handles
   * are not compaction). Drives box-side advanced compaction. */
  clientCompacted: boolean;
};

export function persistInboundTurns(
  deps: EndpointDependencies,
  conversationId: ConversationId | undefined,
  turns: Turn[],
  projectName?: string,
): PersistedInboundTurns {
  const store = storeForRequest(deps, projectName);
  // A compaction-summary request is an agent-internal helper call (like title
  // generation): the client replaces its history afterwards and never replays
  // this prompt or its reply. Recording either would poison the store.
  if (conversationId && isCompactionSummaryRequest(turns)) {
    return { turns, clientCompacted: false };
  }
  if (conversationId && store && turns.length > 0) {
    // Stage A (always on): classify the client history against the store.
    // Stage B only classifies the divergence (logs/metrics) — the outbound
    // turns stay the client view (wire continuity).
    const outbound = turns;
    let clientCompacted = false;
    try {
      const stored = store.getMessages(conversationId);
      const messageView: MessageForStoreView[] = turns.map((t) => ({
        role: t.role as MessageForStoreView["role"],
        content: t.content,
      }));
      // Client compacted its own history (cleared tool results / summary
      // turn) or rewound it: replace the stored view instead of appending
      // another full copy — otherwise the store grows monotonically while
      // the client stubs, and diagnostics keep refusing the client's valid
      // view. A rewind is not a compaction, so it never triggers box-side
      // summary compaction.
      const change = classifyClientHistoryChange(conversationId, turns);
      clientCompacted = change === "compaction";
      if (change !== "none") {
        // A fresh client compaction or rewind starts a new history era: the
        // box's old summary describes turns that are gone or rewritten.
        dropCompactionCheckpoint(conversationId);
      }
      if (change === "rewind") {
        // A rewind discarded the summarized turns for good; a compaction's
        // prior summary still holds history the client dropped from the wire
        // and must ride into the next fold.
        dropPriorCompactionSummary(conversationId);
      }
      if (change === "compaction") {
        // The summary helper call itself carries only the bare checkpoint;
        // the resumed history in the following requests is what the box
        // folds, so the pending marker outlives this request.
        markPendingAdvancedCompaction(conversationId);
      }
      if (change !== "none" && typeof store.delete === "function") {
        store.delete(conversationId);
        logger.info(
          { conversationId, messageCount: turns.length, change },
          change === "rewind"
            ? "Client-side rewind detected — store reset to client view; client view forwarded as-is"
            : "Client-side compaction detected — store reset to client view; client view forwarded as-is",
        );
      } else {
        const diagnosis = diagnoseContinuation(messageView, stored);
        logContinuationDiagnosis(conversationId, diagnosis);
        if (!diagnosis.valid) healContinuation(messageView, stored);
      }
    } catch (error) {
      // Diagnosis is observational — never fail the request on it.
      logger.debug(
        { conversationId, error },
        "[history-heal] diagnosis skipped (store read failed)",
      );
    }

    store.appendMessages(conversationId, turns);
    noteClientCompactionState(conversationId, turns);
    logger.debug(
      { conversationId, messageCount: turns.length, projectName },
      "Persisted conversation messages",
    );
    // NOTE: "stub-normalized" and "store-ahead-forwarded" only classify the
    // divergence (logs/metrics) — the returned turns are always the incoming
    // client view (wire continuity).
    return { turns: outbound, clientCompacted };
  }
  if (!conversationId) {
    getMetrics()?.messagesTotal.inc({ role: "user" });
  }
  return { turns, clientCompacted: false };
}

export function isDebugLogging(): boolean {
  const debug = (logger as { isLevelEnabled?: (level: string) => boolean })
    .isLevelEnabled;
  return typeof debug === "function" && debug.call(logger, "debug");
}
