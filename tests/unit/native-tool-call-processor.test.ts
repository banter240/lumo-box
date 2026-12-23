/**
 * Unit tests for NativeToolCallProcessor
 */

import { describe, it, expect } from "vitest";
import { NativeToolCallProcessor } from "../../src/api/tools/native-tool-call-processor.js";

describe("NativeToolCallProcessor", () => {
  describe("feedToolCall parsing", () => {
    it("parses standard Lumo format with parameters key", () => {
      const processor = new NativeToolCallProcessor();

      processor.feedToolCall(
        '{"name":"web_search","parameters":{"query":"test search"}}',
      );
      processor.finalize();

      const result = processor.getResult();
      expect(result.toolCall).toEqual({
        name: "web_search",
        arguments: { query: "test search" },
      });
    });

    it("parses format with arguments key", () => {
      const processor = new NativeToolCallProcessor();

      processor.feedToolCall(
        '{"name":"weather","arguments":{"location":{"city":"Paris"}}}',
      );
      processor.finalize();

      const result = processor.getResult();
      expect(result.toolCall).toEqual({
        name: "weather",
        arguments: { location: { city: "Paris" } },
      });
    });

    it("handles Lumo internal format quirk with nested parameters", () => {
      // Malformed format where Lumo sends arguments containing
      // {arguments, name, parameters} instead of just the params
      const processor = new NativeToolCallProcessor();

      const malformedJson = JSON.stringify({
        name: "web_search",
        arguments: {
          arguments: null,
          name: null,
          parameters: { query: "latest news Germany" },
        },
      });

      processor.feedToolCall(malformedJson);
      processor.finalize();

      const result = processor.getResult();
      expect(result.toolCall).toEqual({
        name: "web_search",
        arguments: { query: "latest news Germany" },
      });
    });

    it("handles streaming JSON across multiple chunks", () => {
      const processor = new NativeToolCallProcessor();

      processor.feedToolCall('{"name":"web_');
      processor.feedToolCall('search","para');
      processor.feedToolCall('meters":{"query":"test"}}');
      processor.finalize();

      const result = processor.getResult();
      expect(result.toolCall).toEqual({
        name: "web_search",
        arguments: { query: "test" },
      });
    });
  });

  describe("feedToolResult", () => {
    it("captures tool result JSON", () => {
      const processor = new NativeToolCallProcessor();

      processor.feedToolCall(
        '{"name":"web_search","parameters":{"query":"test"}}',
      );
      processor.feedToolResult(
        '{"results":[{"title":"Test"}],"total_count":1}',
      );
      processor.finalize();

      const result = processor.getResult();
      expect(result.toolResult).toBe(
        '{"results":[{"title":"Test"}],"total_count":1}',
      );
    });

    it("detects error results", () => {
      const processor = new NativeToolCallProcessor();

      processor.feedToolCall(
        '{"name":"web_search","parameters":{"query":"test"}}',
      );
      processor.feedToolResult('{"error":true}');
      processor.finalize();

      const result = processor.getResult();
      expect(result.failed).toBe(true);
    });

    it("reports success for valid results", () => {
      const processor = new NativeToolCallProcessor();

      processor.feedToolCall(
        '{"name":"web_search","parameters":{"query":"test"}}',
      );
      processor.feedToolResult('{"results":[]}');
      processor.finalize();

      const result = processor.getResult();
      expect(result.failed).toBe(false);
    });
  });

  describe("misrouted detection", () => {
    it("detects custom tools routed through native pipeline", () => {
      const processor = new NativeToolCallProcessor();

      // 'my_custom_tool' is not in KNOWN_NATIVE_TOOLS
      const shouldAbort = processor.feedToolCall(
        '{"name":"my_custom_tool","parameters":{}}',
      );
      processor.finalize();

      expect(shouldAbort).toBe(true);
      expect(processor.getResult().misrouted).toBe(true);
    });

    it("does not flag known native tools as misrouted", () => {
      const processor = new NativeToolCallProcessor();

      const shouldAbort = processor.feedToolCall(
        '{"name":"web_search","parameters":{"query":"test"}}',
      );
      processor.finalize();

      expect(shouldAbort).toBe(false);
      expect(processor.getResult().misrouted).toBe(false);
    });

    it("does not flag proton_info as misrouted", () => {
      const processor = new NativeToolCallProcessor();
      const shouldAbort = processor.feedToolCall(
        '{"name":"proton_info","parameters":{"topic":"lumo"}}',
      );
      processor.finalize();
      expect(shouldAbort).toBe(false);
      expect(processor.getResult().misrouted).toBe(false);
    });

    it("does not flag misrouted in bounce mode", () => {
      const processor = new NativeToolCallProcessor(true); // suppressBounce

      const shouldAbort = processor.feedToolCall(
        '{"name":"my_custom_tool","parameters":{}}',
      );
      processor.finalize();

      expect(shouldAbort).toBe(false);
      expect(processor.getResult().misrouted).toBe(false);
    });
  });

  describe("double-encoded {value} corruption guard", () => {
    it('unwraps {value: "{json}"} arguments back into the real object', () => {
      const processor = new NativeToolCallProcessor();

      processor.feedToolCall(
        JSON.stringify({
          name: "user:shell",
          arguments: { value: '{"command":"ls -la"}' },
        }),
      );
      processor.finalize();

      const result = processor.getResult();
      expect(result.toolCall).toEqual({
        name: "user:shell",
        arguments: { command: "ls -la" },
      });
    });

    it("leaves a legit single-value argument untouched (only string JSON payloads unwrap)", () => {
      const processor = new NativeToolCallProcessor();

      processor.feedToolCall(
        JSON.stringify({
          name: "t",
          arguments: { value: "not json at all" },
        }),
      );
      processor.finalize();

      const result = processor.getResult();
      expect(result.toolCall).toEqual({
        name: "t",
        arguments: { value: "not json at all" },
      });
    });
  });

  describe("ghost-call dedup (upstream mergePendingClientToolCalls parity)", () => {
    const expected = new Set(["shell"]);

    it("collapses an announce/dispatch pair sharing a call id into one call with the real args", () => {
      const processor = new NativeToolCallProcessor(false, expected);

      // server_tool_call announce (degraded/empty args) then the real frame
      processor.feedToolCall('{"id":"call_1","name":"shell","arguments":{}}');
      processor.feedToolCall(
        '{"id":"call_1","name":"shell","arguments":{"command":"ls"}}',
      );
      processor.finalize();

      const calls = processor.getResult().clientToolCalls;
      expect(calls).toHaveLength(1);
      expect(calls[0]).toEqual({
        name: "shell",
        id: "call_1",
        arguments: { command: "ls" },
      });
    });

    it("drops a degraded announce arriving AFTER the dispatch frame", () => {
      const processor = new NativeToolCallProcessor(false, expected);

      processor.feedToolCall(
        '{"id":"call_1","name":"shell","arguments":{"command":"ls"}}',
      );
      processor.feedToolCall('{"id":"call_1","name":"shell","arguments":{}}');
      processor.finalize();

      const calls = processor.getResult().clientToolCalls;
      expect(calls).toHaveLength(1);
      expect(calls[0].arguments).toEqual({ command: "ls" });
    });

    it("collapses duplicates even when NESTED object key order differs (stable stringify)", () => {
      const processor = new NativeToolCallProcessor(false, expected);

      // Top-level keys equal, nested object keys swapped: the old top-level
      // sort missed this and kept both calls.
      processor.feedToolCall(
        '{"id":"call_n1","name":"shell","arguments":{"opts":{"cwd":"/t","env":"x"},"command":"ls"}}',
      );
      processor.feedToolCall(
        '{"id":"call_n2","name":"shell","arguments":{"command":"ls","opts":{"env":"x","cwd":"/t"}}}',
      );
      processor.finalize();

      expect(processor.getResult().clientToolCalls).toHaveLength(1);
    });

    it("collapses a duplicate under a different id via the content key (order-insensitive args)", () => {
      const processor = new NativeToolCallProcessor(false, expected);

      processor.feedToolCall(
        '{"id":"call_a","name":"shell","arguments":{"command":"ls","cwd":"/tmp"}}',
      );
      processor.feedToolCall(
        '{"id":"call_b","name":"shell","arguments":{"cwd":"/tmp","command":"ls"}}',
      );
      processor.finalize();

      expect(processor.getResult().clientToolCalls).toHaveLength(1);
    });

    it("keeps two genuinely different calls", () => {
      const processor = new NativeToolCallProcessor(false, expected);

      processor.feedToolCall(
        '{"id":"call_1","name":"shell","arguments":{"command":"ls"}}',
      );
      processor.feedToolCall(
        '{"id":"call_2","name":"shell","arguments":{"command":"pwd"}}',
      );
      processor.finalize();

      expect(processor.getResult().clientToolCalls).toHaveLength(2);
    });

    it("collapses parallel identical calls — upstream parity pin (mergePendingClientToolCalls behaves the same)", () => {
      const processor = new NativeToolCallProcessor(false, expected);

      processor.feedToolCall(
        '{"id":"call_1","name":"shell","arguments":{"command":"ls"}}',
      );
      processor.feedToolCall(
        '{"id":"call_2","name":"shell","arguments":{"command":"ls"}}',
      );
      processor.finalize();

      expect(processor.getResult().clientToolCalls).toHaveLength(1);
    });

    it("applies the dedup only to expected (client) tool names", () => {
      const processor = new NativeToolCallProcessor(false, expected);

      // web_search is NOT expected — goes through the native path, no dedup list
      processor.feedToolCall(
        '{"name":"web_search","arguments":{"query":"a"}}',
      );
      processor.feedToolCall(
        '{"name":"web_search","arguments":{"query":"a"}}',
      );
      processor.finalize();

      expect(processor.getResult().clientToolCalls).toHaveLength(0);
    });
  });
});
