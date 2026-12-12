/**
 * Custom mock scenarios for lumo-box testing
 *
 * Unlike the upstream scenarios in proton-upstream/mocks/handlers.ts,
 * these are lumo-box-specific scenarios for features we built on top.
 */

import {
  Role,
  type Turn,
  type ProtonApiOptions,
} from "../lumo-client/types.js";
import { formatSSEMessage, delay, type ScenarioGenerator } from "./mock-api.js";
import { messageRole } from "../proton/chat-completions-body.js";

/** Raw v2 wire chunk (the scenarios speak v2 directly when the translator
 * has no legacy equivalent - e.g. delta.tool_calls frames). */
const v2chunkLike = (fields: Record<string, unknown>) =>
  `data: ${JSON.stringify({ object: "CompletionChunk", model: "lumo-mock", ...fields })}\n\n`;
import {
  getServerInstructionsConfig,
  getCustomToolsConfig,
} from "../app/config.js";

/** Extract turns from the mock request payload (unencrypted only).
 *  Supports the Lumo 2.0 chat/completions body (`messages`) and the legacy
 *  generation_request body (`Prompt.turns`). */
function getTurns(options: ProtonApiOptions): Turn[] {
  const body = options.data as {
    messages?: Array<{ role: Turn["role"]; content?: string }>;
    Prompt?: { turns?: Turn[] };
  };
  if (Array.isArray(body?.messages)) {
    return body.messages.map((m) => ({
      role: m.role,
      content: m.content,
    })) as Turn[];
  }
  return body?.Prompt?.turns ?? [];
}

/** Find the last turn with a given role. */
function lastTurnWithRole(turns: Turn[], role: Turn["role"]): Turn | undefined {
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role === role) return turns[i];
  }
}

export const customScenarios: Record<string, ScenarioGenerator> = {
  misroutedToolCall: async function* (options) {
    // Simulates a "misrouted" tool call: Lumo routes a custom (client-defined) tool
    // through its native pipeline instead of outputting it as text. Always fails server-side.
    // Based on real logs: concatenated retried tool calls, error results, then fallback text.
    //
    // Phase detection is turn-based:
    //   Bounce:   last user turn contains the bounce instruction ("built-in tool system")
    //   Follow-up: turns contain an assistant turn (multi-turn) or more than 1 turn
    //   Misrouted: everything else (simple first user message)

    const turns = getTurns(options);
    const lastUserTurn = lastTurnWithRole(turns, Role.User);
    const bounceText = getServerInstructionsConfig().forToolBounce;
    const isBounce = !!lastUserTurn?.content?.includes(bounceText.trim());
    const hasAssistantTurn = turns.some((t) => t.role === Role.Assistant);

    if (isBounce) {
      // Bounce response: output the tool call as JSON text (what Lumo should have done)
      // Include the prefix so the tool call matches what we instructed Lumo to output
      yield formatSSEMessage({ type: "ingesting", target: "message" });
      await delay(200);
      const prefix = getCustomToolsConfig().prefix;
      const toolName = prefix ? `${prefix}GetLiveContext` : "GetLiveContext";
      const json = `\`\`\`json\n{"name":"${toolName}","arguments":{}}\n\`\`\``;
      const tokens = json.split("");
      for (let i = 0; i < tokens.length; i++) {
        yield formatSSEMessage({
          type: "token_data",
          target: "message",
          count: i,
          content: tokens[i],
        });
      }
      yield formatSSEMessage({ type: "done" });
      return;
    }

    if (hasAssistantTurn || turns.length > 1) {
      // Follow-up: normal text response (tool result received, multi-turn, etc.)
      // Include a snippet of the last user turn to show the tool result was "seen"
      const snippet = lastUserTurn?.content?.slice(0, 150) ?? "";
      yield formatSSEMessage({ type: "ingesting", target: "message" });
      await delay(200);
      const tokens = ["(Mocked) ", "Got tool result: ", snippet];
      for (let i = 0; i < tokens.length; i++) {
        yield formatSSEMessage({
          type: "token_data",
          target: "message",
          count: i,
          content: tokens[i],
        });
      }
      yield formatSSEMessage({ type: "done" });
      return;
    }

    // Initial call: misrouted native tool call
    yield formatSSEMessage({ type: "ingesting", target: "message" });
    await delay(200);

    // Lumo sends the tool call (sometimes retried, producing concatenated JSON)
    yield formatSSEMessage({
      type: "token_data",
      target: "tool_call",
      count: 0,
      content: '{"name":"GetLiveContext","parameters":{}}',
    });
    await delay(100);
    yield formatSSEMessage({
      type: "token_data",
      target: "tool_call",
      count: 1,
      content: '{"name":"GetLiveContext"}',
    });
    await delay(100);

    // Tool result indicates failure
    yield formatSSEMessage({
      type: "token_data",
      target: "tool_result",
      count: 2,
      content: '{"error":true}',
    });
    await delay(100);
    yield formatSSEMessage({
      type: "token_data",
      target: "tool_result",
      count: 3,
      content: '{"error":true}',
    });
    await delay(200);

    // Lumo sends fallback error text (should be suppressed by our handler)
    const tokens = [
      "I ",
      "don't ",
      "have ",
      "access ",
      "to ",
      "that ",
      "tool.",
    ];
    for (let i = 0; i < tokens.length; i++) {
      yield formatSSEMessage({
        type: "token_data",
        target: "message",
        count: i,
        content: tokens[i],
      });
      await delay(30);
    }

    yield formatSSEMessage({ type: "done" });
  },

  // Lumo copies flatten history: "Done read" plus args-only JSON, no {"name"}.
  historyToolEcho: async function* () {
    yield formatSSEMessage({ type: "ingesting", target: "message" });
    const text =
      'Done read\n{"filePath":"/tmp/coordinator.py","offset":770,"limit":50}';
    for (let i = 0; i < text.length; i++) {
      yield formatSSEMessage({
        type: "token_data",
        target: "message",
        count: i,
        content: text[i],
      });
    }
    yield formatSSEMessage({ type: "done" });
  },

  // Native generate_image: tool call, tool result, then an image payload.
  imageGeneration: async function* () {
    yield formatSSEMessage({ type: "ingesting", target: "message" });
    yield formatSSEMessage({
      type: "token_data",
      target: "tool_call",
      count: 0,
      content: '{"name":"generate_image","parameters":{"prompt":"a cat"}}',
    });
    yield formatSSEMessage({
      type: "token_data",
      target: "tool_result",
      count: 1,
      content: '{"ok":true}',
    });
    const png = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]).toString("base64");
    yield `data: ${JSON.stringify({ object: "lumo.image_data", image: { id: "mock-img-1", data: png } })}\n\n`;
    yield formatSSEMessage({
      type: "token_data",
      target: "message",
      count: 0,
      content: "Here is your image.",
    });
    yield formatSSEMessage({ type: "done" });
  },

  // Native-mode client tool call: the upstream scheduler answers a
  // clientTools-bearing request with delta.tool_calls frames (OpenAI-style),
  // NOT with the chat.tool_call announce frames it uses for its own server
  // tools (web_search et al.). Used by the mode matrix tests to prove native
  // mode emits function_call output the same way legacy mode does.
  nativeClientToolCall: async function* () {
    yield formatSSEMessage({ type: "ingesting", target: "message" });
    await delay(100);
    yield v2chunkLike({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                function: { name: "GetLiveContext", arguments: "{}" },
              },
            ],
          },
        },
      ],
    });
    await delay(50);
    yield formatSSEMessage({
      type: "token_data",
      target: "message",
      count: 1,
      content: "Let me look that up.",
    });
    yield formatSSEMessage({ type: "done" });
  },

  /** skillToolCall: drives the server-side skill loop end to end.
   * Round 1: Lumo emits a native tool_call for skill_list (the tool the
   * box itself executes). Round 2+: normal text answer that quotes the
   * tool_result turn it received, so a caller can assert the loop fed
   * the executed result back through the native wire roles.
   *
   * Phase detection uses the WIRE roles the LumoClient serializes loop
   * turns to (chat-completions-body.ts messageRole): Role.ToolResult ->
   * "tool", Role.ToolCall -> "lumo_tool_call" — not the enum names. */
  skillToolCall: async function* (options) {
    const turns = getTurns(options);
    // getTurns returns wire roles (strings), typed loosely as Turn["role"];
    // compare against the serialized wire role of Role.ToolResult ("tool").
    const sawSkillResult = turns.some(
      (t) =>
        (t as { role: string }).role === messageRole(Role.ToolResult) &&
        !!t.content,
    );
    yield formatSSEMessage({ type: "ingesting", target: "message" });
    await delay(100);
    if (!sawSkillResult) {
      yield v2chunkLike({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  function: {
                    name: "use_skill",
                    arguments: '{"name":"Demo Skill"}',
                  },
                },
              ],
            },
          },
        ],
      });
      yield formatSSEMessage({ type: "done" });
      return;
    }
    // Follow-up: quote the tool result content so tests can assert the
    // executed skill output reached Lumo as a native tool_result turn.
    const resultTurn = turns.find(
      (t) =>
        (t as { role: string }).role === messageRole(Role.ToolResult) &&
        !!t.content,
    );
    const snippet = (resultTurn?.content ?? "").slice(0, 120);
    yield formatSSEMessage({
      type: "token_data",
      target: "message",
      count: 0,
      content: `(Mocked) skills: ${snippet}`,
    });
    yield formatSSEMessage({ type: "done" });
  },

  /** mixedClientSkillCall: merge-gate scenario. Round 1 emits BOTH a
   * client tool call (GetLiveContext) and a server-executed skill call
   * (skill_list) in one delta; the loop must eat only the skill call,
   * keep executing, and return the client call alongside the final
   * text answer in Round 2+. */
  mixedClientSkillCall: async function* (options) {
    const turns = getTurns(options);
    const sawSkillResult = turns.some(
      (t) =>
        (t as { role: string }).role === messageRole(Role.ToolResult) &&
        !!t.content,
    );
    yield formatSSEMessage({ type: "ingesting", target: "message" });
    await delay(100);
    if (!sawSkillResult) {
      yield v2chunkLike({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  function: { name: "GetLiveContext", arguments: "{}" },
                },
                {
                  index: 1,
                  function: {
                    name: "use_skill",
                    arguments: '{"name":"Demo Skill"}',
                  },
                },
              ],
            },
          },
        ],
      });
      yield formatSSEMessage({ type: "done" });
      return;
    }
    const resultTurn = turns.find(
      (t) =>
        (t as { role: string }).role === messageRole(Role.ToolResult) &&
        !!t.content,
    );
    const snippet = (resultTurn?.content ?? "").slice(0, 120);
    yield formatSSEMessage({
      type: "token_data",
      target: "message",
      count: 0,
      content: `(Mocked) mixed skills: ${snippet}`,
    });
    yield formatSSEMessage({ type: "done" });
  },
};
