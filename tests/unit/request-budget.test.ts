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
  normalizePromptTokens,
  parseRequestedTokens,
  recordCalibratedPromptUsage,
  recordOverflow,
  recordPromptUsage,
  resolveRequestBudget,
} from "../../src/lumo-client/request-budget.js";
import {
  compactTurns,
  estimateTurnTokens,
  shouldRunSummaryCompaction,
} from "../../src/lumo-client/compaction.js";
import {
  buildCheckpointCandidate,
  dropCompactionCheckpoint,
  dropPriorCompactionSummary,
  getPriorCompactionSummary,
  getReusableCompaction,
  storeCompactionCheckpoint,
  __resetCompactionCheckpointsForTest,
} from "../../src/lumo-client/compaction-checkpoint.js";
import { getCompactionConfig } from "../../src/app/config.js";
import {
  Role,
  TOOL_RESULT_PREFIX,
  type Turn,
} from "../../src/lumo-client/types.js";
import { compactionConfig } from "../helpers/compaction-config.js";

const user = (content: string): Turn => ({ role: Role.User, content });
const assistant = (content: string): Turn => ({
  role: Role.Assistant,
  content,
});

vi.mock("../../src/app/config.js", async (importOriginal) => ({
  ...(await importOriginal()),
  getCompactionConfig: vi.fn(() => compactionConfig()),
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
  // Calibration is upstream module state without a reset hook; each test uses
  // its own conversation ids.
  it("starts at the default and blends samples EMA-style", () => {
    expect(getCalibration("fresh")).toBe(DEFAULT_CALIBRATION);
    recordPromptUsage("c1", 100, 150);
    expect(getCalibration("c1")).toBeCloseTo(1.5);
    recordPromptUsage("c1", 100, 200);
    expect(getCalibration("c1")).toBeCloseTo(1.75);
  });

  it("clamps to [1, 2]", () => {
    recordPromptUsage("clamp-high", 100, 1_000);
    expect(getCalibration("clamp-high")).toBe(2);
    recordPromptUsage("clamp-low", 1_000, 100);
    expect(getCalibration("clamp-low")).toBe(1);
  });

  it("parses vLLM overflow messages", () => {
    expect(
      parseRequestedTokens(
        "maximum context length is 131072 tokens. However, you requested 140000 tokens (139000 in the messages, 1000 in the completion)",
      ),
    ).toBe(139_000);
    expect(parseRequestedTokens("you requested 500 tokens somewhere")).toBe(
      500,
    );
    expect(parseRequestedTokens("no numbers here")).toBeUndefined();
  });

  it("parses Lumo 2.0 overflow wording", () => {
    const message =
      "This model's maximum context length is 524288 tokens. However, your " +
      "prompt contains 622285 input tokens, which exceeds this limit even " +
      "without any output tokens. Please reduce the length of the input " +
      "prompt. (parameter=input_tokens, value=622285)";
    expect(parseRequestedTokens(message)).toBe(622_285);
    expect(
      parseRequestedTokens("prompt contains 512000 input tokens, too long"),
    ).toBe(512_000);
    expect(parseRequestedTokens("(parameter=input_tokens, value=400000)")).toBe(
      400_000,
    );
  });

  it("records overflow with the real figure when present, else steps ×1.25", () => {
    recordOverflow(
      "ov-real",
      100,
      "requested 140000 tokens (139000 in the messages)",
    );
    expect(getCalibration("ov-real")).toBe(2); // clamped from 1390
    recordOverflow("ov-step", 100);
    expect(getCalibration("ov-step")).toBeCloseTo(DEFAULT_CALIBRATION * 1.25);
  });

  it("raises the calibration across overflow samples monotonically", () => {
    recordOverflow("ov-mono", 100, undefined);
    const before = getCalibration("ov-mono");
    recordOverflow("ov-mono", 100, undefined);
    const after = getCalibration("ov-mono");
    expect(after).toBeGreaterThanOrEqual(before);
  });
});

describe("calibration outlier guard", () => {
  it("scales multiplied prompt_tokens back down and keeps learning", () => {
    expect(recordCalibratedPromptUsage("guard-ok", 100_000, 113_000)).toBe(
      true,
    );
    expect(getCalibration("guard-ok")).toBeCloseTo(1.13);
    // Backend books the same prompt 3x: normalized to 1.13, not blended at 3.39.
    expect(recordCalibratedPromptUsage("guard-ok", 100_000, 339_000)).toBe(
      true,
    );
    expect(getCalibration("guard-ok")).toBeCloseTo(1.13);
    // A 2x sample with slight growth still moves the calibration a little.
    expect(recordCalibratedPromptUsage("guard-ok", 100_000, 240_000)).toBe(
      true,
    );
    expect(getCalibration("guard-ok")).toBeGreaterThan(1.13);
    expect(getCalibration("guard-ok")).toBeLessThan(1.4);
  });

  it("scales multiplied prompt_tokens for clients, leaves real ones alone", () => {
    expect(normalizePromptTokens(339_000, 100_000, 1.13)).toBe(113_000);
    expect(normalizePromptTokens(226_000, 100_000, 1.13)).toBe(113_000);
    expect(normalizePromptTokens(113_000, 100_000, 1.13)).toBe(113_000);
    // Not a near-exact multiple: untouched, including the original number.
    expect(normalizePromptTokens(150_000, 100_000, 1.13)).toBe(150_000);
    expect(normalizePromptTokens(0, 100_000, 1.13)).toBe(0);
  });

  it("drops a sample that stays implausible after normalization", () => {
    expect(recordCalibratedPromptUsage("guard-drop", 100_000, 115_000)).toBe(
      true,
    );
    expect(recordCalibratedPromptUsage("guard-drop", 100_000, 280_000)).toBe(
      false,
    );
    expect(getCalibration("guard-drop")).toBeCloseTo(1.15);
  });
});

describe("summary compaction trigger (advanced compaction)", () => {
  const budget = getRequestBudget({ window: 200_000 });

  it("runs at the hard wall even with advanced compaction off", () => {
    vi.mocked(getCompactionConfig).mockReturnValueOnce(
      compactionConfig({ advanced: { enabled: false } }),
    );
    expect(shouldRunSummaryCompaction(budget.inputBudget - 1, budget)).toBe(
      false,
    );
    expect(shouldRunSummaryCompaction(budget.inputBudget + 1, budget)).toBe(
      true,
    );
  });

  it("never compacts ahead of the client below the hard wall", () => {
    // Only two triggers exist: the hard wall and a client compaction. A
    // nearly full prompt without either stays untouched — the client owns
    // its own trigger.
    vi.mocked(getCompactionConfig).mockReturnValueOnce(compactionConfig());
    expect(shouldRunSummaryCompaction(budget.inputBudget - 1, budget)).toBe(
      false,
    );
    expect(
      shouldRunSummaryCompaction(budget.inputBudget - 1, budget, {
        clientCompacted: false,
      }),
    ).toBe(false);
    expect(shouldRunSummaryCompaction(budget.inputBudget + 1, budget)).toBe(
      true,
    );
  });

  it("triggers after a client compaction when there is something to fold", () => {
    vi.mocked(getCompactionConfig).mockReturnValue(compactionConfig());
    expect(
      shouldRunSummaryCompaction(budget.compactionTargetTokens + 1, budget, {
        clientCompacted: false,
      }),
    ).toBe(false);
    expect(
      shouldRunSummaryCompaction(budget.compactionTargetTokens + 1, budget, {
        clientCompacted: true,
      }),
    ).toBe(true);
    // A large client checkpoint is folded even below the target: it keeps
    // riding every later request and grows across client compactions.
    expect(
      shouldRunSummaryCompaction(budget.compactionTargetTokens - 1, budget, {
        clientCompacted: true,
        hasLargeCheckpoint: true,
      }),
    ).toBe(true);
    // A history the client just compacted down to a small checkpoint has
    // nothing to fold; an engine pass would fail as a no-op.
    expect(
      shouldRunSummaryCompaction(budget.compactionTargetTokens - 1, budget, {
        clientCompacted: true,
        hasLargeCheckpoint: false,
      }),
    ).toBe(false);
  });

  it("does not re-trigger below the hard wall while a checkpoint is reused", () => {
    vi.mocked(getCompactionConfig).mockReturnValueOnce(compactionConfig());
    // A reused checkpoint is already compacted; without a fresh client
    // compaction only the hard wall may trigger again.
    expect(
      shouldRunSummaryCompaction(budget.inputBudget - 1, budget, {
        clientCompacted: false,
      }),
    ).toBe(false);
    expect(shouldRunSummaryCompaction(budget.inputBudget + 1, budget)).toBe(
      true,
    );
    expect(
      shouldRunSummaryCompaction(budget.compactionTargetTokens + 1, budget, {
        clientCompacted: true,
      }),
    ).toBe(true);
  });
});

describe("compaction checkpoint", () => {
  it("reuses the summary while the client keeps appending", () => {
    __resetCompactionCheckpointsForTest();
    const history: Turn[] = [user("a"), assistant("b"), user("c")];
    const summary: Turn = { role: Role.System, content: "SUMMARY" };
    storeCompactionCheckpoint("cp1", history, summary, 2);
    expect(getReusableCompaction("cp1", history)).toEqual({
      summaryTurn: summary,
      keptStart: 2,
    });
    const grown = [...history, assistant("d"), user("e")];
    expect(getReusableCompaction("cp1", grown)).toEqual({
      summaryTurn: summary,
      keptStart: 2,
    });
  });

  it("drops the checkpoint when the client rewrites its history", () => {
    __resetCompactionCheckpointsForTest();
    const history: Turn[] = [user("a"), assistant("b"), user("c")];
    storeCompactionCheckpoint(
      "cp2",
      history,
      { role: Role.System, content: "S" },
      2,
    );
    const rewritten: Turn[] = [user("a"), assistant("changed"), user("c")];
    expect(getReusableCompaction("cp2", rewritten)).toBeUndefined();
  });

  it("forgets the checkpoint explicitly on a client compaction or rewind", () => {
    __resetCompactionCheckpointsForTest();
    const history: Turn[] = [user("a"), assistant("b"), user("c")];
    storeCompactionCheckpoint(
      "cp3",
      history,
      { role: Role.System, content: "S" },
      2,
    );
    dropCompactionCheckpoint("cp3");
    expect(getReusableCompaction("cp3", history)).toBeUndefined();
  });

  it("keeps the prior summary across a client compaction, drops it on a rewind", () => {
    __resetCompactionCheckpointsForTest();
    const history: Turn[] = [user("a"), assistant("b"), user("c")];
    storeCompactionCheckpoint(
      "cp4",
      history,
      { role: Role.System, content: "BOX SUMMARY" },
      2,
    );
    expect(getPriorCompactionSummary("cp4")).toBe("BOX SUMMARY");
    dropCompactionCheckpoint("cp4");
    expect(getPriorCompactionSummary("cp4")).toBe("BOX SUMMARY");
    dropPriorCompactionSummary("cp4");
    expect(getPriorCompactionSummary("cp4")).toBeUndefined();
  });

  it("builds the reused candidate from the stubbed tail, not the raw turns", () => {
    const summary: Turn = { role: Role.System, content: "SUMMARY" };
    const raw: Turn[] = [
      longResult("old", 40_000),
      assistant("done"),
      textTurn("go on"),
      textTurn("now"),
    ];
    const compressed: Turn[] = [
      {
        ...raw[0],
        content: `${raw[0].content.split("\n")[0]}\n[output of 40030 chars omitted by compaction]`,
      },
      raw[1],
      raw[2],
      raw[3],
    ];
    const candidate = buildCheckpointCandidate(summary, 2, compressed, raw);
    expect(candidate[0]).toBe(summary);
    // Tail starts at keptStart=2 and keeps the stubbed view's indices.
    expect(candidate[1]).toBe(raw[2]);
    expect(candidate[2]).toBe(raw[3]);
    // A shorter compressed copy (boundary cut applied) falls back to raw.
    const fallback = buildCheckpointCandidate(
      summary,
      2,
      compressed.slice(1),
      raw,
    );
    expect(fallback[1]).toBe(raw[2]);
  });
});

describe("budget-driven compaction", () => {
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

  it("stubs single-line tool output by capping the kept header", () => {
    // Minified bundles and JSON blobs have no newline: an uncapped "header"
    // kept the entire body and the stub did not shrink anything.
    const budget = getRequestBudget({ window: 10_000 });
    const turns = [
      { role: Role.ToolResult, content: "x".repeat(40_000) },
      textTurn("go"),
    ];
    const result = compactTurns(turns, budget);
    expect(result[0].content!.length).toBeLessThan(400);
    expect(result[0].content).toContain("[output of 40000 chars omitted");
  });

  it("estimates on the webapp basis: chars/4 + images, no per-turn envelope", () => {
    // Hundreds of stubbed turns used to add 60 tokens each on top of
    // chars/4, pushing a history that fits the real window far past the
    // budget and folding it at ~40% of the real usage.
    const turns = Array.from({ length: 400 }, (_, i) =>
      i % 2 === 0
        ? { role: Role.User, content: "x".repeat(40) }
        : { role: Role.ToolResult, content: "x".repeat(40) },
    );
    const content = 400 * 40;
    expect(estimateTurnTokens(turns)).toBe(4_000 + Math.ceil(content / 4));
  });
});
