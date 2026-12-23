import { describe, it, expect, vi } from "vitest";
import {
  shouldBreakRepetition,
  buildBreakerResult,
  detectNearRepeatedToolCall,
  buildNearRepeatWarning,
  countTrailingToolRounds,
  buildRoundFuseResult,
  ROUND_FUSE_LIMIT,
  BREAKER_ESCALATION_LEVEL,
  detectRepeatedToolCall,
} from "../../src/lumo-client/repeat-guard.js";
import { LumoClient } from "../../src/lumo-client/client.js";
import { Role, type Turn } from "../../src/lumo-client/types.js";
import type { ProtonApiOptions } from "../../src/lumo-client/types.js";

// Turn builders

const call = (name: string, args: unknown, id?: string): Turn => ({
  role: Role.ToolCall,
  content: JSON.stringify({ id: id ?? `${name}__x`, name, arguments: args }),
});
const result = (content: string): Turn => ({
  role: Role.ToolResult,
  content,
});
const user = (content: string): Turn => ({ role: Role.User, content });

/** N trailing identical (call, result) rounds after a user opener. */
function loopHistory(
  name: string,
  args: unknown,
  rounds: number,
  resultText = "(no output, exit code 0)",
): Turn[] {
  return [user("do it")].concat(
    ...Array.from({ length: rounds }, (_, i) => [
      call(name, args, `${name}__${i}`),
      result(resultText),
    ]),
  );
}

// Fake client plumbing (mirrors tests/unit/lumo-client.test.ts)

function sseStream(chunks: object[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const lines = [
    ...chunks.map((c) => `data:${JSON.stringify(c)}\n`),
    "data:[DONE]\n",
  ];
  return new ReadableStream({
    start(controller) {
      for (const l of lines) controller.enqueue(enc.encode(l));
      controller.close();
    },
  });
}

const cc = (delta: object) => ({
  object: "CompletionChunk",
  model: "lumo-max",
  choices: [{ index: 0, delta }],
});

function makeClient() {
  const api = vi.fn(async (_opts: ProtonApiOptions) =>
    sseStream([cc({ content: "ack" })]),
  );
  const client = new LumoClient(api as never, { enableEncryption: false });
  return { client, api };
}

/** Extract (role, content) pairs from the captured request body. */
function wireMessages(api: ReturnType<typeof vi.fn>, callIdx = 0) {
  const opts = api.mock.calls[callIdx]?.[0] as {
    data?: { messages?: { role: string; content: unknown }[] };
  };
  return opts?.data?.messages ?? [];
}

// 1. Breaker predicate

describe("shouldBreakRepetition", () => {
  const detection = {
    name: "shell",
    args: "{}",
    count: 3,
    sameResult: true,
    kind: "empty-success" as const,
    resultPreview: "(no output, exit code 0)",
  };

  it("breaks at threshold streak with escalation 3", () => {
    expect(shouldBreakRepetition(detection, 3, 3)).toBe(true);
    expect(shouldBreakRepetition(detection, 5, 3)).toBe(true);
  });

  it("does not break below the breaker escalation level", () => {
    expect(shouldBreakRepetition(detection, 1, 3)).toBe(false);
    expect(shouldBreakRepetition(detection, 2, 3)).toBe(false);
  });

  it("never breaks inconclusive (waiting) results", () => {
    expect(
      shouldBreakRepetition({ ...detection, kind: "inconclusive" }, 10, 3),
    ).toBe(false);
  });

  it("does not break below the streak threshold or when disabled", () => {
    expect(shouldBreakRepetition({ ...detection, count: 2 }, 5, 3)).toBe(false);
    expect(shouldBreakRepetition(detection, 5, 0)).toBe(false);
  });
});

describe("buildBreakerResult", () => {
  it("carries the structured breaker family", () => {
    const sample = {
      name: "shell",
      args: "{}",
      count: 4,
      sameResult: true,
      kind: "empty-success" as const,
      resultPreview: "",
    };
    const parsed = JSON.parse(buildBreakerResult(sample));
    expect(parsed.error).toBe("repetition_breaker");
    expect(parsed.detail).toContain("'shell'");
    expect(parsed.detail).toContain("blocked");
  });
});

// 2. Enforcement in chatWithHistory

describe("repetition breaker enforcement", () => {
  const ARGS = { command: "find /nonexistent -name 'ruma*'" };
  const VERBATIM = "(no output, exit code 0)";

  it("appends a breaker tool-result after the verbatim one once escalation proves the advisory ignored", async () => {
    const { client, api } = makeClient();
    const turns = loopHistory("shell", ARGS, 4, VERBATIM);
    // Three consecutive requests with the SAME history: escalation 1, 2, 3.
    for (let i = 0; i < 2; i++) {
      await client.chatWithHistory(turns, undefined, {
        conversationId: "brk-1",
      });
    }
    const firstTwo = wireMessages(api, 0)
      .map((m) => m.content)
      .join("|");
    expect(firstTwo).not.toContain("repetition_breaker");

    await client.chatWithHistory(turns, undefined, {
      conversationId: "brk-1",
    });
    const msgs = wireMessages(api, 2);
    const joined = msgs.map((m) => m.content).join("|");
    // Breaker present…
    expect(joined).toContain('"repetition_breaker"');
    // …as a wire tool message…
    expect(
      msgs.some(
        (m) =>
          m.role === "tool" &&
          String(m.content).includes('"repetition_breaker"'),
      ),
    ).toBe(true);
    // …while the verbatim result stays untouched somewhere in the history.
    expect(joined).toContain(VERBATIM);
    // …and it sits AFTER the last verbatim tool result.
    const lastVerbatim = msgs
      .map((m) => String(m.content))
      .lastIndexOf(VERBATIM);
    const breakerIdx = msgs
      .map((m) => String(m.content))
      .findIndex((c) => c.includes('"repetition_breaker"'));
    expect(breakerIdx).toBeGreaterThan(lastVerbatim);
  });

  it("never touches the PERSISTED input turns (copy-only injection)", async () => {
    const { client } = makeClient();
    const turns = loopHistory("shell", ARGS, 4, VERBATIM);
    const snapshot = JSON.stringify(turns);
    for (let i = 0; i < BREAKER_ESCALATION_LEVEL; i++) {
      await client.chatWithHistory(turns, undefined, {
        conversationId: "brk-2",
      });
    }
    expect(JSON.stringify(turns)).toBe(snapshot);
  });

  it("waits for no one: repeated waiting-tool calls never break or warn", async () => {
    const { client, api } = makeClient();
    const turns = loopHistory("sleep", { seconds: 1 }, 6, "waited 1s");
    for (let i = 0; i < BREAKER_ESCALATION_LEVEL + 1; i++) {
      await client.chatWithHistory(turns, undefined, {
        conversationId: "brk-3",
      });
    }
    const joined = api.mock.calls
      .map((c) =>
        JSON.stringify((c[0] as { data?: { messages?: unknown[] } }).data),
      )
      .join("|");
    expect(joined).not.toContain("repetition_breaker");
    expect(joined).not.toContain("[lumo-box]");
  });
});

// 3. Variation-tolerant near-repeat detection

describe("detectNearRepeatedToolCall", () => {
  it("pre-warns on trivially varying arguments (haltM/haltN/haltO) without breaking", async () => {
    const names = ["haltM", "haltN", "haltO"];
    const turns = [user("stop it")].concat(
      ...names.map((n, i) => [
        call("halt", { command: n }, `halt__${i}`),
        result("halted"),
      ]),
    );

    // Detector level: near-repeat fires, exact detector stays silent.
    expect(detectRepeatedToolCall(turns, 3)).toBeNull();
    const near = detectNearRepeatedToolCall(turns, 3);
    expect(near).not.toBeNull();
    expect(near!.name).toBe("halt");
    expect(near!.count).toBe(3);
    expect(buildNearRepeatWarning(near!)).toContain("Pre-warning");

    // End-to-end: the pre-warning rides the last user turn, NO breaker.
    const { client, api } = makeClient();
    await client.chatWithHistory(turns, undefined, {
      conversationId: "near-1",
    });
    const msgs = wireMessages(api, 0);
    const joined = JSON.stringify(msgs);
    expect(joined).toContain("Pre-warning");
    expect(joined).not.toContain("repetition_breaker");
  });

  it("ignores different tools and waiting tools", () => {
    const mixed = [user("go")].concat(
      ...["a", "b", "c"].map((n, i) => [
        call(n, { x: 1 }, `x__${i}`),
        result("done"),
      ]),
    );
    expect(detectNearRepeatedToolCall(mixed, 3)).toBeNull();

    const waits = [user("go")].concat(
      ...Array.from({ length: 3 }, (_, i) => [
        call("poll", { page: i }, `poll__${i}`),
        result("still running"),
      ]),
    );
    expect(detectNearRepeatedToolCall(waits, 3)).toBeNull();
  });

  it("stays silent on exact repeats (owned by detectRepeatedToolCall)", () => {
    const turns = loopHistory("shell", { command: "ls" }, 3);
    expect(detectNearRepeatedToolCall(turns, 3)).toBeNull();
  });
});

// 4. Round fuse

describe("round fuse", () => {
  function toolTail(rounds: number): Turn[] {
    return [user("work")].concat(
      ...Array.from({ length: rounds }, (_, i) => [
        call(`tool${i}`, { n: i }, `t__${i}`),
        result(`result ${i}`),
      ]),
    );
  }

  it("counts trailing strict pairs only", () => {
    expect(countTrailingToolRounds(toolTail(41))).toBe(41);
    expect(countTrailingToolRounds(toolTail(40))).toBe(40);
    // A text turn after the tail (bounce shape) resets the count.
    expect(
      countTrailingToolRounds([...toolTail(41), user("bounce instruction")]),
    ).toBe(0);
    expect(
      countTrailingToolRounds([
        ...toolTail(41),
        { role: Role.Assistant, content: "reply" },
        user("fix it"),
      ]),
    ).toBe(0);
    expect(countTrailingToolRounds([user("hello")])).toBe(0);
  });

  it("rejects 41 trailing rounds WITHOUT forwarding to Lumo", async () => {
    const { client, api } = makeClient();
    const res = await client.chatWithHistory(toolTail(ROUND_FUSE_LIMIT + 1));
    expect(api).not.toHaveBeenCalled();
    expect(res.message.content).toContain('"round_fuse"');
    expect(JSON.parse(res.message.content).error).toBe("round_fuse");
  });

  it("forwards 40 trailing rounds normally", async () => {
    const { client, api } = makeClient();
    await client.chatWithHistory(toolTail(ROUND_FUSE_LIMIT));
    expect(api).toHaveBeenCalledTimes(1);
  });

  it("names the family and limit in the refusal text", () => {
    const parsed = JSON.parse(buildRoundFuseResult(41));
    expect(parsed.detail).toContain(String(ROUND_FUSE_LIMIT));
  });
});
