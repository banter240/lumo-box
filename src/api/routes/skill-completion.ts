/**
 * Server-executed skill tool loop shared by both OpenAI routes.
 *
 * Wraps runCompletionAndPersist: while Lumo emits skill-family tool calls
 * (skill_list/skill_run — server-executed, never forwarded to the client),
 * execute them through the SkillCache + bash policy and re-run the
 * completion with ToolCall/ToolResult turns appended (the native wire
 * roles the official client uses — no text flattening, no history
 * poisoning).
 *
 * Guarantees:
 * - No instructions are injected for skills; the schemas ride clientTools.
 * - Skill calls are filtered OUT of the returned result's clientToolCalls so
 *   routes never emit them as function_call items for the client to answer.
 * - Re-enqueues per conversation lane (never nests inside a queue slot).
 * - Rounds are capped; a cap breach stops the loop and leaves remaining
 *   skill calls to be reported by the caller's normal error paths.
 * - Turns accumulate in place; conversation persistence of the intermediate
 *   round trips happen through runCompletionAndPersist's normal assistant
 *   persist, which is skipped when only skill calls were emitted (the model
 *   produced no message text worth keeping — the official client behaves
 *   the same for tool-call-only replies).
 */

import { logger } from "../../app/logger.js";
import { getSkillsConfig } from "../../app/config.js";
import { createHash } from "node:crypto";
import type { FunctionTool } from "../../proton/chat-completions-body.js";
import { isSkillTool } from "../../skills/skill-tools.js";
import {
  runSkillCalls,
  turnsContainCallId,
  DEFAULT_MAX_SKILL_ROUNDS,
} from "../tools/skill-loop.js";
import { getSkillRuntime } from "../../skills/runtime.js";
import type { ChatResult, Turn } from "../../lumo-client/index.js";
import type { RequestContext } from "./shared.js";
import type { EndpointDependencies } from "../types.js";
import type { ConversationId } from "../../conversations/types.js";
import { runCompletionAndPersist } from "./shared.js";

export interface SkillCompletionOptions {
  instructions?: string;
  injectInstructionsInto?: "first" | "last" | "system";
  modelTier: import("../../lumo-client/types.js").LumoModelTier;
  enableReasoning: boolean;
  onReasoning?: (content: string) => void;
  clientTools?: FunctionTool[];
  /** Threaded into approval payloads. Also feeds
   * per-conversation budget calibration. Null = stateless request. */
  conversationId: string | null;
  /** Per-request project (x-lumo-project): new conversations land in the
   * project's space instead of the default one. */
  projectName?: string;
  /** Live text streaming for intermediate rounds (final round streams via
   * the processor callback as usual; null on non-streaming requests). */
  streamText?: ((chunk: string) => void) | null;
  /** Aborts the upstream generation when the requesting client disconnects
   * (ESC/stop). Threads to every completion round in this loop. */
  signal?: AbortSignal;
  /** The client compacted its own history on this request (not a rewind). */
  clientCompacted?: boolean;
}

export interface SkillCompletionResult extends ChatResult {
  /** Client tool calls remaining after skill calls were executed. */
  clientToolCalls: ChatResult["clientToolCalls"];
}

export async function runSkillCompletionLoop(
  deps: EndpointDependencies,
  ctx: RequestContext,
  conversationId: ConversationId | undefined,
  initialTurns: Turn[],
  processor: {
    onChunk: (c: string) => void;
    finalize(): void;
    toolCallsEmitted: import("../types.js").OpenAIToolCall[];
  },
  options: SkillCompletionOptions,
): Promise<SkillCompletionResult> {
  const config = getSkillsConfig();
  const runtime = config.enabled ? getSkillRuntimeForDeps(deps) : undefined;
  const hasSkillTools = options.clientTools?.some((t) =>
    isSkillTool(t.function.name),
  );
  if (!config.enabled || !hasSkillTools || !runtime) {
    // Plain single-shot: the exact pre-skill behavior, byte for byte.
    const result = await runCompletionAndPersist(
      deps,
      ctx,
      conversationId,
      initialTurns,
      processor,
      options,
    );
    return { ...result, clientToolCalls: result.clientToolCalls };
  }

  let turns = initialTurns;
  let result: ChatResult | undefined;
  const maxRounds = DEFAULT_MAX_SKILL_ROUNDS;
  // Client tool calls must survive intermediate rounds: a round may ask for
  // BOTH a server-executed skill and a client tool; the loop continues over
  // the skill part while the client part accumulates here and is unioned
  // into the final result (dropping it would silently lose client calls).
  const clientCallsAccum: NonNullable<ChatResult["clientToolCalls"]> = [];

  for (let round = 0; ; round++) {
    // Intermediate rounds must neither stream nor accumulate text (their
    // "answer" is just a tool call, and a double-emit would show intermediate
    // content before the final round). The FINAL round is unknown until its
    // result is inspected, so every round runs with a silent collector
    // processor; when a round turns out final, the collector's text is
    // replayed into the real processor once, in order.
    let collected = "";
    const roundProcessor =
      round === 0
        ? processor
        : {
            ...processor,
            onChunk: (chunk: string) => {
              collected += chunk;
            },
          };
    result = await runCompletionAndPersist(
      deps,
      ctx,
      conversationId,
      turns,
      roundProcessor,
      // Only the inbound client view carries the client-compaction signal;
      // later skill rounds are box-built appends.
      { ...options, clientCompacted: round === 0 && options.clientCompacted },
    );

    const calls = result.clientToolCalls ?? [];
    const skillCalls = calls.filter(
      (c) => isSkillTool(c.name) && !turnsContainCallId(turns, callIdFor(c)),
    );
    const forClient = calls.filter((c) => !isSkillTool(c.name));
    clientCallsAccum.push(...forClient);
    if (skillCalls.length === 0 || round >= maxRounds) {
      if (round >= maxRounds && skillCalls.length > 0) {
        logger.warn(
          { rounds: maxRounds, pending: skillCalls.length },
          "skill-loop: round cap reached; dropping pending skill calls (never surfaced to the client)",
        );
      }
      if (round > 0 && collected) {
        // Final round after skill work: replay its text through the real
        // processor exactly once so routes stream/accumulate it like a
        // single-shot answer. finalize() flushes the detector's keep-tail
        // (partial-header hold-back) — without it the last ~64 chars of
        // the replayed text never reach the client.
        processor.onChunk(collected);
        processor.finalize();
      }
      return {
        ...result,
        clientToolCalls:
          clientCallsAccum.length > 0 ? clientCallsAccum : undefined,
      };
    }

    const followUps = await runSkillCalls(
      {
        laneId: conversationId,
        runtime,
        account: runtime.account,
        conversationId: options.conversationId,
        // Desktop ThinkingPath parity (ThinkingPath.tsx getToolCallLabel):
        // surface skill activity as reasoning deltas so hosts that render
        // the thinking channel show "Loading skill '<name>'… / Loaded
        // skill '<name>'" live, instead of the loop eating the calls
        // invisibly. Non-streaming clients just see the reasoning appended
        // to the result's thinking text.
        onActivity: (label) => options.onReasoning?.(`[${label}]\n`),
      },
      skillCalls.map((c) => ({
        name: c.name,
        arguments: c.arguments,
        callId: callIdFor(c),
      })),
    );
    turns = [...turns, ...followUps];
  }
}

/**
 * Deterministic dedup id for one skill call: name + normalized arguments.
 * Minted ids from generateCallId() are random per invocation and thus useless
 * for dedup (two identical skill_list calls would never match), so the loop
 * derives a stable id instead. These ids never travel upstream — they only
 * key the loop's own turns, and the wire replays them in the ToolCall frame
 * as real ids would be (upstream parity pins non-synthetic ids into the
 * frame; a deterministic-but-unique id is indistinguishable there).
 */
const callIdFor = (call: { name: string; arguments: unknown }): string => {
  const args =
    typeof call.arguments === "string"
      ? call.arguments
      : JSON.stringify(call.arguments ?? {});
  const hex = createHash("sha256")
    .update(`${call.name}\u0000${args}`)
    .digest("hex")
    .slice(0, 24);
  return `${call.name}__${hex}`;
};

/** Resolve the skill runtime from the request dependencies (may be undefined). */
function getSkillRuntimeForDeps(deps: EndpointDependencies) {
  return deps.skillRuntime;
}
