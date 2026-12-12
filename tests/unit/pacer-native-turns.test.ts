/**
 * Native-mode pacing classification: ToolResult/ToolCall wire turns are
 * machine-fed — nobody types them, so they must never trigger the
 * reading/typing simulation (which once produced a 52-second "typing"
 * wait proportional to a tool output).
 */
import { describe, it, expect } from "vitest";
import { isToolResultTurn, classifyTurnPacing } from "../../src/lumo-client/pacer.js";
import { Role, TOOL_RESULT_PREFIX, type Turn } from "../../src/lumo-client/types.js";

describe("isToolResultTurn (native wire turns)", () => {
  it("classifies Role.ToolResult as a tool-result turn", () => {
    const turns: Turn[] = [
      { role: Role.User, content: "run the thing" },
      { role: Role.ToolCall, content: '{"id":"1","name":"use_skill","arguments":{}}' },
      { role: Role.ToolResult, content: "x".repeat(50_000) },
    ];
    expect(isToolResultTurn(turns)).toBe(true);
    expect(classifyTurnPacing(turns, false).kind).toBe("machine");
  });

  it("classifies Role.ToolCall (dangling call) as a machine turn too", () => {
    const turns: Turn[] = [
      { role: Role.User, content: "go" },
      { role: Role.ToolCall, content: '{"name":"use_skill","arguments":{}}' },
    ];
    expect(isToolResultTurn(turns)).toBe(true);
  });

  it("still recognizes the legacy [Tool Result: user-turn form", () => {
    const turns: Turn[] = [
      { role: Role.User, content: "go" },
      { role: Role.User, content: `${TOOL_RESULT_PREFIX} some_tool]\nhuge output` },
    ];
    expect(isToolResultTurn(turns)).toBe(true);
  });

  it("genuine user text stays kind:user regardless of size", () => {
    const turns: Turn[] = [{ role: Role.User, content: "a real question" }];
    const plan = classifyTurnPacing(turns, false);
    expect(plan.kind).toBe("user");
    if (plan.kind === "user") expect(plan.typingChars).toBe("a real question".length);
  });

  it("empty turns stay user-kind without crash", () => {
    expect(classifyTurnPacing([], false).kind).toBe("user");
  });
});
