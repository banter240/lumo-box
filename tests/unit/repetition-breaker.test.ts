import { describe, it, expect, vi } from "vitest";
import {
  shouldBreakRepetition,
  buildBreakerResult,
  detectNearRepeatedToolCall,
  buildNearRepeatWarning,
  countTrailingToolRounds,
  buildRoundFuseRefusal,
  roundFuseStage,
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
    expect(joined).not.toContain("[System]");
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

  function wireTools(api: ReturnType<typeof vi.fn>, callIdx = 0): unknown {
    const opts = api.mock.calls[callIdx]?.[0] as {
      data?: { tools?: unknown };
    };
    return opts?.data?.tools;
  }

  it("counts trailing strict pairs and parallel batches, text resets", () => {
    expect(countTrailingToolRounds(toolTail(41))).toBe(41);
    expect(countTrailingToolRounds(toolTail(40))).toBe(40);
    // A parallel batch (two calls, two results) is ONE round.
    expect(
      countTrailingToolRounds([
        user("work"),
        call("a", {}, "a1"),
        call("b", {}, "b1"),
        result("ra"),
        result("rb"),
        call("c", {}, "c1"),
        result("rc"),
      ]),
    ).toBe(2);
    // A text turn after the tail (bounce shape, progress line) resets.
    expect(
      countTrailingToolRounds([...toolTail(41), user("bounce instruction")]),
    ).toBe(0);
    expect(
      countTrailingToolRounds([
        ...toolTail(3),
        { role: Role.Assistant, content: "progress" },
        call("next", {}, "n1"),
        result("rn"),
      ]),
    ).toBe(1);
    expect(countTrailingToolRounds([user("hello")])).toBe(0);
  });

  it("ramps up: advisory status request at 3/4 and one round before the limit", async () => {
    const { client, api } = makeClient();
    await client.chatWithHistory(toolTail(30), undefined, {
      conversationId: "fuse-ramp-1",
    });
    expect(JSON.stringify(wireMessages(api, 0))).toContain("Tool-loop notice");
    expect(JSON.stringify(wireMessages(api, 0))).toContain("status");
  });

  it("above the limit forwards ONE round with tools withdrawn and a status instruction", async () => {
    const { client, api } = makeClient();
    const res = await client.chatWithHistory(
      toolTail(ROUND_FUSE_LIMIT + 1),
      undefined,
      { conversationId: "fuse-wrap-1" },
    );
    expect(api).toHaveBeenCalledTimes(1);
    expect(wireTools(api, 0) ?? []).toEqual([]);
    expect(JSON.stringify(wireMessages(api, 0))).toContain(
      "Tool use is disabled",
    );
    // The model answered (mock stream): the result is its reply, not a refusal.
    expect(res.message.content).toBe("ack");
  });

  it("refuses only after the wrap-up status rounds are ignored", async () => {
    const { client, api } = makeClient();
    const turns = toolTail(ROUND_FUSE_LIMIT + 1);
    // Two wrap-up rounds are forwarded.
    for (let i = 0; i < 2; i++) {
      await client.chatWithHistory(turns, undefined, {
        conversationId: "fuse-refuse-1",
      });
    }
    expect(api).toHaveBeenCalledTimes(2);
    const res = await client.chatWithHistory(turns, undefined, {
      conversationId: "fuse-refuse-1",
    });
    expect(api).toHaveBeenCalledTimes(2);
    expect(res.message.content).toContain("[Lumo-Box]");
    expect(res.message.content).toContain("Send a message to continue");
    expect(res.message.content).not.toContain('"round_fuse"');
  });

  it("streams the refusal through onChunk so client and store agree", async () => {
    const { client } = makeClient();
    const turns = toolTail(ROUND_FUSE_LIMIT + 1);
    for (let i = 0; i < 2; i++) {
      await client.chatWithHistory(turns, undefined, {
        conversationId: "fuse-stream-1",
      });
    }
    const streamed: string[] = [];
    const res = await client.chatWithHistory(
      turns,
      (chunk) => streamed.push(chunk),
      { conversationId: "fuse-stream-1" },
    );
    expect(streamed.join("")).toBe(res.message.content);
  });

  it("forwards 40 trailing rounds normally with tools", async () => {
    const { client, api } = makeClient();
    await client.chatWithHistory(toolTail(ROUND_FUSE_LIMIT), undefined, {
      conversationId: "fuse-40",
    });
    expect(api).toHaveBeenCalledTimes(1);
    expect(Array.isArray(wireTools(api, 0))).toBe(true);
    expect((wireTools(api, 0) as unknown[]).length).toBeGreaterThan(0);
  });

  it("a text turn between rounds resets the fuse (long session keeps working)", async () => {
    const { client, api } = makeClient();
    const turns: Turn[] = [
      user("work"),
      ...Array.from({ length: 45 }, (_, i) => [
        call(`tool${i}`, { n: i }, `t__${i}`),
        result(`result ${i}`),
      ]).flat(),
    ];
    // The model wrote a progress line before the final round.
    turns.splice(turns.length - 2, 0, {
      role: Role.Assistant,
      content: "Halfway: 45 rounds done, continuing.",
    });
    await client.chatWithHistory(turns, undefined, {
      conversationId: "fuse-reset-1",
    });
    expect(api).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(wireMessages(api, 0))).not.toContain(
      "Tool use is disabled",
    );
  });

  it("limit 0 disables the cap", async () => {
    const { getServerConfig } = await import("../../src/app/config.js");
    const prev = getServerConfig().customTools.recovery.toolRoundLimit;
    getServerConfig().customTools.recovery.toolRoundLimit = 0;
    try {
      const { client, api } = makeClient();
      await client.chatWithHistory(toolTail(ROUND_FUSE_LIMIT + 5), undefined, {
        conversationId: "fuse-off-1",
      });
      expect(api).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(wireMessages(api, 0))).not.toContain(
        "Tool use is disabled",
      );
    } finally {
      getServerConfig().customTools.recovery.toolRoundLimit = prev;
    }
  });
});
