import { describe, it, expect } from "vitest";
import {
  detectRepeatedToolCall,
  buildStuckWarning,
} from "../../src/lumo-client/repeat-guard.js";
import { Role, type Turn } from "../../src/lumo-client/types.js";

const call = (name: string, args: unknown, id?: string): Turn => ({
  role: Role.ToolCall,
  content: JSON.stringify({ id, name, arguments: args }),
});
const result = (content: string): Turn => ({
  role: Role.ToolResult,
  content,
});
const user = (content: string): Turn => ({ role: Role.User, content });

describe("detectRepeatedToolCall", () => {
  const FIND_ARGS = { command: "find /nonexistent -name 'ruma*'" };

  it("detects the same call repeated past the threshold", () => {
    const rounds = [user("find it")]
      .concat(
        ...Array.from({ length: 5 }, () => [
          call("shell", FIND_ARGS, `shell__${Math.random()}`),
          result(""),
        ]),
      )
      .flat();
    const stuck = detectRepeatedToolCall(rounds, 3);
    expect(stuck).not.toBeNull();
    expect(stuck!.count).toBeGreaterThanOrEqual(3);
    expect(stuck!.name).toBe("shell");
    expect(stuck!.sameResult).toBe(true);
  });

  it("does not fire below the threshold", () => {
    const rounds = [
      user("find it"),
      call("shell", FIND_ARGS, "shell__a1"),
      result(""),
      call("shell", FIND_ARGS, "shell__a2"),
      result(""),
    ];
    expect(detectRepeatedToolCall(rounds, 3)).toBeNull();
  });

  it("never flags waiting calls (sleep/poll/watch)", () => {
    const waits: Array<[string, unknown]> = [
      ["sleep", { seconds: 10 }],
      ["shell", { command: "kubectl wait --for=condition=ready pod/x" }],
      ["shell", { command: "poll until semantic-release finishes" }],
      ["watch", { file: "/tmp/release.log" }],
      ["shell", { command: "timeout 60 curl -sf http://ci.local" }],
      ["shell", { command: "sleep 5 && check" }],
    ];
    for (const [name, args] of waits) {
      const rounds = [user("wait for CI")]
        .concat(
          ...Array.from({ length: 8 }, () => [
            call(name, args, `t__${Math.random()}`),
            result("not done yet"),
          ]),
        )
        .flat();
      expect(detectRepeatedToolCall(rounds, 3), `${name}`).toBeNull();
    }
  });

  it("stops the streak at the first differing round", () => {
    const rounds = [
      user("find it"),
      call("shell", FIND_ARGS, "shell__a1"),
      result(""),
      call("shell", { command: "different command" }, "shell__a2"),
      result(""),
      call("shell", FIND_ARGS, "shell__a3"),
      result(""),
    ];
    // Tail is one round long: below threshold.
    expect(detectRepeatedToolCall(rounds, 3)).toBeNull();
  });

  it("requires identical arguments, not just the same tool", () => {
    const rounds = [user("try things")]
      .concat(
        ...Array.from({ length: 5 }, (_, i) => [
          call("shell", { command: `cmd ${i}` }, `shell__${i}`),
          result(""),
        ]),
      )
      .flat();
    expect(detectRepeatedToolCall(rounds, 3)).toBeNull();
  });

  it("tolerates varying results (still stuck, but reported)", () => {
    const rounds = [user("retry")]
      .concat(
        ...Array.from({ length: 4 }, () => [
          call("shell", { command: "failing cmd" }, `shell__${Math.random()}`),
          result("error attempt"),
        ]),
      )
      .flat();
    const stuck = detectRepeatedToolCall(rounds, 3);
    expect(stuck).not.toBeNull();
    expect(stuck!.sameResult).toBe(true);
  });

  it("reads legacy-mode json-fenced call turns too", () => {
    const legacyCall: Turn = {
      role: Role.ToolCall,
      content:
        '```json\n{"name":"user:shell","arguments":{"command":"ls"}}\n```',
    };
    const rounds = [user("ls")]
      .concat(
        ...Array.from({ length: 3 }, () => [
          legacyCall,
          result("file1\nfile2"),
        ]),
      )
      .flat();
    const stuck = detectRepeatedToolCall(rounds, 3);
    expect(stuck).not.toBeNull();
    expect(stuck!.name).toBe("user:shell");
  });

  it("threshold 0 disables the guard", () => {
    const rounds = [user("x"), call("shell", {}, "t"), result(" ")];
    expect(detectRepeatedToolCall(rounds, 0)).toBeNull();
  });

  it("ignores a tail that is not call/result rounds", () => {
    expect(detectRepeatedToolCall([user("hi")], 3)).toBeNull();
  });
});

describe("buildStuckWarning", () => {
  it("names the tool, the count, and demands a change of course", () => {
    const warning = buildStuckWarning({
      name: "shell",
      args: '{"command":"find"}',
      count: 5,
      sameResult: true,
    });
    expect(warning).toContain("shell");
    expect(warning).toContain("5");
    expect(warning.toLowerCase()).toContain("loop");
  });
});
