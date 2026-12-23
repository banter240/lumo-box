/**
 * Unit tests for turn compaction (src/lumo-client/compaction.ts).
 */

import { describe, it, expect, vi } from "vitest";
import {
  compactTurns,
  estimateTurnTokens,
} from "../../src/lumo-client/compaction.js";
import {
  Role,
  TOOL_RESULT_PREFIX,
  type Turn,
} from "../../src/lumo-client/types.js";

vi.mock("../../src/app/config.js", async (importOriginal) => ({
  ...(await importOriginal()),
  getCompactionConfig: vi.fn(() => ({
    enabled: true,
    keepRecentTurns: 3,
    minToolResultChars: 1000,
    advanced: { enabled: true },
  })),
}));

const longResult = (name: string, chars: number): Turn => {
  const body = "x".repeat(chars);
  return {
    role: Role.User,
    content: `${TOOL_RESULT_PREFIX} ${name}]\n${body}`,
  };
};

const textTurn = (text: string): Turn => ({
  role: Role.User,
  content: text,
});

const assistantTurn = (text: string): Turn => ({
  role: Role.Assistant,
  content: text,
});

import { getCompactionConfig } from "../../src/app/config.js";

describe("compactTurns", () => {
  it("returns the input untouched when under keepRecentTurns", () => {
    const turns = [textTurn("a"), longResult("bash", 5000)];
    expect(compactTurns(turns)).toEqual(turns);
  });

  it("stubs long tool results outside the recent window", () => {
    const turns = [
      longResult("bash", 5000),
      assistantTurn("working"),
      longResult("read", 5000),
      assistantTurn("thinking"),
      longResult("grep", 5000),
      textTurn("now do the next thing"),
    ];
    const result = compactTurns(turns);
    // keepRecentTurns=3: indices 3..5 stay identical
    expect(result[5]).toBe(turns[5]);
    expect(result[4]).toBe(turns[4]);
    expect(result[3]).toBe(turns[3]);
    // 0..2: the long tool results are stubbed, assistant turns untouched.
    // The stub reports the FULL original content length (header + body).
    expect(result[0].content).toContain("[output of 5020 chars omitted");
    expect(result[0].content).toContain("[Tool Result: bash]");
    expect(result[2].content).toContain("[output of 5020 chars omitted");
    expect(result[1]).toBe(turns[1]);
  });

  it("leaves short tool results and non-tool turns alone", () => {
    // 7 turns, window keeps the last 3: the long result at index 1 sits
    // outside the window, the short one at index 0 does too.
    const turns = [
      longResult("bash", 200),
      longResult("read", 5000),
      assistantTurn("a"),
      textTurn("b"),
      longResult("grep", 5000),
      textTurn("go"),
      textTurn("now"),
    ];
    const result = compactTurns(turns);
    expect(result[0]).toBe(turns[0]); // short result: left alone
    expect(result[1].content).toContain("[output of 5020 chars omitted");
    expect(result[2]).toBe(turns[2]);
    expect(result[4]).toBe(turns[4]); // inside the recent window
  });

  it("does not mutate the input array", () => {
    const turns = [
      longResult("bash", 5000),
      textTurn("a"),
      textTurn("b"),
      textTurn("c"),
    ];
    const snapshot = turns.map((t) => ({ ...t }));
    compactTurns(turns);
    expect(turns).toEqual(snapshot);
  });

  it("does nothing when disabled", () => {
    vi.mocked(getCompactionConfig).mockReturnValueOnce({
      enabled: false,
      keepRecentTurns: 3,
      minToolResultChars: 1000,
      advanced: { enabled: true },
    });
    const turns = [
      longResult("bash", 5000),
      textTurn("a"),
      textTurn("b"),
      textTurn("c"),
    ];
    expect(compactTurns(turns)).toBe(turns);
  });

  it("keeps a stub stubbed when the turn re-enters the recent window (cache stability)", () => {
    vi.mocked(getCompactionConfig).mockReturnValueOnce({
      enabled: true,
      keepRecentTurns: 2,
      minToolResultChars: 1000,
      advanced: { enabled: true },
    });
    const first = [longResult("bash", 5000), textTurn("a"), textTurn("b")];
    const once = compactTurns(first);
    expect(once[0].content!.length).toBeLessThan(first[0].content!.length);

    // Second request: history has GROWN, but keepRecentTurns=2 again puts
    // the old turn inside the window arithmetic. Monotone rule: the stub
    // from the first pass must survive byte-identically, or the resent
    // prefix changes shape and busts the backend prompt cache.
    const second = [...once, textTurn("c"), textTurn("d")];
    vi.mocked(getCompactionConfig).mockReturnValueOnce({
      enabled: true,
      keepRecentTurns: 2,
      minToolResultChars: 1000,
      advanced: { enabled: true },
    });
    const twice = compactTurns(second);
    expect(twice[0]).toBe(once[0]);
  });
});

// ── Native wire mode: Role.ToolResult turns must be stubbable too ─────
describe("compactTurns (native wire turns)", () => {
  const nativeResult = (chars: number): Turn => ({
    role: Role.ToolResult,
    content: "x".repeat(chars),
  });

  it("legacy mode: stubs native ToolResult turns beyond the recent window", () => {
    const turns: Turn[] = [];
    for (let i = 0; i < 10; i++) {
      turns.push(textTurn(`question ${i}`));
      turns.push(assistantTurn(`answer ${i}`));
      turns.push(nativeResult(20_000));
    }
    const out = compactTurns(turns);
    const stubbed = out.filter((t) =>
      (t.content ?? "").includes("omitted by compaction"),
    );
    expect(stubbed.length).toBeGreaterThan(0);
  });

  it("budget mode: stubs native ToolResult turns to fit the budget", () => {
    const turns: Turn[] = [];
    for (let i = 0; i < 10; i++) {
      turns.push(textTurn(`question ${i}`));
      turns.push(nativeResult(20_000));
    }
    const out = compactTurns(turns, {
      window: 100_000,
      reservedOutput: 10_000,
      calibration: 1.15,
      inputBudget: 30_000,
      keepRecentTokens: 8_000,
      compactionTargetTokens: 15_000,
    });
    const stubbed = out.filter((t) =>
      (t.content ?? "").includes("omitted by compaction"),
    );
    expect(stubbed.length).toBeGreaterThan(0);
  });

  const headedResult = (chars: number): Turn => ({
    role: Role.ToolResult,
    content: `tool output\n${"x".repeat(chars)}`,
  });

  it("budget mode: stubs down to the compaction target, not the bare wall", () => {
    const turns: Turn[] = [];
    for (let i = 0; i < 10; i++) {
      turns.push(textTurn(`question ${i}`));
      turns.push(headedResult(20_000));
    }
    const budget = {
      window: 100_000,
      reservedOutput: 10_000,
      calibration: 1.15,
      inputBudget: 30_000,
      keepRecentTokens: 8_000,
      compactionTargetTokens: 15_000,
    };
    const out = compactTurns(turns, budget);
    expect(estimateTurnTokens(out)).toBeLessThanOrEqual(15_000);
  });

  it("budget mode: force stubs old tool results even while the prompt fits", () => {
    const turns: Turn[] = [];
    for (let i = 0; i < 4; i++) {
      turns.push(textTurn(`question ${i}`));
      turns.push(headedResult(20_000));
    }
    const budget = {
      window: 100_000,
      reservedOutput: 10_000,
      calibration: 1.15,
      inputBudget: 60_000,
      keepRecentTokens: 8_000,
      compactionTargetTokens: 30_000,
    };
    expect(compactTurns(turns, budget)).toBe(turns);
    const forced = compactTurns(turns, budget, { force: true });
    expect(estimateTurnTokens(forced)).toBeLessThan(estimateTurnTokens(turns));
    // The tail inside keepRecentTokens stays verbatim.
    expect(forced[forced.length - 1]).toBe(turns[turns.length - 1]);
  });

  it("never stubs within the keepRecentTurns tail (native)", () => {
    const turns: Turn[] = [];
    for (let i = 0; i < 10; i++) {
      turns.push(textTurn(`question ${i}`));
      turns.push(nativeResult(20_000));
    }
    // keepRecentTurns=3: the last three turns stay verbatim — that is the
    // final result plus its two preceding turns.
    const out = compactTurns(turns);
    const tail = out.slice(-3);
    expect(tail.every((t) => !(t.content ?? "").includes("omitted"))).toBe(
      true,
    );
    // ...while an older native result WAS stubbed (guard against the
    // regression this suite pins: native turns were invisible to compaction).
    const stubbed = out.filter((t) =>
      (t.content ?? "").includes("omitted by compaction"),
    );
    expect(stubbed.length).toBeGreaterThan(0);
  });
});
