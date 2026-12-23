import { describe, it, expect } from "vitest";
import {
  detectRepeatedToolCall,
  buildStuckWarning,
  classifyResult,
  detectRepeatedFamily,
  NEAR_FAMILY_BREAKER_THRESHOLD,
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

describe("classifyResult", () => {
  it("reads exit-code semantics from host result text", () => {
    expect(classifyResult("(no output, exit code 0)")).toBe("empty-success");
    expect(classifyResult("exit code 0")).toBe("empty-success");
    expect(classifyResult('{"stdout":"hits","exit_code":0}')).toBe("success");
    expect(classifyResult("grep: no matches\nexit code 1")).toBe("failure");
    expect(classifyResult("cat: /etc/shadow: Permission denied")).toBe(
      "failure",
    );
    expect(classifyResult("ENoENT: file gone")).toBe("failure");
  });

  it("treats in-progress/not-ready texts as inconclusive", () => {
    expect(classifyResult("release still running, check back")).toBe(
      "inconclusive",
    );
    expect(classifyResult("job queued")).toBe("inconclusive");
    expect(classifyResult("not ready yet, try again")).toBe("inconclusive");
  });

  it("counts genuinely empty output as definitive empty-success", () => {
    expect(classifyResult("")).toBe("empty-success");
  });
});

describe("detectRepeatedToolCall", () => {
  const FIND_ARGS = { command: "find /nonexistent -name 'ruma*'" };

  it("fires on the today-classic: identical grep with '(no output, exit code 0)'", () => {
    const rounds = [user("find it")]
      .concat(
        ...Array.from({ length: 5 }, () => [
          call("shell", FIND_ARGS, `shell__${Math.random()}`),
          result("(no output, exit code 0)"),
        ]),
      )
      .flat();
    const stuck = detectRepeatedToolCall(rounds, 3);
    expect(stuck).not.toBeNull();
    expect(stuck!.count).toBeGreaterThanOrEqual(3);
    expect(stuck!.name).toBe("shell");
    expect(stuck!.sameResult).toBe(true);
    expect(stuck!.kind).toBe("empty-success");
    expect(stuck!.resultPreview).toBe("(no output, exit code 0)");
  });

  it("fires on repeated identical failures (exit code 1)", () => {
    const rounds = [user("cat it")]
      .concat(
        ...Array.from({ length: 4 }, () => [
          call("shell", { command: "cat /root/x" }, `shell__${Math.random()}`),
          result("cat: /root/x: Permission denied"),
        ]),
      )
      .flat();
    const stuck = detectRepeatedToolCall(rounds, 3);
    expect(stuck).not.toBeNull();
    expect(stuck!.kind).toBe("failure");
  });

  it("does NOT fire while results are inconclusive (waiting on CI)", () => {
    const rounds = [user("wait for CI")]
      .concat(
        ...Array.from({ length: 8 }, () => [
          call(
            "shell",
            { command: "gh run view 42" },
            `shell__${Math.random()}`,
          ),
          result("run 42 is still in progress"),
        ]),
      )
      .flat();
    expect(detectRepeatedToolCall(rounds, 3)).toBeNull();
  });

  it("never flags dedicated waiting tools (sleep/poll/watch)", () => {
    const waits: Array<[string, unknown]> = [
      ["sleep", { seconds: 10 }],
      ["watch", { file: "/tmp/release.log" }],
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

  it("tolerates reordered argument keys between host echoes", () => {
    const rounds = [
      user("x"),
      call("shell", { a: 1, b: 2 }, "s1"),
      result(""),
      call("shell", { b: 2, a: 1 }, "s2"),
      result(""),
      call("shell", { a: 1, b: 2 }, "s3"),
      result(""),
    ];
    expect(detectRepeatedToolCall(rounds, 3)).not.toBeNull();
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
  it("states the observation, attaches the verbatim result, and stops the repeat", () => {
    const warning = buildStuckWarning({
      name: "shell",
      args: '{"command":"grep -n MasterKeysBundle types.ts"}',
      count: 5,
      sameResult: true,
      kind: "empty-success",
      resultPreview: "(no output, exit code 0)",
    });
    expect(warning).toContain("shell");
    expect(warning).toContain("5");
    expect(warning).toContain("Observation");
    // Evidence over verdict: the model judges the false-flag risk itself.
    expect(warning).toContain("(no output, exit code 0)");
    expect(warning).toContain("verbatim");
    expect(warning).toContain("Do not issue this exact call again");
    // Kind is internal (logging/metrics); it must NOT be asserted in text.
    expect(warning).not.toMatch(/definitive|failure/i);
  });
});

// Repeated-family escalation (breaker-reachable near repeats)

describe("detectRepeatedFamily", () => {
  const vitestOut = (dur: string) =>
    `Tests  1 failed | 1161 passed (1162)\nDuration  ${dur}s (transform 7.82s)`;

  it("detects a jittering loop with informationally identical results", () => {
    const turns: Turn[] = [];
    for (let i = 1; i <= 5; i++) {
      turns.push(call("shell", { command: `npx vitest run tests/unit | tail -${i}` }));
      turns.push(result(vitestOut(`0.${40 + i}`)));
    }
    const det = detectRepeatedFamily(turns, NEAR_FAMILY_BREAKER_THRESHOLD);
    expect(det).not.toBeNull();
    expect(det!.name).toBe("shell");
    expect(det!.count).toBe(5);
    expect(det!.argVariants.length).toBe(5);
  });

  it("detects echo halt1/2/3 numeric-suffix variants", () => {
    const turns: Turn[] = [];
    for (let i = 1; i <= 6; i++) {
      turns.push(call("shell", { command: `echo halt${i}` }));
      turns.push(result(`halt${i}`));
    }
    const det = detectRepeatedFamily(turns, NEAR_FAMILY_BREAKER_THRESHOLD);
    expect(det).not.toBeNull();
  });

  it("never fires for reads that return different content", () => {
    const contents = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"];
    const turns: Turn[] = [];
    for (const c of contents) {
      turns.push(call("read", { path: `src/${c.slice(0, 1)}.ts` }));
      turns.push(result(`file content: ${c}`));
    }
    expect(detectRepeatedFamily(turns, NEAR_FAMILY_BREAKER_THRESHOLD)).toBeNull();
  });

  it("never fires for waiting tools", () => {
    const turns: Turn[] = [];
    for (let i = 1; i <= 6; i++) {
      turns.push(call("sleep", { ms: 1000 + i }));
      turns.push(result("ok"));
    }
    expect(detectRepeatedFamily(turns, NEAR_FAMILY_BREAKER_THRESHOLD)).toBeNull();
  });

  it("stays below threshold with fewer rounds", () => {
    const turns: Turn[] = [];
    for (let i = 1; i <= 4; i++) {
      turns.push(call("shell", { command: `echo halt${i}` }));
      turns.push(result(`halt${i}`));
    }
    expect(detectRepeatedFamily(turns, NEAR_FAMILY_BREAKER_THRESHOLD)).toBeNull();
  });
});
