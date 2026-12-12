/**
 * Server-side skill tool loop for the OpenAI routes.
 *
 * The native customTools round-trip is closed by the CLIENT: tool_calls go
 * out as `function_call` items, the client executes, the next request
 * carries the outputs. Skill tools are different — lumo-box executes them
 * itself, so this module closes THAT loop server-side:
 *
 *   run completion → skill-family calls in result.clientToolCalls
 *     → executeSkillTool() each (through the SkillCache + bash policy)
 *     → append ToolCall/ToolResult turns (native wire roles, no history
 *       text leakage — the same channel the official client uses)
 *     → re-enqueue the completion (serialized per conversation, NOT nested
 *       inside the queue slot, matching runCompletionAndPersist's lane).
 *
 * Calls for tools the CLIENT sent pass through untouched and are returned
 * to the caller for the normal function_call emission. Max rounds caps
 * runaway chains; on error the failure text becomes the tool_result (the
 * loop continues so the model can react), except for queue/misconfig
 * errors where re-calling would certainly repeat it.
 */

import { logger } from "../../app/logger.js";
import { getSkillsConfig } from "../../app/config.js";
import { getMetrics } from "../../app/metrics.js";
import type { Turn } from "../../lumo-client/index.js";
import type { ChatResult } from "../../lumo-client/index.js";
import type { ConversationId } from "../../conversations/types.js";
import { Role } from "@lumo/types-api.js";
import {
  isSkillTool,
  executeSkillTool,
  skillResultTurns,
} from "../../skills/skill-tools.js";
import type { SkillRuntime } from "../../skills/runtime.js";
import { isSyntheticCallId } from "./call-id.js";

/** Skill tool calls parsed out of a ChatResult's native clientToolCalls. */
export interface PendingSkillCall {
  name: string;
  arguments: unknown;
  /** Stable id for dedup across the loop (generated when Lumo didn't issue one). */
  callId: string;
}

/**
 * Detect Proton's cloud-native `skill` tool (the mobile composer picker
 * contract, docs/mobile-skills-bridge.md: arguments {revision, id, text}).
 * It reaches us over the client-tool channel ONLY because the cloud emits it
 * unprompted; on a headless host there is no native picker to answer it, and
 * letting it flow to the agent host surfaces as bogus
 * "Unable to load skill deep-research" errors (observed on slot-3040).
 * Returning a structured error makes the cloud fall back to our advertised
 * use_skill family within the same loop — the correct headless behavior.
 */
function isCloudNativePickerCall(call: {
  name: string;
  arguments: unknown;
}): boolean {
  if (call.name !== "skill") return false;
  if (typeof call.arguments !== "object" || call.arguments === null) {
    // `{}` / malformed: the picker contract always carries an object.
    return true;
  }
  const args = call.arguments as Record<string, unknown>;
  const hasPickerShape = "revision" in args || "text" in args;
  // The host loader's shape is a string id WITHOUT revision/text. Anything
  // carrying revision or text is definitively the cloud picker contract.
  // An EMPTY id string is host-shape too — but a picker-style probe that
  // must bounce (isEmptyIdSkillCall), so exclude it here to keep the two
  // declines distinct: picker → use_skill fallback, empty id → id retry.
  const isEmptyId =
    "id" in args &&
    typeof args.id === "string" &&
    (args.id as string).trim() === "";
  if (isEmptyId && !hasPickerShape) return false;
  return hasPickerShape || !("id" in args);
}

/**
 * Detect a host-legit `skill` call whose id is present but empty — the
 * model's picker-style first attempt (call `skill`, let the picker fill
 * the id). Forwarding it to the agent host only produces "Unable to load
 * skill ''" and a wasted cloud roundtrip before the model retries with
 * the real id (observed on slot-3040: ->Skill "" then ->Skill "memory").
 */
function isEmptyIdSkillCall(call: {
  name: string;
  arguments: unknown;
}): boolean {
  if (call.name !== "skill") return false;
  if (typeof call.arguments !== "object" || call.arguments === null) {
    return false; // malformed non-object shapes: isCloudNativePickerCall
  }
  const args = call.arguments as Record<string, unknown>;
  return "id" in args && typeof args.id === "string" && args.id.trim() === "";
}

/** Partition native-path tool calls into (for the client) and (execute here). */
export function partitionSkillCalls(
  calls: Array<{ name: string; arguments: unknown }> | undefined,
  generateCallId: (toolName: string) => string,
): { forClient: typeof calls; skill: PendingSkillCall[] } {
  if (!calls?.length) return { forClient: calls, skill: [] };
  const forClient = calls.filter(
    (c) =>
      !isSkillTool(c.name) &&
      !isCloudNativePickerCall(c) &&
      !isEmptyIdSkillCall(c),
  );
  // Cloud picker calls are intercepted server-side (declined); Proton skill
  // calls are executed here. Host-legit `skill` calls stay with the client.
  const skill = calls
    .filter(
      (c) =>
        isSkillTool(c.name) ||
        isCloudNativePickerCall(c) ||
        isEmptyIdSkillCall(c),
    )
    .map((c) => ({
      name: c.name,
      arguments: c.arguments,
      callId: generateCallId(c.name),
    }));
  return {
    forClient:
      forClient.length > 0
        ? forClient
        : calls.length === forClient.length
          ? calls
          : forClient.length === 0
            ? undefined
            : forClient,
    skill,
  };
}

export interface SkillLoopDeps {
  /** The queue-lane id (conversationId) — the loop RE-ENQUEUES, never nests. */
  laneId: ConversationId | undefined;
  runtime: SkillRuntime | undefined;
  /** Auth scope for the cache; null = unauthenticated, no execution. */
  account: () => string | null;
  /** Conversation id threaded into approval requests (desktop parity). */
  conversationId: string | null;
  maxRounds?: number;
  /** Live skill activity status (desktop ThinkingPath parity). Called with
   * human-readable labels like `Loading skill 'X'…` / `Loaded skill 'X'`;
   * implementers typically forward to the reasoning/thinking channel. */
  onActivity?: (label: string) => void;
}

/**
 * Run skill-family tool calls from `result` and return follow-up turns to
 * append before the next completion. Empty array = nothing to do.
 */
export async function runSkillCalls(
  deps: SkillLoopDeps,
  calls: PendingSkillCall[],
): Promise<Turn[]> {
  if (calls.length === 0) return [];
  const runtime = deps.runtime;
  if (!runtime) {
    // Runtime gone (disabled between request build and execution): answer
    // as a failed tool result rather than dropping the calls silently.
    return calls.flatMap((call) => {
      deps.onActivity?.(skillActivityLabel(call.name, call.arguments, false));
      deps.onActivity?.(skillActivityLabel(call.name, call.arguments, true));
      if (isCloudNativePickerCall(call)) {
        deps.onActivity?.(
          "Skill-Kanal nicht unterstützt — weiche auf use_skill aus",
        );
        return skillResultTurns(
          call.name,
          call.arguments,
          JSON.stringify({
            ok: false,
            error:
              'unsupported_skill_channel: this environment has no native skill picker; call use_skill with {"name": "<skill name>"} instead',
          }),
        );
      }
      if (isEmptyIdSkillCall(call)) {
        return skillResultTurns(
          call.name,
          call.arguments,
          JSON.stringify({
            ok: false,
            error:
              'missing_skill_id: call the skill tool with {"id": "<skill id>"}',
          }),
        );
      }
      return skillResultTurns(
        call.name,
        call.arguments,
        "Skill tools are unavailable on this server.",
      );
    });
  }
  const turns: Turn[] = [];
  for (const call of calls) {
    // Desktop ThinkingPath parity: announce start/completion of each skill
    // tool (labels mirror getToolCallLabel's use_skill family wording, with
    // the skill name when the arguments carry one). Fired before the
    // runtime/exec outcome is known — "loading" is true regardless of
    // whether the execution later succeeds.
    deps.onActivity?.(skillActivityLabel(call.name, call.arguments, false));
    // Cloud-native picker calls are DECLINED here (see
    // isCloudNativePickerCall): there is no mobile composer draft to insert
    // a handle into. The structured error tells the model to use the
    // advertised use_skill family instead — it complies within the same
    // loop (observed on slot-3040: fallback worked on the third round).
    if (isCloudNativePickerCall(call)) {
      const declined = JSON.stringify({
        ok: false,
        error:
          'unsupported_skill_channel: this environment has no native skill picker; call use_skill with {"name": "<skill name>"} instead',
      });
      logger.info(
        { tool: call.name },
        "skill-loop: declined cloud-native picker call (headless host)",
      );
      deps.onActivity?.(
        "Skill-Kanal nicht unterstützt — weiche auf use_skill aus",
      );
      turns.push(
        ...skillResultTurns(call.name, call.arguments, declined, call.callId),
      );
      continue;
    }
    // Empty-id host-shape call (picker-style first attempt): decline with a
    // targeted error so the model retries WITH the id in the same loop
    // instead of bouncing a doomed call through the agent host.
    if (isEmptyIdSkillCall(call)) {
      const declined = JSON.stringify({
        ok: false,
        error:
          'missing_skill_id: call the skill tool with {"id": "<skill id>"}',
      });
      logger.info(
        { tool: call.name },
        "skill-loop: declined empty-id skill call (picker-style first attempt)",
      );
      turns.push(
        ...skillResultTurns(call.name, call.arguments, declined, call.callId),
      );
      continue;
    }
    let result: string;
    try {
      result = await executeSkillTool(
        {
          sync: runtime.sync,
          cache: runtime.cache,
          registry: runtime.registry,
          account: deps.account,
          conversationId: deps.conversationId,
        },
        call.name,
        call.arguments,
      );
      getMetrics()?.lumoCompletionsTotal.inc({
        tier: "skill_tool",
        reasoning: "false",
      } as never);
    } catch (error) {
      result = `Skill tool failed: ${error instanceof Error ? error.message : String(error)}`;
      logger.warn(
        { tool: call.name, error: result },
        "skill-loop: execution error surfaced as tool result",
      );
    }
    deps.onActivity?.(skillActivityLabel(call.name, call.arguments, true));
    turns.push(
      ...skillResultTurns(call.name, call.arguments, result, call.callId),
    );
  }
  return turns;
}

/**
 * Human-readable activity label for one skill-family tool call — EXACT
 * desktop ThinkingPath wording (getToolCallLabel, ThinkingPath.tsx:
 * "Reading a skill…" / "Read a skill"), enriched with the skill name from
 * the arguments (the one thing the desktop app does not show). Emitted as
 * standalone packets (the caller wraps newlines) through the reasoning
 * channel — never a turn, never a tool event.
 */
function skillActivityLabel(
  toolName: string,
  args: unknown,
  done: boolean,
): string {
  let skill: string | undefined;
  if (typeof args === "object" && args !== null) {
    const v = (args as Record<string, unknown>).name;
    if (typeof v === "string" && v.length > 0) skill = v;
  }
  const nameSuffix = skill ? `: ${skill}` : "";
  if (toolName === "use_skill" || toolName === "skill") {
    return done ? `Read a skill${nameSuffix}` : `Reading a skill${nameSuffix}…`;
  }
  if (toolName === "read_skill_file") {
    return done
      ? `Read a skill file${nameSuffix}`
      : `Reading a skill file${nameSuffix}…`;
  }
  if (toolName === "execute_skill_script") {
    return done
      ? `Executed a skill script${nameSuffix}`
      : `Executing a skill script${nameSuffix}…`;
  }
  return done ? `Executed ${toolName}` : `Executing ${toolName}…`;
}

/** True when the turn list already carries this call id (loop dedup guard). */
export function turnsContainCallId(turns: Turn[], callId: string): boolean {
  if (isSyntheticCallId(callId)) return false; // minted ids never repeat upstream state
  return turns.some((t) => "id" in t && t.id === callId);
}

export const DEFAULT_MAX_SKILL_ROUNDS = 3;
