import { describe, it, expect, vi } from "vitest";
import {
  diagnoseContinuation,
  logContinuationDiagnosis,
  healContinuation,
  isBoxVoice,
} from "../../src/conversations/history-heal.js";
import { Role } from "../../src/lumo-client/index.js";
import type { Message, MessageForStore } from "../../src/conversations/types.js";
import {
  hashMessage,
  SEMANTIC_ID_HEX_CHARS,
} from "../../src/conversations/deduplication.js";

function storedMsg(role: Role, content: string): Message {
  return {
    id: `m-${Math.random().toString(36).slice(2)}`,
    conversationId: "c1" as Message["conversationId"],
    createdAt: new Date().toISOString(),
    role,
    content,
    status: "succeeded",
    // The store derives semanticId at append time (collapsed role + content
    // hash); replicate that here so the two views compare consistently.
    semanticId: hashMessage(role, content).slice(0, SEMANTIC_ID_HEX_CHARS),
  } as Message;
}

function incomingMsg(
  role: Role,
  content: string,
  id?: string,
): MessageForStore {
  return { role, content, ...(id ? { id } : {}) };
}

const STUB =
  "[System] A tool call block contained invalid JSON and was not executed. Re-issue the call with syntactically valid JSON.";
const FENCE = '```json\n{"name": "user:bash", "arguments": {}}\n```';

describe("isBoxVoice", () => {
  it("recognizes the box's corrective voices", () => {
    expect(isBoxVoice(STUB)).toBe(true);
    expect(
      isBoxVoice(
        "Note: your previous tool call went through your built-in function-calling, ...",
      ),
    ).toBe(true);
    expect(isBoxVoice("[System] Your previous reply hit the server's cap")).toBe(
      true,
    );
  });

  it("rejects model prose and empty text", () => {
    expect(isBoxVoice("Let me check the health endpoint.")).toBe(false);
    expect(isBoxVoice("")).toBe(false);
    expect(isBoxVoice(undefined)).toBe(false);
    // A quoted stub inside a longer reply is not a stub replacement.
    expect(isBoxVoice(`He said: "${STUB}" — funny.`)).toBe(false);
  });
});

describe("diagnoseContinuation", () => {
  it("empty store = valid", () => {
    const d = diagnoseContinuation([incomingMsg(Role.User, "hi")], []);
    expect(d.valid).toBe(true);
    expect(d.isPlainContinuation).toBe(true);
  });

  it("plain continuation: stored is prefix of incoming", () => {
    const stored = [storedMsg(Role.User, "a"), storedMsg(Role.Assistant, "b")];
    const incoming = stored.map((m) =>
      incomingMsg(m.role, m.content ?? "", m.semanticId),
    );
    incoming.push(incomingMsg(Role.User, "next"));
    const d = diagnoseContinuation(incoming, stored);
    expect(d.valid).toBe(true);
    expect(d.isPlainContinuation).toBe(true);
    expect(d.isTruncation).toBe(false);
  });

  it("store ahead of client view (drift duplicates): truncation", () => {
    const stored = [
      storedMsg(Role.User, "a"),
      storedMsg(Role.Assistant, "b"),
      storedMsg(Role.User, "c"),
    ];
    const incoming = stored
      .slice(0, 2)
      .map((m) => incomingMsg(m.role, m.content ?? "", m.semanticId));
    const d = diagnoseContinuation(incoming, stored);
    expect(d.valid).toBe(false);
    expect(d.isTruncation).toBe(true);
  });

  it("box-voice substitution detected and classified", () => {
    const stored = [
      storedMsg(Role.User, "setup question"),
      storedMsg(Role.Assistant, FENCE),
      storedMsg(Role.User, "next"),
    ];
    const incoming = [
      incomingMsg(Role.User, "setup question", stored[0].semanticId),
      incomingMsg(Role.Assistant, STUB),
      incomingMsg(Role.User, "next"),
    ];
    const d = diagnoseContinuation(incoming, stored);
    expect(d.valid).toBe(false);
    expect(d.stubNormalized).toEqual([1]);
    expect(d.reason).toMatch(/box-voice/i);
    expect(d.isTruncation).toBe(false);
  });

  it("genuine conflict (neither side a stub): conflict", () => {
    const stored = [storedMsg(Role.User, "a"), storedMsg(Role.Assistant, "X")];
    const incoming = [
      incomingMsg(Role.User, "a", stored[0].semanticId),
      incomingMsg(Role.Assistant, "totally different reply"),
    ];
    const d = diagnoseContinuation(incoming, stored);
    expect(d.valid).toBe(false);
    expect(d.stubNormalized).toHaveLength(0);
    expect(d.isTruncation).toBe(false);
  });

  it("zero shared prefix (client restart): conflict, no alignment", () => {
    const stored = [
      storedMsg(Role.User, "old-1"),
      storedMsg(Role.Assistant, "old-2"),
    ];
    const incoming = [
      incomingMsg(Role.User, "fresh start"),
      incomingMsg(Role.Assistant, "fresh reply"),
      incomingMsg(Role.User, "more"),
    ];
    const d = diagnoseContinuation(incoming, stored);
    expect(d.valid).toBe(false);
    expect(d.divergenceAt).toBe(0);
    expect(d.isTruncation).toBe(false);
  });
});

describe("logContinuationDiagnosis", () => {
  it("no log when valid", () => {
    logContinuationDiagnosis(undefined, diagnoseContinuation([], []));
  });
});

describe("healContinuation", () => {
  it("valid history: passthrough, no repair", () => {
    const stored = [storedMsg(Role.User, "a")];
    const incoming = [incomingMsg(Role.User, "a", stored[0].semanticId)];
    const r = healContinuation(incoming, stored);
    expect(r.repaired).toBe(false);
    expect(r.strategy).toBe("none");
    expect(r.turns).toHaveLength(1);
  });

  it("box-voice substitution: client view forwarded, counted as aligned", () => {
    const stored = [
      storedMsg(Role.User, "q"),
      storedMsg(Role.Assistant, FENCE),
      storedMsg(Role.User, "go on"),
    ];
    const incoming = [
      incomingMsg(Role.User, "q", stored[0].semanticId),
      incomingMsg(Role.Assistant, STUB),
      incomingMsg(Role.User, "go on", stored[2].semanticId),
      incomingMsg(Role.User, "NEW MESSAGE"),
    ];
    const r = healContinuation(incoming, stored);
    expect(r.repaired).toBe(true);
    expect(r.strategy).toBe("stub-normalized");
    // Wire continuity: the request is the client view.
    expect(r.turns.map((t) => t.content)).toEqual([
      "q",
      STUB,
      "go on",
      "NEW MESSAGE",
    ]);
  });

  it("store ahead (drift): client view forwarded, no store rebuild", () => {
    const stored = [
      storedMsg(Role.User, "a"),
      storedMsg(Role.Assistant, "b"),
      storedMsg(Role.User, "c"),
    ];
    const incoming = [
      incomingMsg(Role.User, "a", stored[0].semanticId),
      incomingMsg(Role.Assistant, "b", stored[1].semanticId),
    ];
    const r = healContinuation(incoming, stored);
    expect(r.strategy).toBe("store-ahead-forwarded");
    expect(r.repaired).toBe(true);
    expect(r.turns).toHaveLength(2);
    expect(r.turns.map((t) => t.content)).toEqual(["a", "b"]);
  });

  it("store ahead with new tail: diverged tails, client view forwarded", () => {
    const stored = [
      storedMsg(Role.User, "a"),
      storedMsg(Role.Assistant, "b"),
      storedMsg(Role.User, "c"),
    ];
    const incoming = [
      incomingMsg(Role.User, "a", stored[0].semanticId),
      incomingMsg(Role.Assistant, "b", stored[1].semanticId),
      incomingMsg(Role.User, "NEW MESSAGE"),
    ];
    const r = healContinuation(incoming, stored);
    // Client continued while the store carries drift extras: shared prefix
    // proves continuity, tails are disjoint. Same behaviour as a conflict
    // (forward the client view); the diagnosis reason separates them.
    expect(r.repaired).toBe(false);
    expect(r.strategy).toBe("refused-conflict");
    expect(r.turns.map((t) => t.content)).toEqual(["a", "b", "NEW MESSAGE"]);
  });

  it("genuine conflict: refused, client view forwarded", () => {
    const stored = [
      storedMsg(Role.User, "a"),
      storedMsg(Role.Assistant, "X"),
    ];
    const incoming = [
      incomingMsg(Role.User, "a", stored[0].semanticId),
      incomingMsg(Role.Assistant, "different reply"),
    ];
    const r = healContinuation(incoming, stored);
    expect(r.repaired).toBe(false);
    expect(r.strategy).toBe("refused-conflict");
    expect(r.turns).toHaveLength(2);
    expect(r.turns[1].content).toBe("different reply");
  });

  it("zero shared prefix (client restart): refused", () => {
    const stored = [
      storedMsg(Role.User, "old-1"),
      storedMsg(Role.Assistant, "old-2"),
    ];
    const incoming = [
      incomingMsg(Role.User, "fresh start"),
      incomingMsg(Role.Assistant, "fresh reply"),
      incomingMsg(Role.User, "more"),
    ];
    const r = healContinuation(incoming, stored);
    expect(r.repaired).toBe(false);
    expect(r.strategy).toBe("refused-conflict");
    expect(r.turns).toHaveLength(3);
    expect(r.turns[0].content).toBe("fresh start");
  });

  it("images survive on tail messages in the forwarded view", () => {
    const stored = [
      storedMsg(Role.User, "a"),
      storedMsg(Role.Assistant, "b"),
    ];
    const incoming = [
      incomingMsg(Role.User, "a", stored[0].semanticId),
      incomingMsg(Role.Assistant, "b", stored[1].semanticId),
      {
        ...incomingMsg(Role.User, "look"),
        images: [{ data: "abc", encrypted: true }],
      } as MessageForStore,
    ];
    const r = healContinuation(incoming, stored);
    expect(r.turns).toHaveLength(3);
    expect(r.turns[2].content).toBe("look");
    expect(r.turns[2]).toHaveProperty("images");
  });
});
