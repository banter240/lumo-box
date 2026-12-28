/**
 * Unit tests for the box adapter around the vendored upstream compaction
 * engine (src/lumo-client/upstream-compaction.ts), the turn estimator and
 * client compaction detection.
 */

import { describe, it, expect } from "vitest";
import {
  compactTurnChain,
  estimateTurnChainTokens,
  turnsToMessages,
} from "../../src/lumo-client/upstream-compaction.js";
import {
  estimateTurnTokens,
  hasLargeClientCheckpoint,
} from "../../src/lumo-client/compaction.js";
import {
  classifyClientHistoryChange,
  noteClientCompactionState,
  __resetClientCompactionForTest,
} from "../../src/lumo-client/client-compaction.js";
import {
  isCompactionSummaryRequest,
  LUMO_COMPACTION_PROMPT_OPENING,
} from "../../src/lumo-client/compaction-formats.js";
import {
  clearPendingAdvancedCompaction,
  hasPendingAdvancedCompaction,
  markPendingAdvancedCompaction,
  __resetCompactionCheckpointsForTest,
} from "../../src/lumo-client/compaction-checkpoint.js";
import { buildCompactionPrompt } from "@lumo/llm/compaction/prompt.js";
import { Role, type Turn } from "../../src/lumo-client/types.js";

const user = (text: string): Turn => ({ role: Role.User, content: text });
const assistant = (text: string): Turn => ({
  role: Role.Assistant,
  content: text,
});
const toolResult = (chars: number): Turn => ({
  role: Role.ToolResult,
  content: "x".repeat(chars),
});

describe("upstream compaction adapter", () => {
  it("maps Turn[] to upstream messages one-to-one", () => {
    const turns = [user("hi"), assistant("ok"), toolResult(100)];
    const msgs = turnsToMessages(turns);
    expect(msgs).toHaveLength(3);
    expect(msgs[0].id).toBe("turn-0");
    expect(msgs[2].blocks?.[0].type).toBe("tool_result");
  });

  it("compacts a long chain with the offline transcript path (no summarizer)", async () => {
    const turns: Turn[] = [user("start")];
    for (let i = 0; i < 30; i++) {
      turns.push(user(`question ${i}`));
      turns.push(toolResult(4_000));
      turns.push(assistant(`answer ${i} `.repeat(20)));
    }
    turns.push(user("latest question"));
    const outcome = await compactTurnChain(turns, {
      targetTokens: 2_000,
      keepRecentTokenBudget: 1_500,
    });
    // Summary turn replaces the head, the tail survives verbatim.
    expect(outcome.turns[0].role).toBe(Role.System);
    expect(outcome.turns.length).toBeLessThan(turns.length);
    expect(outcome.result.summarizedMessageIds.length).toBeGreaterThan(0);
    expect(outcome.result.keptMessageIds.length).toBeGreaterThan(0);
    // The kept tail is the end of the original chain.
    const keptContents = outcome.turns.slice(1).map((t) => t.content);
    expect(keptContents[keptContents.length - 1]).toBe("latest question");
  });

  it("uses the injected summarizer for the LLM step and puts its text in the summary turn", async () => {
    const turns: Turn[] = [];
    for (let i = 0; i < 40; i++) {
      turns.push(user(`q${i} `.repeat(50)));
      turns.push(assistant(`a${i} `.repeat(50)));
    }
    let called = 0;
    const outcome = await compactTurnChain(turns, {
      targetTokens: 500,
      keepRecentTokenBudget: 500,
      summarize: async (transcript) => {
        called += 1;
        expect(transcript.length).toBeGreaterThan(0);
        return "SUMMARY TEXT";
      },
    });
    expect(called).toBe(1);
    expect(outcome.result.stats.usedLlmSummary).toBe(true);
    expect(outcome.turns[0].content).toBe("SUMMARY TEXT");
  });

  it("matches upstream chain token estimate", () => {
    const turns = [user("a".repeat(400)), toolResult(800)];
    expect(estimateTurnChainTokens(turns)).toBe(300);
    expect(estimateTurnTokens(turns)).toBeGreaterThan(0);
  });

  it("carries a prior box summary into the next fold", async () => {
    const turns: Turn[] = [user("start")];
    for (let i = 0; i < 30; i++) {
      turns.push(user(`question ${i}`));
      turns.push(toolResult(4_000));
      turns.push(assistant(`answer ${i} `.repeat(20)));
    }
    turns.push(user("latest question"));
    let transcript = "";
    const outcome = await compactTurnChain(turns, {
      targetTokens: 2_000,
      keepRecentTokenBudget: 1_500,
      priorSummary: "OLD BOX SUMMARY",
      summarize: async (t) => {
        transcript = t;
        return "NEW SUMMARY";
      },
    });
    expect(transcript).toContain("Summary of earlier conversation:");
    expect(transcript).toContain("OLD BOX SUMMARY");
    expect(outcome.turns[0].content).toBe("NEW SUMMARY");
    // The carried summary is an input, not a stacked output: one summary
    // turn replaces the head, the tail survives verbatim.
    expect(outcome.turns[0].role).toBe(Role.System);
    expect(outcome.turns.filter((t) => t.role === Role.System)).toHaveLength(1);
    expect(outcome.turns.at(-1)?.content).toBe("latest question");
  });

  it("without a prior summary the transcript carries no prior heading", async () => {
    const turns: Turn[] = [user("start")];
    for (let i = 0; i < 12; i++) {
      turns.push(user(`question ${i}`));
      turns.push(toolResult(4_000));
      turns.push(assistant(`answer ${i} `.repeat(20)));
    }
    turns.push(user("latest question"));
    let transcript = "";
    await compactTurnChain(turns, {
      targetTokens: 1_500,
      keepRecentTokenBudget: 1_000,
      summarize: async (t) => {
        transcript = t;
        return "S";
      },
    });
    expect(transcript).not.toContain("Summary of earlier conversation:");
  });
});

describe("client compaction detection", () => {
  it("detects a turn rewritten in place", () => {
    __resetClientCompactionForTest();
    const before = [user("a"), toolResult(5000), assistant("ok")];
    noteClientCompactionState("c1", before);
    expect(classifyClientHistoryChange("c1", before)).toBe("none");
    const after = [user("a"), toolResult(90), assistant("ok")];
    expect(classifyClientHistoryChange("c1", after)).toBe("compaction");
  });

  it("detects any client placeholder wording without a fixed marker list", () => {
    __resetClientCompactionForTest();
    const before = [user("a"), toolResult(5000)];
    noteClientCompactionState("c2", before);
    const after = [
      user("a"),
      {
        role: Role.ToolResult,
        content: "[old output cleared by some other client]",
      },
    ];
    expect(classifyClientHistoryChange("c2", after)).toBe("compaction");
  });

  it("detects a collapsed head", () => {
    __resetClientCompactionForTest();
    const before = [user("a"), assistant("one"), user("two")];
    noteClientCompactionState("c3", before);
    const after = [
      { role: Role.System, content: "[Conversation summary]\n..." },
      user("two"),
    ];
    expect(classifyClientHistoryChange("c3", after)).toBe("compaction");
  });

  it("does not read a cold-start history carrying a checkpoint as compaction", () => {
    __resetClientCompactionForTest();
    // After a restart the remembered state is empty; a harness that keeps its
    // summary as the first turn (OpenCode) sends it with the full history.
    const long = [
      { role: Role.System, content: "sys" },
      user("<conversation-checkpoint>\nsummary"),
      assistant("ok"),
      user("question"),
      assistant("answer"),
    ];
    expect(classifyClientHistoryChange("cold1", long)).toBe("none");
    expect(classifyClientHistoryChange("cold2", [user("plain")])).toBe("none");
  });

  it("classifies a cold-start history that is only a summary as compaction", () => {
    __resetClientCompactionForTest();
    const bare = [
      { role: Role.System, content: "sys" },
      user("<conversation-checkpoint>\nsummary"),
    ];
    expect(classifyClientHistoryChange("cold3", bare)).toBe("compaction");
  });

  it("recognises the Lumo web/desktop and Lumo Code summary shapes", () => {
    __resetClientCompactionForTest();
    const before = [user("a"), assistant("one"), user("two"), assistant("ok")];
    noteClientCompactionState("l1", before);
    // Lumo Code restarts the history from its summary user turn.
    const lumoCode = [
      {
        role: Role.User,
        content:
          "[Conversation summary — earlier messages were condensed to fit the context window. Treat the following as an accurate record of the prior conversation.]\n\nrecord",
      },
    ];
    expect(classifyClientHistoryChange("l1", lumoCode)).toBe("compaction");
  });

  it("classifies a reset to a bare checkpoint as compaction, not rewind", () => {
    __resetClientCompactionForTest();
    const before = [user("a"), assistant("one"), user("two"), assistant("ok")];
    noteClientCompactionState("r2", before);
    const checkpoint = [
      { role: Role.System, content: "sys" },
      user("<conversation-checkpoint>\nsummary"),
    ];
    expect(classifyClientHistoryChange("r2", checkpoint)).toBe("compaction");
  });

  it("recognises the compaction-summary request turns", () => {
    expect(
      isCompactionSummaryRequest([
        user(
          "Update the existing checkpoint in the conversation above into one consolidated summary.\n\nNewer history",
        ),
      ]),
    ).toBe(true);
    expect(
      isCompactionSummaryRequest([
        user(
          "You MUST summarize the conversation above into a structured summary that will be given to another agent.",
        ),
      ]),
    ).toBe(true);
    // Lumo web/desktop and Lumo Code ask with the upstream compaction prompt.
    expect(
      isCompactionSummaryRequest([
        user(
          "You are compacting a conversation to fit within a context window. Do NOT continue the conversation, answer the user, or call any tools.",
        ),
      ]),
    ).toBe(true);
    expect(
      isCompactionSummaryRequest([
        user(
          "You are compacting a conversation between a user and a coding agent to fit within a context window.",
        ),
      ]),
    ).toBe(true);
    expect(isCompactionSummaryRequest([user("normal question")])).toBe(false);
  });

  it("pins the Lumo compaction request to the upstream prompt opening", () => {
    // The box recognises the helper call by this opening only; if upstream
    // rewords the preamble the pin fails here instead of the box silently
    // storing summary replies.
    expect(buildCompactionPrompt("transcript")).toMatch(
      new RegExp(`^${LUMO_COMPACTION_PROMPT_OPENING}\\b`),
    );
  });

  it("classifies a prefix cut as rewind, not compaction", () => {
    __resetClientCompactionForTest();
    const before = [user("a"), assistant("one"), user("two"), assistant("ok")];
    noteClientCompactionState("r1", before);
    // Session revert: history cut back to the first exchange…
    expect(classifyClientHistoryChange("r1", before.slice(0, 2))).toBe(
      "rewind",
    );
    // …and the follow-up user message after the revert.
    expect(
      classifyClientHistoryChange("r1", [...before.slice(0, 2), user("other")]),
    ).toBe("rewind");
    // Longer follow-up after the revert is no longer a pure cut.
    expect(
      classifyClientHistoryChange("r1", [
        ...before.slice(0, 2),
        user("other"),
        assistant("reply"),
      ]),
    ).toBe("compaction");
    // Rewinds are still a history change for the store reset.
    expect(classifyClientHistoryChange("r1", before.slice(0, 2))).toBe(
      "rewind",
    );
  });

  it("ignores the normal growing tail and a varying system prompt", () => {
    __resetClientCompactionForTest();
    const before = [
      { role: Role.System, content: "sys v1" },
      user("a"),
      assistant("ok"),
    ];
    noteClientCompactionState("c4", before);
    const after = [
      { role: Role.System, content: "sys v2" },
      user("a"),
      assistant("ok"),
      toolResult(5000),
    ];
    expect(classifyClientHistoryChange("c4", after)).toBe("none");
  });

  it("does not read two interleaved in-flight requests as a compaction", () => {
    __resetClientCompactionForTest();
    const base = [user("a"), assistant("one")];
    const branchA = [...base, user("question A"), assistant("answer A")];
    const branchB = [...base, user("question B")];
    noteClientCompactionState("p1", base);
    // Main request grows the history…
    noteClientCompactionState("p1", branchA);
    // …and a companion request arrives with the other variant. Neither is a
    // rewrite: both extend the shared prefix.
    expect(classifyClientHistoryChange("p1", branchB)).toBe("none");
    noteClientCompactionState("p1", branchB);
    expect(classifyClientHistoryChange("p1", branchA)).toBe("none");
  });

  it("still reports a real compaction after interleaved requests", () => {
    __resetClientCompactionForTest();
    const base = [user("a"), assistant("one")];
    const branchA = [...base, user("question A"), assistant("answer A")];
    const branchB = [...base, user("question B")];
    noteClientCompactionState("p2", base);
    noteClientCompactionState("p2", branchA);
    noteClientCompactionState("p2", branchB);
    const rewritten = [
      { role: Role.System, content: "sys" },
      user("<conversation-checkpoint>\nsummary"),
      assistant("new reply"),
    ];
    expect(classifyClientHistoryChange("p2", rewritten)).toBe("compaction");
  });

  it("keeps a pending compaction marker until the box pass clears it", () => {
    __resetClientCompactionForTest();
    __resetCompactionCheckpointsForTest();
    expect(hasPendingAdvancedCompaction("k1")).toBe(false);
    markPendingAdvancedCompaction("k1");
    expect(hasPendingAdvancedCompaction("k1")).toBe(true);
    // Survives until the box actually ran its pass (or gave up on it).
    expect(hasPendingAdvancedCompaction("k1")).toBe(true);
    clearPendingAdvancedCompaction("k1");
    expect(hasPendingAdvancedCompaction("k1")).toBe(false);
    // Rewrites of an unrelated conversation do not touch the marker.
    markPendingAdvancedCompaction("k2");
    clearPendingAdvancedCompaction("other");
    expect(hasPendingAdvancedCompaction("k2")).toBe(true);
  });
});

describe("client checkpoint folding", () => {
  it("flags only large checkpoint turns", () => {
    const small = user("<conversation-checkpoint>\nshort record");
    const large = user(
      `<conversation-checkpoint>\n${"detail ".repeat(20_000)}`,
    );
    expect(hasLargeClientCheckpoint([small, assistant("ok")])).toBe(false);
    expect(hasLargeClientCheckpoint([large, assistant("ok")])).toBe(true);
    expect(hasLargeClientCheckpoint([user("plain question")])).toBe(false);
  });

  it("recognises every harness's summary turn, not just OpenCode's", () => {
    const summary = (role: Role) => ({
      role,
      content: `[Conversation summary — earlier messages were condensed to fit the context window. Treat the following as an accurate record of the prior conversation.]\n\n${"detail ".repeat(20_000)}`,
    });
    // Lumo web/desktop (system turn) and Lumo Code (user turn)
    expect(hasLargeClientCheckpoint([summary(Role.System), user("next")])).toBe(
      true,
    );
    expect(
      hasLargeClientCheckpoint([summary(Role.User), assistant("ok")]),
    ).toBe(true);
    // A large tool result or plain message is not a summary.
    expect(hasLargeClientCheckpoint([toolResult(200_000), user("next")])).toBe(
      false,
    );
  });

  it("folds a large checkpoint into the LLM summary even when cheaper strategies fit", async () => {
    // The chain fits the head budget after clear_tool_results alone; without
    // the force flag the engine would copy the checkpoint verbatim.
    const checkpoint = user(
      `<conversation-checkpoint>\n${"detail ".repeat(30_000)}`,
    );
    const turns: Turn[] = [
      checkpoint,
      toolResult(200_000),
      assistant("done"),
      user("next step"),
      assistant("ok"),
      user("latest question"),
    ];
    let called = 0;
    const outcome = await compactTurnChain(turns, {
      targetTokens: 200_000,
      keepRecentTokenBudget: 1_000,
      summarize: async () => {
        called += 1;
        return "FOLDED SUMMARY";
      },
      forceLlmSummary: hasLargeClientCheckpoint(turns),
    });
    expect(called).toBe(1);
    expect(outcome.result.stats.usedLlmSummary).toBe(true);
    expect(outcome.turns[0].content).toBe("FOLDED SUMMARY");
  });

  it("keeps the transcript path when no large checkpoint is present", async () => {
    const turns: Turn[] = [user("start")];
    for (let i = 0; i < 4; i++) {
      turns.push(toolResult(40_000));
      turns.push(assistant("done"));
    }
    turns.push(user("latest question"));
    let called = 0;
    // The head starts over budget, clear_tool_results alone brings it under
    // the head budget, so the LLM step is not needed here.
    const outcome = await compactTurnChain(turns, {
      targetTokens: 30_000,
      keepRecentTokenBudget: 1_000,
      summarize: async () => {
        called += 1;
        return "SHOULD NOT RUN";
      },
      forceLlmSummary: hasLargeClientCheckpoint(turns),
    });
    expect(called).toBe(0);
    expect(outcome.result.stats.usedLlmSummary).toBe(false);
  });
});
