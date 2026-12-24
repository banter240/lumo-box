/**
 * Inbound wire translation (wire-translation.ts) — the shared resolver that
 * both the native SSE path and the text-detector emit path go through.
 *
 * With desktop aliases on, the text detector must emit client-side tool
 * names, not the wire names (`filesystem__fs_read`, `bash__run`) — a client
 * rejects those as unknown -> repeat errors -> loop breaker.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const cfgMocks = vi.hoisted(() => ({
  getCustomToolsConfig: vi.fn<() => unknown>(),
}));

vi.mock("../../src/app/config.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/app/config.js")>();
  return { ...actual, getCustomToolsConfig: cfgMocks.getCustomToolsConfig };
});

import {
  createToolWireTranslation,
  resolveWireToolCall,
  translateToolCallContentToWire,
} from "../../src/api/tools/wire-translation.js";
import { createStreamingToolProcessor } from "../../src/api/tools/streaming-processor.js";
import { normalizeClientTools } from "../../src/proton/client-tools-normalize.js";
import type { OpenAITool } from "../../src/api/types.js";

const nativeCfg = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  prefix: "user:",
  mode: "native",
  desktop: { aliases: "on" },
  ...over,
});

beforeEach(() => {
  cfgMocks.getCustomToolsConfig.mockReturnValue(nativeCfg());
});
afterEach(() => {
  cfgMocks.getCustomToolsConfig.mockReset();
});

const tool = (name: string): OpenAITool =>
  ({
    type: "function",
    function: { name, description: name },
  }) as unknown as OpenAITool;

describe("wire translation: resolveWireToolCall", () => {
  it("maps desktop wire names back to client names", () => {
    expect(resolveWireToolCall("filesystem__fs_read", {}).name).toBe("read");
    expect(resolveWireToolCall("bash__run", { command: "ls" })).toEqual({
      name: "shell",
      arguments: { command: "ls" },
    });
  });

  it("repairs desktop argument keys while caller keys win", () => {
    expect(
      resolveWireToolCall("filesystem__fs_edit", {
        old_string: "a",
        new_string: "b",
      }).arguments,
    ).toEqual({ oldString: "a", newString: "b" });
    expect(
      resolveWireToolCall("filesystem__fs_edit", {
        oldString: "x",
        old_string: "a",
      }).arguments,
    ).toEqual({ oldString: "x" });
  });

  it("maps agent_skill back to skill", () => {
    expect(resolveWireToolCall("agent_skill", { name: "x" })).toEqual({
      name: "skill",
      arguments: { name: "x" },
    });
  });

  it("unwraps a sole JSON-string input/value wrapper", () => {
    expect(
      resolveWireToolCall("filesystem__fs_read", {
        input: '{"path":"a.md"}',
      }),
    ).toEqual({ name: "read", arguments: { path: "a.md" } });
  });

  it("leaves unknown wire names untouched", () => {
    expect(resolveWireToolCall("not_a_tool", { x: 1 })).toEqual({
      name: "not_a_tool",
      arguments: { x: 1 },
    });
  });
});

describe("wire translation: createToolWireTranslation", () => {
  it("knows both client and wire names for the request's tools", () => {
    const wireTools = normalizeClientTools([
      tool("shell"),
      tool("read"),
      tool("glob"),
      tool("grep"),
    ]);
    const translation = createToolWireTranslation(wireTools);
    for (const name of [
      "shell",
      "bash__run",
      "read",
      "filesystem__fs_read",
      "filesystem__fs_search",
      "glob",
      "grep",
    ]) {
      expect(translation.knownToolNames).toContain(name);
    }
  });

  it("routes fs_search mode:content to grep", () => {
    const wireTools = normalizeClientTools([tool("glob"), tool("grep")]);
    const translation = createToolWireTranslation(wireTools);
    const resolved = translation.resolveCall({
      name: "filesystem__fs_search",
      arguments: { query: "TODO", mode: "content", root: "src" },
    });
    expect(resolved).toEqual({
      name: "grep",
      arguments: { pattern: "TODO", path: "src" },
    });
  });
});

describe("wire translation: outbound history rewrite", () => {
  it("rewrites a replayed client tool_call name AND argument keys to the wire form", () => {
    const openCodeTool = (
      name: string,
      properties: Record<string, unknown>,
    ): OpenAITool =>
      ({
        type: "function",
        function: {
          name,
          description: name,
          parameters: { type: "object", properties },
        },
      }) as unknown as OpenAITool;
    const wireTools = normalizeClientTools([
      tool("shell"),
      tool("read"),
      openCodeTool("edit", {
        filePath: { type: "string" },
        oldString: { type: "string" },
        newString: { type: "string" },
      }),
      tool("skill"),
    ])!;
    expect(
      translateToolCallContentToWire(
        JSON.stringify({ id: "c1", name: "shell", arguments: { command: "ls" } }),
        wireTools,
      ),
    ).toBe(
      JSON.stringify({
        id: "c1",
        name: "bash__run",
        arguments: { command: "ls" },
      }),
    );
    const edit = JSON.parse(
      translateToolCallContentToWire(
        JSON.stringify({
          name: "edit",
          arguments: { filePath: "/a", oldString: "a", newString: "b" },
        }),
        wireTools,
      ),
    );
    expect(edit).toEqual({
      name: "filesystem__fs_edit",
      arguments: { path: "/a", old_string: "a", new_string: "b" },
    });
    expect(
      JSON.parse(translateToolCallContentToWire('{"name":"skill"}', wireTools)).name,
    ).toBe("agent_skill");
  });

  it("leaves frames alone when the wire name is not advertised or already matches", () => {
    const wireTools = normalizeClientTools([tool("shell"), tool("glob")])!;
    // Already a matching wire name
    expect(
      translateToolCallContentToWire('{"name":"bash__run"}', wireTools),
    ).toBe('{"name":"bash__run"}');
    // Client tool without a wire alias passes through
    expect(translateToolCallContentToWire('{"name":"webfetch"}', wireTools)).toBe(
      '{"name":"webfetch"}',
    );
    // Alias target not advertised → untouched
    expect(translateToolCallContentToWire('{"name":"read"}', wireTools)).toBe(
      '{"name":"read"}',
    );
    // Non-JSON content passes through
    expect(translateToolCallContentToWire("not json", wireTools)).toBe(
      "not json",
    );
  });
});

describe("wire translation: text-detector emit path", () => {
  it("emits client-space name + args when Lumo writes a desktop wire call in a fence", () => {
    const cfg = nativeCfg();
    cfgMocks.getCustomToolsConfig.mockReturnValue(cfg);
    const wireTools = normalizeClientTools([tool("read")]);
    const translation = createToolWireTranslation(wireTools);
    const emitted: Array<{ name: string; arguments: Record<string, unknown> }> =
      [];
    const processor = createStreamingToolProcessor(
      true,
      {
        emitTextDelta() {},
        emitToolCall(_id, tc) {
          emitted.push({ name: tc.name, arguments: tc.arguments });
        },
      },
      ["read"],
      [],
      translation,
    );
    processor.onChunk(
      '```json\n{"name":"filesystem__fs_read","arguments":{"input":"{\\"path\\":\\"a.md\\"}"}}\n```',
    );
    processor.finalize();
    expect(emitted).toEqual([{ name: "read", arguments: { path: "a.md" } }]);
    expect(processor.toolCallsEmitted[0].function.name).toBe("read");
    expect(processor.getRejectedToolNames()).toEqual([]);
  });

  it("does not hijack a client tool that legitimately bears a desktop wire name", () => {
    // aliases off: the client's own tool is literally `bash__run` and it did
    // NOT advertise `shell` — a call to `bash__run` must stay `bash__run`.
    cfgMocks.getCustomToolsConfig.mockReturnValue(
      nativeCfg({ desktop: { aliases: "off" } }),
    );
    const wireTools = normalizeClientTools([tool("bash__run")]);
    const translation = createToolWireTranslation(wireTools);
    expect(translation.knownToolNames).toContain("bash__run");
    expect(translation.knownToolNames).not.toContain("shell");
    const resolved = translation.resolveCall({
      name: "bash__run",
      arguments: { command: "ls" },
    });
    expect(resolved).toEqual({
      name: "bash__run",
      arguments: { command: "ls" },
    });
  });

  it("still resolves the desktop reflex name when its internal tool IS offered", () => {
    cfgMocks.getCustomToolsConfig.mockReturnValue(
      nativeCfg({ desktop: { aliases: "off" } }),
    );
    const wireTools = normalizeClientTools([tool("shell")]);
    const translation = createToolWireTranslation(wireTools);
    expect(translation.knownToolNames).toContain("bash__run");
    expect(
      translation.resolveCall({
        name: "bash__run",
        arguments: { command: "ls" },
      }).name,
    ).toBe("shell");
  });

  it("still rejects wire names whose client tool is not part of the request", () => {
    const wireTools = normalizeClientTools([tool("glob")]);
    const translation = createToolWireTranslation(wireTools);
    const processor = createStreamingToolProcessor(
      true,
      { emitTextDelta() {}, emitToolCall() {} },
      ["glob"],
      [],
      translation,
    );
    processor.onChunk(
      '```json\n{"name":"filesystem__fs_read","arguments":{"path":"a.md"}}\n```',
    );
    processor.finalize();
    expect(processor.toolCallsEmitted).toEqual([]);
    expect(processor.getRejectedToolNames().map((r) => r.name)).toEqual([
      "filesystem__fs_read",
    ]);
  });
});
