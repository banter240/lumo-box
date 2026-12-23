/**
 * Unit tests for shared route utilities
 *
 * Tests ID generators, accumulating tool processor, and persistence helpers.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import {
  generateResponseId,
  generateItemId,
  generateFunctionCallId,
  generateChatCompletionId,
  persistAssistantTurn,
  toOpenAIChatUsage,
  resolveInjectInto,
  mapClientToolCalls,
} from "../../src/api/routes/shared.js";
import {
  generateCallId,
  extractToolNameFromCallId,
  isSyntheticCallId,
  flattenClientToolItems,
  flattenAndTrackClientTools,
} from "../../src/api/tools/call-id.js";
import { createAccumulatingToolProcessor } from "../../src/api/tools/streaming-processor.js";
import type { EndpointDependencies } from "../../src/api/types.js";

// Mode-under-test override for the flatten tests: undefined = config default (native).
let mockToolMode: string | undefined;
vi.mock("../../src/app/config.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../src/app/config.js")>();
  return {
    ...orig,
    getCustomToolsConfig: () => ({
      ...orig.getCustomToolsConfig(),
      ...(mockToolMode ? { mode: mockToolMode } : {}),
    }),
  };
});
afterEach(() => {
  mockToolMode = undefined;
});

describe("ID generators", () => {
  it("generateResponseId returns resp-{uuid} format", () => {
    const id = generateResponseId();
    expect(id).toMatch(/^resp-[0-9a-f-]{36}$/);
  });

  it("generateItemId returns item-{uuid} format", () => {
    const id = generateItemId();
    expect(id).toMatch(/^item-[0-9a-f-]{36}$/);
  });

  it("generateFunctionCallId returns fc-{uuid} format", () => {
    const id = generateFunctionCallId();
    expect(id).toMatch(/^fc-[0-9a-f-]{36}$/);
  });

  it("generateCallId returns toolname__{24-char-hex} format", () => {
    const id = generateCallId("my_tool");
    expect(id).toMatch(/^my_tool__[0-9a-f]{24}$/);
  });

  it("generateCallId marks text-extracted ids as synthetic", () => {
    const id = generateCallId("read", true);
    expect(id).toMatch(/^read__synth__[0-9a-f]{24}$/);
  });

  it("extractToolNameFromCallId extracts tool name from call_id", () => {
    expect(extractToolNameFromCallId("my_tool__abc123def456789012345678")).toBe(
      "my_tool",
    );
    expect(extractToolNameFromCallId("search__0123456789abcdef01234567")).toBe(
      "search",
    );
    expect(
      extractToolNameFromCallId("read__synth__0123456789abcdef01234567"),
    ).toBe("read");
    expect(extractToolNameFromCallId("invalid_format")).toBeUndefined();
    expect(extractToolNameFromCallId("call_abc123")).toBeUndefined();
  });

  it("isSyntheticCallId only matches minted text-extracted ids", () => {
    expect(isSyntheticCallId(generateCallId("read", true))).toBe(true);
    expect(isSyntheticCallId(generateCallId("read"))).toBe(false);
    expect(isSyntheticCallId("call_abc123")).toBe(false);
  });

  it("flattenClientToolItems (legacy path) flattens function_call_output into user text turns", () => {
    mockToolMode = "legacy";
    const callId = generateCallId("read", true);
    const sanitized = flattenClientToolItems([
      { role: "user", content: "read the file" },
      {
        type: "function_call",
        call_id: callId,
        name: "read",
        arguments: '{"path":"a"}',
      },
      {
        type: "function_call_output",
        call_id: callId,
        output: "file contents",
      },
    ]);

    expect(sanitized).toEqual([
      { role: "user", content: "read the file" },
      {
        role: "assistant",
        content: '```json\n{"name":"user:read","arguments":{"path":"a"}}\n```',
      },
      { role: "user", content: "[Tool Result: read]\nfile contents" },
    ]);
  });

  it("flattenClientToolItems (legacy path) flattens chat-completions role:tool", () => {
    mockToolMode = "legacy";
    const callId = generateCallId("search", true);
    const sanitized = flattenClientToolItems([
      { role: "tool", tool_call_id: callId, content: "hits" },
    ]);
    expect(sanitized).toEqual([
      { role: "user", content: "[Tool Result: search]\nhits" },
    ]);
  });

  it("flattenAndTrackClientTools passes items through untouched in native mode", () => {
    mockToolMode = undefined;
    const items = [
      {
        type: "function_call_output",
        call_id: "call_abc123",
        name: "read",
        output: "ok",
      },
      { role: "tool", tool_call_id: "call_def456", content: "hits" },
    ];
    expect(flattenAndTrackClientTools(items)).toEqual(items);
  });

  it("flattenAndTrackClientTools drops a duplicated function_call_output (same call_id) within one batch", () => {
    mockToolMode = undefined;
    const items = [
      {
        type: "function_call_output",
        call_id: "call_dup1",
        name: "read",
        output: "first",
      },
      {
        type: "function_call_output",
        call_id: "call_dup1",
        name: "read",
        output: "second copy",
      },
      { role: "tool", tool_call_id: "call_ok", content: "kept" },
    ];
    const result = flattenAndTrackClientTools(items);
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ call_id: "call_dup1", output: "first" });
    expect(result[1]).toMatchObject({ tool_call_id: "call_ok" });
  });

  it("flattenAndTrackClientTools collapses a Responses function_call duplicated by an assistant tool_calls entry", () => {
    mockToolMode = undefined;
    const items = [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        tool_calls: [{ id: "call_x1", function: { name: "read", arguments: "{}" } }],
      },
      { type: "function_call", call_id: "call_x1", name: "read", arguments: "{}" },
      {
        type: "function_call_output",
        call_id: "call_x1",
        output: "done",
      },
    ];
    const result = flattenAndTrackClientTools(items);
    // The assistant item claims call_x1 first; the duplicate function_call item goes.
    expect(result).toHaveLength(3);
    expect(result[0]).toMatchObject({ role: "user" });
    expect(result[1]).toMatchObject({ role: "assistant" });
    expect(result[2]).toMatchObject({
      type: "function_call_output",
      call_id: "call_x1",
    });
  });

  it("keeps two legitimately different calls with distinct ids", () => {
    mockToolMode = undefined;
    const items = [
      {
        type: "function_call_output",
        call_id: "call_a",
        output: "1",
      },
      {
        type: "function_call_output",
        call_id: "call_b",
        output: "2",
      },
    ];
    expect(flattenAndTrackClientTools(items)).toHaveLength(2);
  });

  it("drops duplicates before the legacy flatten as well", () => {
    mockToolMode = "legacy";
    const items = [
      { role: "tool", tool_call_id: "call_d", content: "x" },
      { role: "tool", tool_call_id: "call_d", content: "x" },
    ];
    const result = flattenAndTrackClientTools(items);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ role: "user" });
  });

  it("nativeToolCallContent uses the upstream id-parity frame form", async () => {
    // Parity pin: upstream lumo-api-client core/client.ts appendClientToolResults
    // builds the canonical tool_call frame as {"id","name","arguments"}. Our
    // facade must match that shape exactly - id present for real (client-issued)
    // call ids, omitted for synthetic (lumo-box-minted) ones - so Proton's
    // encoder (which only reads `arguments`) and the model both replay history
    // faithfully.
    const { nativeToolCallContent, nativeToolResultContent } =
      await import("../../src/api/tools/call-id.js");

    // Real id: frame must carry id, name, arguments.
    expect(nativeToolCallContent("search", '{"q":"x"}', "call_real123")).toBe(
      '{"id":"call_real123","name":"search","arguments":{"q":"x"}}',
    );

    // Synthetic id: omitted consistently, never echoed to Lumo.
    expect(
      nativeToolCallContent(
        "read",
        '{"path":"a"}',
        "read__synth__0123456789abcdef01234567",
      ),
    ).toBe('{"name":"read","arguments":{"path":"a"}}');

    // No id at all: id-less frame.
    expect(nativeToolCallContent("tool", undefined, undefined)).toBe(
      '{"name":"tool","arguments":{}}',
    );

    // Arguments key (never `parameters`) - Proton's encoder drops `parameters`.
    const frame = JSON.parse(
      nativeToolCallContent("t", '{"a":1}', "call_x"),
    ) as Record<string, unknown>;
    expect(Object.keys(frame).sort()).toEqual(["arguments", "id", "name"]);
    expect(frame).not.toHaveProperty("parameters");

    // Result content is raw output passthrough (createToolResultTurn parity).
    expect(nativeToolResultContent("read", "raw output")).toBe("raw output");

    // Empty results never reach the model blank (missingResultFor parity),
    // and use the upstream wording verbatim.
    const empty = nativeToolResultContent("read", "");
    expect(empty).not.toBe(" ");
    expect(empty.trim()).not.toBe("");
    const parsed = JSON.parse(empty) as { error: string };
    expect(parsed.error).toContain("read");
    expect(parsed.error).toBe("The read tool returned no result. Try again.");

    // Whitespace-only counts as empty.
    expect(nativeToolResultContent("grep", "   \n  ")).toBe(
      nativeToolResultContent("grep", ""),
    );
  });

  it("nativeToolCallContent never emits the {value} wrapper (corruption guard)", async () => {
    // Regression pin: argsToObject historically wrapped non-JSON strings as
    // {value: "..."}, and the model imitates replayed history verbatim — one
    // wrapped frame taught the wrapper back into live calls. Non-object
    // payloads now land under the neutral `input` key instead.
    const { nativeToolCallContent } =
      await import("../../src/api/tools/call-id.js");

    // Plain text argument: neutral key, never `value`.
    expect(nativeToolCallContent("shell", "just text", "call_a")).toBe(
      '{"id":"call_a","name":"shell","arguments":{"input":"just text"}}',
    );

    // Double-encoded JSON string: unwrapped to the real object.
    expect(nativeToolCallContent("shell", '{"command":"ls"}', "call_b")).toBe(
      '{"id":"call_b","name":"shell","arguments":{"command":"ls"}}',
    );

    // The historical corruption itself — {value: "{json}"} — must be
    // flattened when it reaches us through replay, so it dies here.
    const corrupt = await import("../../src/api/tools/call-id.js");
    const frame = JSON.parse(
      corrupt.nativeToolCallContent(
        "shell",
        { value: '{"command":"ls"}' },
        "call_c",
      ),
    ) as Record<string, unknown>;
    expect(frame.arguments).toEqual({ command: "ls" });
  });

  it("legacy formatClientToolCall keeps the pinned coercion (generation split)", async () => {
    // Generation-aware split: the legacy JSON-in-text protocol owns its own
    // pinned coercion. It must not change when the native wire contract
    // evolves — the fence payload keeps the exact same shape as before the
    // split (including neutral-key flattening, identical to native today,
    // but decoupled: native may tighten without touching legacy).
    const { formatClientToolCall } =
      await import("../../src/api/tools/call-id.js");

    // Object args ride as-is.
    expect(formatClientToolCall("search", { q: "x" })).toBe(
      '```json\n{"name":"user:search","arguments":{"q":"x"}}\n```',
    );

    // JSON-string args parse to the object (legacy parity with native).
    expect(formatClientToolCall("shell", '{"command":"ls"}')).toBe(
      '```json\n{"name":"user:shell","arguments":{"command":"ls"}}\n```',
    );

    // Plain-text args land under the neutral input key (not `value`).
    expect(formatClientToolCall("shell", "just text")).toBe(
      '```json\n{"name":"user:shell","arguments":{"input":"just text"}}\n```',
    );
  });

  it("generateChatCompletionId returns chatcmpl-{uuid} format", () => {
    const id = generateChatCompletionId();
    expect(id).toMatch(/^chatcmpl-[0-9a-f-]{36}$/);
  });

  it("generates unique IDs", () => {
    const ids = new Set(
      Array.from({ length: 100 }, () => generateResponseId()),
    );
    expect(ids.size).toBe(100);
  });
});

describe("createAccumulatingToolProcessor", () => {
  it("accumulates text when hasCustomTools is false", () => {
    const { processor, getAccumulatedText } =
      createAccumulatingToolProcessor(false);

    processor.onChunk("Hello ");
    processor.onChunk("world");
    processor.finalize();

    expect(getAccumulatedText()).toBe("Hello world");
    expect(processor.toolCallsEmitted).toEqual([]);
  });

  it("extracts and strips tool calls when hasCustomTools is true", () => {
    const { processor, getAccumulatedText } =
      createAccumulatingToolProcessor(true);

    processor.onChunk(
      'Result:\n```json\n{"name":"search","arguments":{"q":"test"}}\n```\nDone.',
    );
    processor.finalize();

    expect(processor.toolCallsEmitted.length).toBe(1);
    expect(processor.toolCallsEmitted[0].function.name).toBe("search");
    expect(processor.toolCallsEmitted[0].function.arguments).toBe(
      '{"q":"test"}',
    );
    expect(processor.toolCallsEmitted[0].id).toMatch(
      /^search__synth__[0-9a-f]{24}$/,
    );
    expect(getAccumulatedText()).toContain("Result:");
    expect(getAccumulatedText()).toContain("Done.");
    expect(getAccumulatedText()).not.toContain("```json");
  });

  it("returns empty toolCallsEmitted when no tools found", () => {
    const { processor, getAccumulatedText } =
      createAccumulatingToolProcessor(true);

    processor.onChunk("Just plain text");
    processor.finalize();

    expect(processor.toolCallsEmitted).toEqual([]);
    expect(getAccumulatedText()).toBe("Just plain text");
  });
});

describe("persistAssistantTurn", () => {
  interface PersistedMessage {
    content: string;
    toolCall?: string;
    toolResult?: string;
  }

  function createMockDeps(): EndpointDependencies & {
    persistedMessages: PersistedMessage[];
  } {
    const persistedMessages: PersistedMessage[] = [];
    return {
      persistedMessages,
      queue: {} as any,
      lumoClient: {} as any,
      conversationStore: {
        appendAssistantResponse: vi.fn(
          (
            _id: string,
            messageData: {
              content: string;
              toolCall?: string;
              toolResult?: string;
            },
          ) => {
            persistedMessages.push(messageData);
          },
        ),
      } as any,
    };
  }

  it("persists content when no tool calls", () => {
    const deps = createMockDeps();
    persistAssistantTurn(
      deps,
      "conv-123",
      { content: "Hello world" },
      undefined,
    );

    expect(deps.persistedMessages).toHaveLength(1);
    expect(deps.persistedMessages[0].content).toBe("Hello world");
    expect(deps.persistedMessages[0].toolCall).toBeUndefined();
  });

  it("skips persistence when custom tool calls are present", () => {
    const deps = createMockDeps();
    const toolCalls = [
      { name: "search", arguments: "{}", call_id: "call-123" },
    ];

    persistAssistantTurn(deps, "conv-123", { content: "Some text" }, toolCalls);

    // Should NOT persist anything - client will send it back
    expect(deps.persistedMessages).toEqual([]);
  });

  it("skips persistence when multiple custom tool calls are present", () => {
    const deps = createMockDeps();
    const toolCalls = [
      { name: "search", arguments: '{"q":"test"}', call_id: "call-1" },
      { name: "weather", arguments: '{"loc":"Paris"}', call_id: "call-2" },
    ];

    persistAssistantTurn(
      deps,
      "conv-123",
      { content: "Let me check that" },
      toolCalls,
    );

    expect(deps.persistedMessages).toEqual([]);
  });

  it("does nothing for stateless requests (no conversationId)", () => {
    const deps = createMockDeps();
    persistAssistantTurn(deps, undefined, { content: "Hello" }, undefined);

    expect(deps.persistedMessages).toEqual([]);
  });

  it("persists native tool call with tool data", () => {
    const deps = createMockDeps();
    const message = {
      content: "Based on search results...",
      toolCall: '{"name":"web_search","arguments":{"query":"test search"}}',
      toolResult: '{"results":[{"title":"Result"}]}',
    };

    persistAssistantTurn(deps, "conv-123", message, undefined);

    expect(deps.persistedMessages).toHaveLength(1);
    expect(deps.persistedMessages[0].content).toBe(
      "Based on search results...",
    );
    expect(deps.persistedMessages[0].toolCall).toBe(
      '{"name":"web_search","arguments":{"query":"test search"}}',
    );
    expect(deps.persistedMessages[0].toolResult).toBe(
      '{"results":[{"title":"Result"}]}',
    );
  });

  it("persists native tool call without tool result", () => {
    const deps = createMockDeps();
    const message = {
      content: "Weather info...",
      toolCall: '{"name":"weather","arguments":{"location":{"city":"Paris"}}}',
      toolResult: undefined,
    };
    persistAssistantTurn(deps, "conv-123", message, undefined);
    expect(deps.persistedMessages).toHaveLength(1);
  });

  it("mapClientToolCalls marks minted ids as synthetic", () => {
    const [withId, withoutId] = mapClientToolCalls([
      { name: "read", arguments: { path: "a" }, id: "call_abc" },
      { name: "grep", arguments: { pattern: "x" } },
    ])!;
    expect(withId.id).toBe("call_abc");
    expect(isSyntheticCallId(withoutId.id)).toBe(true);
    expect(withoutId.function.name).toBe("grep");
  });

  it("persists a native-path client tool call as tool call data (skips assistant turn)", () => {
    const deps = createMockDeps();
    const toolCalls = mapClientToolCalls([
      { name: "read", arguments: { path: "a" }, id: "call_xyz" },
    ])!;
    persistAssistantTurn(
      deps,
      "conv-123",
      { content: "working" },
      [
        {
          name: toolCalls[0].function.name,
          arguments: toolCalls[0].function.arguments,
          call_id: toolCalls[0].id,
        },
      ],
    );
    // Custom tool calls skip assistant persistence: the client replays
    // assistant(tool_call) + tool_result itself on the next request.
    expect(deps.persistedMessages).toHaveLength(0);
  });

  it("persists native tool call without tool result", () => {
    const deps = createMockDeps();
    const message = {
      content: "Weather info...",
      toolCall: '{"name":"weather","arguments":{"location":{"city":"Paris"}}}',
      toolResult: undefined,
    };
    persistAssistantTurn(deps, "conv-123", message, undefined);

    expect(deps.persistedMessages).toHaveLength(1);
    expect(deps.persistedMessages[0].toolCall).toBe(
      '{"name":"weather","arguments":{"location":{"city":"Paris"}}}',
    );
    expect(deps.persistedMessages[0].toolResult).toBeUndefined();
  });

  it("prioritizes custom tool calls over native tool calls", () => {
    const deps = createMockDeps();
    const customToolCalls = [
      { name: "custom_tool", arguments: "{}", call_id: "call-1" },
    ];
    const message = {
      content: "Text",
      toolCall: '{"name":"web_search","arguments":{"query":"test"}}',
      toolResult: "{}",
    };

    // Both custom and native present - custom takes precedence (skip persistence)
    persistAssistantTurn(deps, "conv-123", message, customToolCalls);

    expect(deps.persistedMessages).toEqual([]);
  });
});

describe("toOpenAIChatUsage", () => {
  it("maps completion tokens and leaves prompt unknown as 0", () => {
    expect(toOpenAIChatUsage({ completion_tokens: 12 })).toEqual({
      prompt_tokens: 0,
      completion_tokens: 12,
      total_tokens: 12,
    });
  });

  it("passes through real prompt_tokens and prefers the backend total", () => {
    // Shape on the wire: prompt_tokens real,
    // total = prompt + completion, prompt_tokens_details.cached_tokens set.
    expect(
      toOpenAIChatUsage({
        prompt_tokens: 4522,
        completion_tokens: 78,
        total_tokens: 7976,
        prompt_tokens_details: { cached_tokens: 0 },
      }),
    ).toEqual({
      prompt_tokens: 4522,
      completion_tokens: 78,
      total_tokens: 7976,
    });
  });

  it("sums total itself when only the estimate fallback is present", () => {
    expect(
      toOpenAIChatUsage({ prompt_tokens: 500, completion_tokens: 12 }),
    ).toEqual({
      prompt_tokens: 500,
      completion_tokens: 12,
      total_tokens: 512,
    });
  });

  it("applies a normalized prompt_tokens override and sums the total", () => {
    expect(
      toOpenAIChatUsage(
        {
          prompt_tokens: 226_000,
          completion_tokens: 78,
          total_tokens: 452_078,
        },
        113_000,
      ),
    ).toEqual({
      prompt_tokens: 113_000,
      completion_tokens: 78,
      total_tokens: 113_078,
    });
  });

  it("omits usage when Proton sent none", () => {
    expect(toOpenAIChatUsage(undefined)).toBeUndefined();
    expect(toOpenAIChatUsage({})).toBeUndefined();
  });
});

describe("resolveInjectInto", () => {
  it("native mode: always system, with or without tools", () => {
    // Native always rides a genuine system message; the toggle never applies.
    expect(resolveInjectInto(3)).toBe("system");
    expect(resolveInjectInto(0)).toBe("system");
    expect(resolveInjectInto(undefined)).toBe("system");
  });
});
