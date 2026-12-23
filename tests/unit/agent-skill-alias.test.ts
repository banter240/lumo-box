/**
 * Wire alias for the agent-host's `skill` tool — round-trip invariants.
 *
 * Outbound, request-prep/normalizeClientTools advertise the host's `skill`
 * tool to Lumo as `agent_skill` (namespace collision with Proton's skill
 * machinery: without the alias, Lumo Cloud emits a native `skill` tool_call
 * aimed at the wrong family). Inbound, NativeToolCallProcessor maps
 * `agent_skill` back to `skill` before the name reaches loop/routes. These
 * tests pin BOTH directions plus the untouched passthrough family.
 */

import { describe, expect, it } from "vitest";
import {
  AGENT_SKILL_WIRE_NAME,
  HOST_SKILL_TOOL_NAME,
  fromWireToolName,
  isAliasedAgentSkill,
  toWireToolName,
} from "../../src/api/tools/agent-skill-alias.js";
import { normalizeClientTools } from "../../src/proton/client-tools-normalize.js";
import { NativeToolCallProcessor } from "../../src/api/tools/native-tool-call-processor.js";
import type { OpenAITool } from "../../src/api/types.js";

describe("agent-skill alias", () => {
  it("exports the wire/host name pair", () => {
    expect(HOST_SKILL_TOOL_NAME).toBe("skill");
    expect(AGENT_SKILL_WIRE_NAME).toBe("agent_skill");
  });

  it("outbound: nested `skill` advertises as `agent_skill`", () => {
    const tools: OpenAITool[] = [
      {
        type: "function",
        function: {
          name: "skill",
          description: "host skill loader",
          parameters: { type: "object", properties: {} },
        },
      },
    ];
    const [renamed, ...rest] = normalizeClientTools(tools) ?? [];
    expect(renamed.function.name).toBe("agent_skill");
    expect(rest).toHaveLength(0);
  });

  it("outbound: flat `skill` (OpenCode shape) renames too", () => {
    const tools = [
      {
        type: "function",
        name: "skill",
        description: "host skill loader",
      },
    ] as unknown as OpenAITool[];
    const [renamed] = normalizeClientTools(tools) ?? [];
    expect(renamed.function?.name).toBe("agent_skill");
  });

  it("outbound: unrelated tools pass through untouched", () => {
    const tools: OpenAITool[] = [
      {
        type: "function",
        function: {
          name: "use_skill",
          description: "Proton skills",
          parameters: { type: "object", properties: {} },
        },
      },
      {
        type: "function",
        function: {
          name: "network_connect",
          description: "",
          parameters: undefined,
        },
      },
    ];
    const names = (normalizeClientTools(tools) ?? []).map(
      (t) => t.function.name,
    );
    expect(names).toEqual(["use_skill", "network_connect"]);
  });

  it("inbound: `agent_skill` native tool_call maps back to `skill`", () => {
    // expectedToolNames carries HOST names: client.ts builds the set from
    // params.clientTools via fromWireToolName, matching the processor which
    // maps wire names back BEFORE the membership check.
    const proc = new NativeToolCallProcessor(false, new Set(["skill"]));
    const abort = proc.feedToolCall(
      JSON.stringify({
        name: "agent_skill",
        arguments: { id: "deep-research" },
      }),
    );
    expect(abort).toBe(false); // expected → client tool call, no misroute
    const result = proc.getResult();
    expect(result.misrouted).toBe(false);
    const [call] = result.clientToolCalls;
    expect(call.name).toBe("skill"); // host surface restored
    expect(call.arguments).toEqual({ id: "deep-research" });
  });

  it("round trip: toWire(fromWire(x)) and inverse are identities on both names", () => {
    for (const name of ["skill", "agent_skill", "use_skill", "shell"]) {
      const wire = toWireToolName(name);
      expect(wire).toBe(name === "skill" ? "agent_skill" : name);
      expect(fromWireToolName(wire)).toBe(
        name === "skill" ? "skill" : wire === "agent_skill" ? "skill" : name,
      );
    }
    expect(isAliasedAgentSkill("agent_skill")).toBe(true);
    expect(isAliasedAgentSkill("skill")).toBe(false);
  });
});
