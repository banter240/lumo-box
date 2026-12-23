/**
 * Native tools mode: the request carries mixed tools (name-only server
 * tools + full client function tools) and the processor collects every
 * client-tool call from the stream instead of treating it as misrouted.
 *
 * The wire-body tests exercise the UPSTREAM builder (toChatCompletionsBody)
 * — the local dialect builder was dead code and has been removed; the
 * normalization behavior it duplicated is pinned here against the real
 * builder so the parity claim stays tested.
 */

import { describe, it, expect } from "vitest";
import { toChatCompletionsBody } from "@lumo/lib/lumo-api-client/core/chat-completions.js";
import type { Turn } from "../../src/lumo-client/types.js";
import { Role } from "../../src/lumo-client/types.js";
import { NativeToolCallProcessor } from "../../src/api/tools/native-tool-call-processor.js";

const clientTool = {
  type: "function" as const,
  function: {
    name: "user:edit",
    description: "Edit a file",
    parameters: { type: "object", properties: { path: { type: "string" } } },
  },
};

const turns: Turn[] = [{ role: Role.User, content: "hi" }];

describe("toChatCompletionsBody with mixed tools (upstream builder)", () => {
  it("merges server tools (name-only) ahead of client tools and sets tool_choice", () => {
    const body = toChatCompletionsBody(
      {
        type: "generation_request",
        turns: turns as never,
        options: { tools: ["web_search"] },
      },
      {
        modelTier: "auto",
        enableReasoning: false,
        clientTools: [clientTool as never],
      },
    );
    // Upstream contract (chat-completions.ts:274-282): server tools first,
    // client tools appended RAW (the caller normalizes them upstream — our
    // client.ts passes mergedClientTools already normalized), and any tool
    // presence forces tool_choice 'auto'.
    expect(body.tool_choice).toBe("auto");
    expect(body.tools).toEqual([{ name: "web_search" }, clientTool]);
  });

  it("client tools ride as given (defaults are the caller's job, not the builder's)", () => {
    const bare = {
      type: "function" as const,
      function: { name: "bare" },
    };
    const body = toChatCompletionsBody(
      {
        type: "generation_request",
        turns: turns as never,
        options: {},
      },
      {
        modelTier: "auto",
        enableReasoning: false,
        clientTools: [bare as never],
      },
    );
    expect(body.tools?.[0]).toEqual(bare);
  });
});

describe("NativeToolCallProcessor with expected client tools", () => {
  it("collects expected client-tool calls instead of flagging misroutes", () => {
    const processor = new NativeToolCallProcessor(
      false,
      new Set(["user:edit"]),
    );
    const aborted = processor.feedToolCall(
      JSON.stringify({ name: "user:edit", parameters: { path: "x" } }),
    );
    expect(aborted).toBe(false);
    const result = processor.getResult();
    expect(result.misrouted).toBe(false);
    expect(result.clientToolCalls).toEqual([
      { name: "user:edit", arguments: { path: "x" } },
    ]);
  });

  it("still flags unknown tools as misrouted", () => {
    const processor = new NativeToolCallProcessor(
      false,
      new Set(["user:edit"]),
    );
    const aborted = processor.feedToolCall(
      JSON.stringify({ name: "unknown_tool", parameters: {} }),
    );
    expect(aborted).toBe(true);
    expect(processor.getResult().misrouted).toBe(true);
  });

  it("collects multiple client-tool calls in stream order", () => {
    const processor = new NativeToolCallProcessor(
      false,
      new Set(["user:read", "user:edit"]),
    );
    processor.feedToolCall(
      JSON.stringify({ name: "user:read", parameters: { path: "a" } }),
    );
    processor.feedToolCall(
      JSON.stringify({ name: "user:edit", parameters: { path: "b" } }),
    );
    expect(processor.getResult().clientToolCalls.map((c) => c.name)).toEqual([
      "user:read",
      "user:edit",
    ]);
  });
});
