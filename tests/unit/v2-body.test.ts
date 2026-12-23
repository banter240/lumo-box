import { describe, it, expect } from "vitest";
import {
  resolveChatModel,
  messageRole,
} from "../../src/proton/chat-completions-body.js";
import { Role } from "../../src/lumo-client/types.js";

describe("resolveChatModel", () => {
  it("maps tiers to wire model ids", () => {
    expect(resolveChatModel("auto")).toBe("lumo");
    expect(resolveChatModel("lumo-lite")).toBe("lumo-lite");
    expect(resolveChatModel("lumo-max")).toBe("lumo-max");
    expect(resolveChatModel("apertus-15")).toBe("apertus-15");
  });
});

describe("messageRole", () => {
  it("maps Turn roles to the wire roles (loop-appended turn parity)", () => {
    expect(messageRole(Role.ToolResult)).toBe("tool");
    expect(messageRole(Role.ToolCall)).toBe("lumo_tool_call");
    expect(messageRole(Role.User)).toBe("user");
    expect(messageRole(Role.Assistant)).toBe("assistant");
    expect(messageRole(Role.System)).toBe("system");
  });
});
