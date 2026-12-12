import { describe, it, expect } from "vitest";
import { toOpenAiFinishReason } from "../../src/api/routes/chat-completions/events.js";

describe("toOpenAiFinishReason", () => {
  it("defaults to stop without tool calls", () => {
    expect(toOpenAiFinishReason(undefined, undefined)).toBe("stop");
    expect(toOpenAiFinishReason("stop", undefined)).toBe("stop");
  });

  it("prefers tool_calls over stop when calls were emitted", () => {
    expect(toOpenAiFinishReason("stop", [{ id: "x" }])).toBe("tool_calls");
  });

  it("surfaces the upstream terminal states over tool_calls", () => {
    // A capped/filtered stream outranks a tool-call presence: the client
    // must learn WHY the answer ended, not just that calls exist.
    expect(toOpenAiFinishReason("length", [{ id: "x" }])).toBe("length");
    expect(toOpenAiFinishReason("content_filter", [{ id: "x" }])).toBe(
      "content_filter",
    );
  });

  it("maps the states standalone", () => {
    expect(toOpenAiFinishReason("length", undefined)).toBe("length");
    expect(toOpenAiFinishReason("content_filter", undefined)).toBe(
      "content_filter",
    );
  });
});
