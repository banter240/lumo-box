/**
 * Repeat telemetry (observation only): repeat-guard detections and compaction
 * stubbing land in Prometheus counters, without changing the advisory or
 * breaker behaviour.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { LumoClient } from "../../src/lumo-client/client.js";
import { Role, TOOL_RESULT_PREFIX, type Turn } from "../../src/lumo-client/types.js";
import type { ProtonApiOptions } from "../../src/lumo-client/types.js";
import {
  classifyResult,
  repeatTurnsBucket,
  detectRepeatedToolCall,
  BREAKER_ESCALATION_LEVEL,
} from "../../src/lumo-client/repeat-guard.js";
import { compactTurns } from "../../src/lumo-client/compaction.js";
import { MetricsService, setMetrics } from "../../src/app/metrics.js";
import { getRequestBudget } from "../../src/lumo-client/request-budget.js";

vi.mock("../../src/app/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/app/config.js")>()),
  getCompactionConfig: vi.fn(() => ({
    enabled: true,
    keepRecentTurns: 3,
    minToolResultChars: 1000,
    advanced: { enabled: true },
  })),
}));

const call = (name: string, args: unknown, id?: string): Turn => ({
  role: Role.ToolCall,
  content: JSON.stringify({ id: id ?? `${name}__x`, name, arguments: args }),
});
const result = (content: string): Turn => ({
  role: Role.ToolResult,
  content,
});
const user = (content: string): Turn => ({ role: Role.User, content });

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

let metrics: MetricsService;

beforeEach(() => {
  metrics = new MetricsService({
    enabled: true,
    collectDefaultMetrics: false,
    prefix: "lumo_",
  });
  setMetrics(metrics);
});

afterEach(() => {
  setMetrics(null);
});

async function exposed(): Promise<string> {
  return metrics.getMetrics();
}

/** Fetch one counter sample's value from prometheus text output, or 0. */
function sampleValue(text: string, name: string, labels: string): number {
  const wanted = `${name}{${labels}}`;
  for (const line of text.split("\n")) {
    if (line.startsWith("#")) continue;
    if (line.startsWith(wanted + " ")) {
      return Number(line.slice(wanted.length + 1).trim());
    }
  }
  return 0;
}

describe("repeatTurnsBucket", () => {
  it("buckets history turns into 16/32/64/128/256/more", () => {
    expect(repeatTurnsBucket(0)).toBe("16");
    expect(repeatTurnsBucket(15)).toBe("16");
    expect(repeatTurnsBucket(16)).toBe("32");
    expect(repeatTurnsBucket(31)).toBe("32");
    expect(repeatTurnsBucket(32)).toBe("64");
    expect(repeatTurnsBucket(63)).toBe("64");
    expect(repeatTurnsBucket(64)).toBe("128");
    expect(repeatTurnsBucket(127)).toBe("128");
    expect(repeatTurnsBucket(128)).toBe("256");
    expect(repeatTurnsBucket(255)).toBe("256");
    expect(repeatTurnsBucket(256)).toBe("more");
    expect(repeatTurnsBucket(10_000)).toBe("more");
  });
});

describe("repeat-guard metrics on exact streaks", () => {
  it("increments repeatStreaksTotal (kind=exact, outcome=warned) and repeatStreakTurns", async () => {
    const { client } = makeClient();
    const turns = loopHistory("shell", { command: "ls" }, 4);
    await client.chatWithHistory(turns, undefined, { conversationId: "tel-1" });
    const text = await exposed();
    expect(sampleValue(text, "lumo_repeat_streaks_total", 'kind="exact",count="3",outcome="warned"')).toBe(1);
    // turns.length = 1 + 2*4 = 9 -> bucket "16"
    expect(sampleValue(text, "lumo_repeat_streak_turns_total", 'turns_bucket="16"')).toBe(1);
  });

  it("reports outcome=broken once the breaker arms (escalation level 3)", async () => {
    const { client } = makeClient();
    const turns = loopHistory("shell", { command: "ls" }, 4);
    for (let i = 0; i < BREAKER_ESCALATION_LEVEL; i++) {
      await client.chatWithHistory(turns, undefined, {
        conversationId: "tel-2",
      });
    }
    const text = await exposed();
    expect(sampleValue(text, "lumo_repeat_streaks_total", 'kind="exact",count="3",outcome="warned"')).toBe(2);
    expect(sampleValue(text, "lumo_repeat_streaks_total", 'kind="exact",count="3",outcome="broken"')).toBe(1);
    expect(sampleValue(text, "lumo_repeat_streak_turns_total", 'turns_bucket="16"')).toBe(3);
  });

  it("does not touch detection behaviour: same advisory wire result, no breaker", async () => {
    const { client, api } = makeClient();
    const turns = loopHistory("shell", { command: "ls" }, 4);
    await client.chatWithHistory(turns, undefined, { conversationId: "tel-3" });
    expect(api).toHaveBeenCalledTimes(1);
    const body = JSON.stringify(
      (api.mock.calls[0]?.[0] as { data?: unknown })?.data ?? {},
    );
    expect(body).toContain("[lumo-box]");
    expect(body).not.toContain("repetition_breaker");
  });
});

describe("repeat-guard metrics on near streaks", () => {
  it("increments kind=near outcome=warned for near-repeat", async () => {
    const { client } = makeClient();
    const names = ["haltM", "haltN", "haltO"];
    const turns = [user("stop it")].concat(
      ...names.map((n, i) => [
        call("halt", { command: n }, `halt__${i}`),
        result("halted"),
      ]),
    );
    await client.chatWithHistory(turns, undefined, { conversationId: "tel-4" });
    const text = await exposed();
    expect(sampleValue(text, "lumo_repeat_streaks_total", 'kind="near",count="3",outcome="warned"')).toBe(1);
  });
});

// DATA POINT (not a fix): what classifyResult does with a compaction stub.

describe("stubbed history vs repeat detection (documented data point)", () => {
  const STUB = `${TOOL_RESULT_PREFIX} shell]\n[output of 5020 chars omitted by compaction]`;

  it("documents classifyResult(stub) — stub text has no failure/inconclusive wording", () => {
    // Observed: the stub carries only a header and "[output of N chars omitted
    // by compaction]". classifyResult classifies that as "success" (non-empty,
    // no exit-code semantics), NOT "inconclusive" as the plan's open question
    // assumed. Recorded here as the measured data point.
    expect(classifyResult(STUB)).toBe("success");
  });

  it("detection still sees a streak of identical calls over stubbed results AND metrics increment", async () => {
    const turns = loopHistory("shell", { command: "ls" }, 4, STUB);
    const det = detectRepeatedToolCall(turns, 3);
    expect(det).not.toBeNull();
    expect(det!.count).toBe(3); // detection reports the threshold-capped trailing count

    const { client } = makeClient();
    await client.chatWithHistory(turns, undefined, { conversationId: "tel-5" });
    const text = await exposed();
    expect(sampleValue(text, "lumo_repeat_streaks_total", 'kind="exact",count="3",outcome="warned"')).toBe(1);
  });
});

// Compaction emissions.

describe("compaction stub metrics", () => {
  it("emits mode=legacy with chars_bucket on legacy-window stubbing", async () => {
    const turns = [
      { role: Role.User, content: `${TOOL_RESULT_PREFIX} bash]\n${"x".repeat(5000)}` },
      user("a"),
      user("b"),
      user("c"),
    ];
    compactTurns(turns);
    const text = await exposed();
    expect(sampleValue(text, "lumo_compaction_stubs_total", 'mode="legacy",chars_bucket="16k"')).toBe(1);
  });

  it("emits mode=budget on budget-driven stubbing", async () => {
    const budget = getRequestBudget({ window: 10_000 });
    const turns = [
      { role: Role.User, content: `${TOOL_RESULT_PREFIX} a]\n${"x".repeat(40_000)}` },
      { role: Role.User, content: `${TOOL_RESULT_PREFIX} b]\n${"x".repeat(40_000)}` },
      user("go"),
    ];
    compactTurns(turns, budget);
    const text = await exposed();
    expect(sampleValue(text, "lumo_compaction_stubs_total", 'mode="budget",chars_bucket="more"')).toBe(1);
  });

  it("emits nothing when nothing is stubbed", async () => {
    const turns = [user("only text"), user("more")];
    compactTurns(turns);
    const text = await exposed();
    expect(text).not.toMatch(/lumo_compaction_stubs_total\{/);
  });
});
