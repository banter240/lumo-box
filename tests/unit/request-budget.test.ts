/**
 * Unit tests for the ported webapp request budget model
 * (src/lumo-client/request-budget.ts) and the budget-driven
 * compaction path (src/lumo-client/compaction.ts).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  DEFAULT_CALIBRATION,
  getCalibration,
  getRequestBudget,
  getReservedOutputTokens,
  parseRequestedTokens,
  recordOverflow,
  recordPromptUsage,
  resolveRequestBudget,
  __resetCalibrationForTest,
} from "../../src/lumo-client/request-budget.js";
import { compactTurns } from "../../src/lumo-client/compaction.js";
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
  })),
}));

const longResult = (name: string, chars: number): Turn => ({
  role: Role.User,
  content: `${TOOL_RESULT_PREFIX} ${name}]\n${"x".repeat(chars)}`,
});

const textTurn = (text: string): Turn => ({
  role: Role.User,
  content: text,
});

describe("request budget model (upstream requestBudget.ts parity)", () => {
  it("reserves output tokens: ratio floor vs absolute floor", () => {
    // Large window: 10% dominates
    expect(getReservedOutputTokens(200_000, false)).toBe(20_000);
    // Small window: 8k floor dominates, clamped by the 25% cap
    expect(getReservedOutputTokens(10_000, false)).toBe(2_500);
    // Reasoning floor
    expect(getReservedOutputTokens(200_000, true)).toBe(25_000);
  });

  it("divides the input budget by the calibration ratio", () => {
    const plain = getRequestBudget({ window: 100_000 });
    const calibrated = getRequestBudget({ window: 100_000, calibration: 2 });
    expect(plain.calibration).toBe(DEFAULT_CALIBRATION);
    // 100k - 10k reserve = 90k; /1.15 vs /2
    expect(calibrated.inputBudget).toBe(
      Math.floor(Math.floor((100_000 - 10_000) / 2)),
    );
    expect(plain.inputBudget).toBeGreaterThan(calibrated.inputBudget);
  });

  it("keeps the upstream ratios for tail and target", () => {
    const budget = getRequestBudget({ window: 100_000 });
    expect(budget.keepRecentTokens).toBe(Math.round(budget.inputBudget * 0.2));
    expect(budget.compactionTargetTokens).toBe(
      Math.round(budget.inputBudget * 0.5),
    );
  });

  it("falls back to the constant window when the model table is empty", () => {
    const budget = resolveRequestBudget({ modelTier: "auto" });
    expect(budget.window).toBeGreaterThan(0);
  });
});

describe("calibration (upstream requestCalibration.ts parity)", () => {
  beforeEach(() => __resetCalibrationForTest());

  it("starts at the default and blends samples EMA-style", () => {
    expect(getCalibration("c1")).toBe(DEFAULT_CALIBRATION);
    recordPromptUsage("c1", 100, 150);
    // First sample wins outright
    expect(getCalibration("c1")).toBeCloseTo(1.5);
    recordPromptUsage("c1", 100, 200);
    // 1.5*(0.5) + 2.0*(0.5)
    expect(getCalibration("c1")).toBeCloseTo(1.75);
  });

  it("clamps to [1, 2]", () => {
    recordPromptUsage("c1", 100, 1_000);
    expect(getCalibration("c1")).toBe(2);
    recordPromptUsage("c2", 1_000, 100);
    expect(getCalibration("c2")).toBe(1);
  });

  it("parses vLLM overflow messages", () => {
    expect(
      parseRequestedTokens(
        "maximum context length is 131072 tokens. However, you requested 140000 tokens (139000 in the messages, 1000 in the completion)",
      ),
    ).toBe(139_000);
    expect(
      parseRequestedTokens("you requested 500 tokens somewhere"),
    ).toBe(500);
    expect(parseRequestedTokens("no numbers here")).toBeUndefined();
  });

  it("records overflow with the real figure when present, else steps ×1.25", () => {
    recordOverflow("c1", 100, "requested 140000 tokens (139000 in the messages)");
    expect(getCalibration("c1")).toBe(2); // clamped from 1390
    recordOverflow("c2", 100);
    expect(getCalibration("c2")).toBeCloseTo(DEFAULT_CALIBRATION * 1.25);
  });

  it("raises the calibration across overflow samples monotonically", () => {
    const before = getCalibration("c1");
    recordOverflow("c1", 100, undefined);
    const after = getCalibration("c1");
    expect(after).toBeGreaterThanOrEqual(before);
  });
});

describe("budget-driven compaction", () => {
  beforeEach(() => __resetCalibrationForTest());

  it("returns turns untouched when under the input budget", () => {
    const turns = [longResult("bash", 5_000), textTurn("next please")];
    const budget = getRequestBudget({ window: 200_000 });
    expect(compactTurns(turns, budget)).toBe(turns);
  });

  it("stubs oldest-first until the estimate fits", () => {
    // Tiny window forces stubbing of everything stubbable
    const budget = getRequestBudget({ window: 10_000 });
    const turns = [
      longResult("a", 40_000),
      longResult("b", 40_000),
      textTurn("go"),
    ];
    const result = compactTurns(turns, budget);
    expect(result[0].content).toContain("[output of ");
    expect(result[1].content).toContain("[output of ");
    expect(result[2]).toBe(turns[2]);
  });

  it("never stubs within the keepRecentTokens tail", () => {
    // window 10k: inputBudget ≈ 6521, keepRecentTokens ≈ 1304 — the 4k-char
    // recent result (~1000 tokens) fits the tail, the 40k one does not.
    const budget = getRequestBudget({ window: 10_000 });
    const turns = [
      longResult("old", 40_000),
      longResult("recent", 4_000),
      textTurn("q"),
    ];
    const result = compactTurns(turns, budget);
    // The last tool result (within the ~20% tail) stays verbatim…
    expect(result[1]).toBe(turns[1]);
    // …but old ones got stubbed. Over-budget with the tail intact is OK:
    // the boundary compaction step owns the deeper cut.
    expect(result[0].content).toContain("[output of ");
  });

  it("is monotone: a stub survives even when back inside the tail", () => {
    const budget = getRequestBudget({ window: 10_000 });
    const turns = [longResult("a", 40_000), textTurn("q")];
    const once = compactTurns(turns, budget);
    expect(once[0].content).toContain("[output of ");
    // Huge window: nothing is over budget anymore, but the stub persists
    const relaxed = getRequestBudget({ window: 1_000_000 });
    const twice = compactTurns(once, relaxed);
    expect(twice[0]).toBe(once[0]);
  });

  it("does not stub short tool results even over budget", () => {
    const budget = getRequestBudget({ window: 10_000 });
    const turns = [
      { role: Role.User, content: `${TOOL_RESULT_PREFIX} tiny]\nsmall` },
      textTurn("q"),
    ];
    const result = compactTurns(turns, budget);
    expect(result[0]).toBe(turns[0]);
  });
});
