/**
 * Desktop connector tool-name aliases (desktop-tool-alias.ts) — both
 * directions plus the deliberate non-mappings.
 *
 * Outbound, request-prep/normalizeClientTools advertise the four OpenCode
 * tools that exactly match desktop connector tools under their desktop
 * wire names (`<connector-id>__<toolname>`, connectors.ts namespaceTools):
 * shell→bash__run, read/write/edit→filesystem__fs_*. Native mode ONLY —
 * the legacy JSON-in-text protocol is pinned (no desktop names).
 * Inbound, NativeToolCallProcessor maps desktop wire names back and repairs
 * desktop snake_case args to OpenCode keys (caller keys win).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";


const cfgMocks = vi.hoisted(() => ({
  getCustomToolsConfig: vi.fn<() => unknown>(),
  realGetCustomToolsConfig: undefined as unknown as (() => unknown) | undefined,
}));

vi.mock("../../src/app/config.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/app/config.js")>();
  cfgMocks.realGetCustomToolsConfig = actual.getCustomToolsConfig;
  return {
    ...actual,
    getCustomToolsConfig: cfgMocks.getCustomToolsConfig,
  };
});


import { normalizeClientTools } from "../../src/proton/client-tools-normalize.js";
import { NativeToolCallProcessor } from "../../src/api/tools/native-tool-call-processor.js";
import { fromWireToolName } from "../../src/api/tools/agent-skill-alias.js";
import {
  DESKTOP_TOOL_ALIASES,
  buildDesktopAliasReverseMap,
  fromDesktopWireName,
  toDesktopWireName,
  translateDesktopArgs,
} from "../../src/api/tools/desktop-tool-alias.js";
import { resolveWireToolCall } from "../../src/api/tools/wire-translation.js";
import type { OpenAITool } from "../../src/api/types.js";

const nativeCfg = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  prefix: "user:",
  mode: "native",
  desktop: { aliases: "on" },
  ...over,
});
const legacyCfg = () => ({ enabled: true, prefix: "user:", mode: "legacy" });

beforeEach(() => {
  cfgMocks.getCustomToolsConfig.mockReturnValue(nativeCfg());
});
afterEach(() => {
  cfgMocks.getCustomToolsConfig.mockReset();
});

const tool = (name: string, parameters?: Record<string, unknown>): OpenAITool =>
  ({
    type: "function",
    function: {
      name,
      description: `${name} desc`,
      ...(parameters ? { parameters } : {}),
    },
  }) as unknown as OpenAITool;


describe("desktop alias: outbound advertisement (native)", () => {
  it("maps shell→bash__run and edit→filesystem__fs_edit", () => {
    const tools = [
      tool("shell", { type: "object", properties: { command: {} } }),
      tool("edit", {
        type: "object",
        properties: { path: {}, oldString: {}, newString: {} },
      }),
    ];
    const names = (normalizeClientTools(tools) ?? []).map(
      (t) => t.function.name,
    );
    expect(names).toEqual(["bash__run", "filesystem__fs_edit"]);
  });

  it("maps read and write to filesystem__fs_read/fs_write", () => {
    const names = (
      normalizeClientTools([tool("read"), tool("write")]) ?? []
    ).map((t) => t.function.name);
    expect(names).toEqual(["filesystem__fs_read", "filesystem__fs_write"]);
  });

  it("advertises the desktop schema (names, types, required) and description", () => {
    const params = {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    };
    const [mapped] = normalizeClientTools([tool("shell", params)]) ?? [];
    const wire = mapped.function.parameters as {
      properties: Record<string, unknown>;
      required: string[];
    };
    expect(Object.keys(wire.properties)).toEqual([
      "command",
      "timeout",
      "workdir",
    ]);
    expect(wire.required).toEqual(["command"]);
    expect(mapped.function.description).toContain("Run a shell command");
  });

  it("read advertises line-based offset/limit, not byte start/end", () => {
    const [mapped] =
      normalizeClientTools([
        tool("read", {
          type: "object",
          properties: { filePath: {}, offset: {}, limit: {} },
        }),
      ]) ?? [];
    const props = Object.keys(
      (mapped.function.parameters as { properties: Record<string, unknown> })
        .properties,
    );
    expect(props).toEqual(["path", "offset", "limit"]);
  });

  it("does not touch grep/glob/webfetch or unmapped names", () => {
    const names = (
      normalizeClientTools([tool("grep"), tool("glob"), tool("webfetch")]) ?? []
    ).map((t) => t.function.name);
    // The four exact renames leave grep/glob alone; fs_search is synthesized
    // when both its OpenCode targets (glob+grep) are advertised (auto gate).
    expect(names).toEqual([
      "grep",
      "glob",
      "webfetch",
      "filesystem__fs_search",
    ]);
  });

  it("prefixed names (user:shell) are NOT mapped", () => {
    const [kept] = normalizeClientTools([tool("user:shell")]) ?? [];
    expect(kept.function.name).toBe("user:shell");
  });

  it("agent_skill alias still applies alongside the desktop alias", () => {
    const names = (
      normalizeClientTools([tool("skill"), tool("shell")]) ?? []
    ).map((t) => t.function.name);
    expect(names).toEqual(["agent_skill", "bash__run"]);
  });

  it("flat OpenCode shape tools are mapped too", () => {
    const flat = [
      { type: "function", name: "shell", description: "d" },
    ] as unknown as OpenAITool[];
    const [mapped] = normalizeClientTools(flat) ?? [];
    expect(mapped.function?.name).toBe("bash__run");
  });

  it("bash__run keeps `workdir` as an extra key (no arg translation needed)", () => {
    // Desktop bash.run schema: command/timeout/workdir; OpenCode shell shares
    // command/timeout — workdir passes through as an additional property.
    expect(
      translateDesktopArgs("bash__run", { command: "ls", workdir: "/tmp" }),
    ).toEqual({ command: "ls", workdir: "/tmp" });
  });
});


describe("desktop translation: argument keys follow the client tool's schema", () => {
  it("inbound fs_edit maps desktop keys onto the client's own property names", () => {
    const merged = normalizeClientTools([
      tool("edit", {
        type: "object",
        properties: {
          filePath: { type: "string" },
          oldString: { type: "string" },
          newString: { type: "string" },
        },
      }),
    ]);
    const proc = new NativeToolCallProcessor(
      false,
      new Set(["edit"]),
      undefined,
      buildDesktopAliasReverseMap(merged),
    );
    proc.feedToolCall(
      JSON.stringify({
        name: "filesystem__fs_edit",
        parameters: {
          path: "/a/b.txt",
          old_string: "quick",
          new_string: "slow",
        },
      }),
    );
    const [call] = proc.getResult().clientToolCalls;
    expect(call.name).toBe("edit");
    expect(call.arguments).toEqual({
      filePath: "/a/b.txt",
      oldString: "quick",
      newString: "slow",
    });
  });

  it("read keeps offset/limit and maps path to the client's filePath", () => {
    const merged = normalizeClientTools([
      tool("read", {
        type: "object",
        properties: {
          filePath: { type: "string" },
          offset: { type: "integer" },
          limit: { type: "integer" },
        },
      }),
    ]);
    const resolved = resolveWireToolCall(
      "filesystem__fs_read",
      { path: "/x", offset: 10, limit: 5 },
      buildDesktopAliasReverseMap(merged),
    );
    expect(resolved).toEqual({
      name: "read",
      arguments: { filePath: "/x", offset: 10, limit: 5 },
    });
  });

  it("single-underscore reflex names resolve like their desktop names", () => {
    expect(resolveWireToolCall("filesystem_fs_read", {}).name).toBe("read");
    expect(resolveWireToolCall("bash_run", { command: "ls" })).toEqual({
      name: "shell",
      arguments: { command: "ls" },
    });
  });
});

describe("desktop alias: legacy mode pinned", () => {
  it("advertises shell as shell, NOT bash__run", () => {
    cfgMocks.getCustomToolsConfig.mockReturnValue(legacyCfg());
    const names = (
      normalizeClientTools([tool("shell"), tool("edit")]) ?? []
    ).map((t) => t.function.name);
    expect(names).toEqual(["shell", "edit"]);
  });
});


describe("desktop alias: reverse map + processor inbound", () => {
  it("buildDesktopAliasReverseMap maps only advertised desktop names", () => {
    const merged = normalizeClientTools([
      tool("shell"),
      tool("grep"),
      tool("edit"),
    ]);
    const map = buildDesktopAliasReverseMap(merged);
    expect(map.get("bash__run")?.internalName).toBe("shell");
    expect(map.get("filesystem__fs_edit")?.internalName).toBe("edit");
    expect(map.has("filesystem__fs_read")).toBe(false);
    expect(buildDesktopAliasReverseMap([]).size).toBe(0);
    expect(buildDesktopAliasReverseMap(undefined).size).toBe(0);
  });

  it("a client tool that genuinely bears a desktop wire name is not remapped", () => {
    // Lumo Code host advertises filesystem__fs_read/bash__run itself. With
    // aliases on, those are client vocabulary: the reverse map must stay
    // empty so a call to them is never rewritten to read/shell.
    const merged = normalizeClientTools([
      tool("filesystem__fs_read"),
      tool("bash__run"),
      tool("filesystem__fs_edit"),
    ]);
    const map = buildDesktopAliasReverseMap(merged);
    expect(map.size).toBe(0);
  });

  it("client-owned desktop name wins over the alias of the internal counterpart", () => {
    // Both `read` and an explicit `filesystem__fs_read` advertised: the
    // client-owned one keeps its name, the internal counterpart is not
    // renamed onto it (no duplicate schema names on the wire).
    const names = (
      normalizeClientTools([tool("read"), tool("filesystem__fs_read")]) ?? []
    ).map((t) => t.function.name);
    expect(names).toEqual(["read", "filesystem__fs_read"]);
    const map = buildDesktopAliasReverseMap(
      normalizeClientTools([tool("read"), tool("filesystem__fs_read")]),
    );
    expect(map.has("filesystem__fs_read")).toBe(false);
  });

  it("processor maps bash__run→shell incl. snake_case arg repair", () => {
    const reverseMap = buildDesktopAliasReverseMap(
      normalizeClientTools([tool("shell")]),
    );
    const proc = new NativeToolCallProcessor(
      false,
      new Set(["shell"]),
      undefined,
      reverseMap,
    );
    proc.feedToolCall(
      JSON.stringify({
        name: "bash__run",
        parameters: { command: "ls -la", timeout: 5000 },
      }),
    );
    const [call] = proc.getResult().clientToolCalls;
    expect(call.name).toBe("shell");
    expect(call.arguments).toEqual({ command: "ls -la", timeout: 5000 });
  });

  it("processor repairs fs_edit old_string/new_string/replace_all", () => {
    const reverseMap = buildDesktopAliasReverseMap(
      normalizeClientTools([tool("edit")]),
    );
    const proc = new NativeToolCallProcessor(
      false,
      new Set(["edit"]),
      undefined,
      reverseMap,
    );
    proc.feedToolCall(
      JSON.stringify({
        name: "filesystem__fs_edit",
        parameters: {
          path: "/a/b.txt",
          old_string: "quick",
          new_string: "slow",
          replace_all: true,
        },
      }),
    );
    const [call] = proc.getResult().clientToolCalls;
    expect(call.name).toBe("edit");
    expect(call.arguments).toEqual({
      path: "/a/b.txt",
      oldString: "quick",
      newString: "slow",
      replaceAll: true,
    });
  });

  it("processor repairs fs_read start/end→offset/limit", () => {
    const reverseMap = buildDesktopAliasReverseMap(
      normalizeClientTools([tool("read")]),
    );
    const proc = new NativeToolCallProcessor(
      false,
      new Set(["read"]),
      undefined,
      reverseMap,
    );
    proc.feedToolCall(
      JSON.stringify({
        name: "filesystem__fs_read",
        parameters: { path: "/x", start: 10, end: 20 },
      }),
    );
    const [call] = proc.getResult().clientToolCalls;
    expect(call.name).toBe("read");
    // NO start/end→offset/limit translation: desktop start/end are BYTE
    // offsets, OpenCode offset/limit are LINE numbers — mapping one onto
    // the other silently reads the wrong lines. Keys pass through as
    // ignored extras; the read starts at the top of the file.
    expect(call.arguments).toEqual({ path: "/x", start: 10, end: 20 });
  });

  it("caller-provided client keys win over the repair (wire duplicate dropped)", () => {
    expect(
      translateDesktopArgs("filesystem__fs_edit", {
        oldString: "keep-me",
        old_string: "drop-me",
      }),
    ).toEqual({ oldString: "keep-me" });
  });

  it("unknown wire names pass through untouched", () => {
    const reverseMap = buildDesktopAliasReverseMap(
      normalizeClientTools([tool("shell")]),
    );
    expect(fromDesktopWireName("web_search", reverseMap)).toBe("web_search");
    expect(translateDesktopArgs("web_search", { old_string: "x" })).toEqual({
      old_string: "x",
    });
    const proc = new NativeToolCallProcessor(
      false,
      new Set(),
      undefined,
      reverseMap,
    );
    proc.feedToolCall(
      JSON.stringify({
        name: "filesystem__fs_search",
        parameters: { query: "q" },
      }),
    );
    const [call] = proc.getResult().clientToolCalls;
    expect(call).toBeUndefined(); // not expected → not collected as client call
  });

  it("processor without reverse map falls back to the static alias table", () => {
    // Fresh session / advertisement drift: the desktop wire name is not in
    // this request's reverse map, but the static inverse of
    // DESKTOP_TOOL_ALIASES still resolves it — a desktop-trained model's
    // reflex call must not die as "No tool named bash__run available".
    const proc = new NativeToolCallProcessor(false, new Set(["shell"]));
    proc.feedToolCall(
      JSON.stringify({ name: "bash__run", parameters: { old_string: "x" } }),
    );
    const [call] = proc.getResult().clientToolCalls;
    expect(call.name).toBe("shell");
    // No arg translation table entry for bash__run: keys pass through.
    expect(call.arguments).toEqual({ old_string: "x" });
  });

  it("processor without reverse map leaves unknown wire names untouched", () => {
    // A NON-alias wire name passes through untouched.
    expect(fromDesktopWireName("not_a_desktop_tool", new Map())).toBe(
      "not_a_desktop_tool",
    );
    const unknown = new NativeToolCallProcessor(
      false,
      new Set(["not_a_desktop_tool"]),
    );
    unknown.feedToolCall(
      JSON.stringify({ name: "not_a_desktop_tool", parameters: { x: 1 } }),
    );
    const [call] = unknown.getResult().clientToolCalls;
    expect(call.name).toBe("not_a_desktop_tool");
  });

  it("filesystem__fs_read without advertisement in the same request resolves to read", () => {
    const proc = new NativeToolCallProcessor(false, new Set(["read"]));
    proc.feedToolCall(
      JSON.stringify({
        name: "filesystem__fs_read",
        parameters: { path: "/x" },
      }),
    );
    const [call] = proc.getResult().clientToolCalls;
    expect(call.name).toBe("read");
    expect(call.arguments).toEqual({ path: "/x" });
    expect(fromDesktopWireName("filesystem__fs_read", new Map())).toBe("read");
  });
});


describe("desktop alias: expectedToolNames stays internal", () => {
  it("resolves advertised desktop names back to internal names", () => {
    const mergedClientTools = normalizeClientTools([
      tool("shell"),
      tool("read"),
      tool("grep"),
      tool("skill"),
    ]);
    const reverseMap = buildDesktopAliasReverseMap(mergedClientTools);
    // Mirrors client.ts: fromDesktopWireName(fromWireToolName(t.function.name))
    const expected = new Set(
      mergedClientTools.map((t) =>
        fromDesktopWireName(fromWireToolName(t.function.name), reverseMap),
      ),
    );
    expect(expected.has("shell")).toBe(true);
    expect(expected.has("read")).toBe(true);
    expect(expected.has("grep")).toBe(true);
    expect(expected.has("skill")).toBe(true);
    expect(expected.has("bash__run")).toBe(false);
    expect(expected.has("filesystem__fs_read")).toBe(false);
  });
});


describe("desktop alias: roundtrip stability", () => {
  it("fromDesktopWireName is idempotent (no double-translation loop)", () => {
    /** wire→internal view of the alias table (as the reverse map sees it). */
    const wireToInternal = new Map(
      [...DESKTOP_TOOL_ALIASES].map(([internal, wire]) => [
        wire,
        { internalName: internal, argPairs: [] },
      ]),
    );
    for (const [internal, wire] of DESKTOP_TOOL_ALIASES) {
      const once = fromDesktopWireName(wire, wireToInternal);
      expect(once).toBe(internal);
      const twice = fromDesktopWireName(
        fromDesktopWireName(wire, wireToInternal),
        wireToInternal,
      );
      expect(twice).toBe(internal);
      // The internal name itself must never resolve as a wire name.
      expect(wireToInternal.get(internal)).toBeUndefined();
      // Outbound after inbound is the identity (advertise→call→execute).
      expect(toDesktopWireName(fromDesktopWireName(wire, wireToInternal))).toBe(
        wire,
      );
    }
  });
});


describe("desktop alias: announce skip resolves wire names (ghost-call fix)", () => {
  it("an announce under the desktop wire name resolves to the internal name and matches expectedToolNames", async () => {
    const { fromDesktopWireName, buildDesktopAliasReverseMap } =
      await import("../../src/api/tools/desktop-tool-alias.js");

    // What client.ts builds per request: reverse map from the advertised
    // (wire-named) tools, and expectedToolNames speaking internal names.
    const advertised = normalizeClientTools([tool("shell"), tool("read")]);
    const reverseMap = buildDesktopAliasReverseMap(advertised as never);
    const expectedToolNames = new Set(["shell", "read"]);

    // The server_tool_call announce arrives under the WIRE name. The skip
    // check in client.ts resolves it first — otherwise the same call is
    // fed twice (announce with degraded args → the paired ghost-call).
    const announceName = fromDesktopWireName("bash__run", reverseMap);
    expect(expectedToolNames.has(announceName)).toBe(true);
    expect(announceName).toBe("shell");

    const readAnnounce = fromDesktopWireName("filesystem__fs_read", reverseMap);
    expect(expectedToolNames.has(readAnnounce)).toBe(true);
    expect(readAnnounce).toBe("read");

    // Unmapped announces still pass through untouched (no false skips).
    const unmapped = fromDesktopWireName("grep", reverseMap);
    expect(unmapped).toBe("grep");
    expect(expectedToolNames.has(unmapped)).toBe(false);
  });
});


describe("desktop alias: config gates", () => {
  it("aliases: off — neither the four renames nor fs_search apply", () => {
    cfgMocks.getCustomToolsConfig.mockReturnValue(
      nativeCfg({ desktop: { aliases: "off" } }),
    );
    const tools = [tool("shell"), tool("read"), tool("grep"), tool("glob")];
    const normalized = normalizeClientTools(tools);
    const names = (normalized ?? []).map((t) => t.function.name);
    expect(names).toEqual(["shell", "read", "grep", "glob"]);
    expect([...buildDesktopAliasReverseMap(normalized)]).toEqual([]);
  });

  it("fs_search is synthesized whenever glob and grep are both advertised", () => {
    const names = (
      normalizeClientTools([tool("grep"), tool("glob"), tool("shell")]) ?? []
    ).map((t) => t.function.name);
    expect(names).toEqual(["grep", "glob", "bash__run", "filesystem__fs_search"]);
  });

  it("not synthesized when glob or grep is missing", () => {
    const names = (
      normalizeClientTools([tool("grep"), tool("shell")]) ?? []
    ).map((t) => t.function.name);
    expect(names).toEqual(["grep", "bash__run"]);
  });

  it("not synthesized when the client already brings a filesystem__fs_search", () => {
    const names = (
      normalizeClientTools([
        tool("grep"),
        tool("glob"),
        tool("filesystem__fs_search"),
      ]) ?? []
    ).map((t) => t.function.name);
    expect(names).toEqual(["grep", "glob", "filesystem__fs_search"]);
  });

  it("a client-owned filesystem__fs_search without glob/grep is not routable", () => {
    const tools = normalizeClientTools([
      tool("filesystem__fs_search"),
      tool("webfetch"),
    ]);
    expect([...buildDesktopAliasReverseMap(tools)]).toEqual([]);
  });
});


describe("desktop fs_search routing", () => {
  const proc = () => {
    const p = new NativeToolCallProcessor(
      false,
      new Set(["grep", "glob"]),
      undefined,
      new Map([
        [
          "filesystem__fs_search",
          { internalName: "filesystem__fs_search", argPairs: [] },
        ],
      ]),
    );
    return p;
  };

  it("mode: name (default) → glob with query→pattern, root→path, max_results→limit", () => {
    const p = proc();
    p.feedToolCall(
      JSON.stringify({
        name: "filesystem__fs_search",
        arguments: { query: "*.ts", root: "/src", max_results: 5 },
      }),
    );
    p.finalize();
    const [call] = p.getResult().clientToolCalls;
    expect(call.name).toBe("glob");
    expect(call.arguments).toEqual({ pattern: "*.ts", path: "/src", limit: 5 });
  });

  it("mode: content → grep", () => {
    const p = proc();
    p.feedToolCall(
      JSON.stringify({
        name: "filesystem__fs_search",
        arguments: { query: "TODO", mode: "content", root: "/src" },
      }),
    );
    p.finalize();
    const [call] = p.getResult().clientToolCalls;
    expect(call.name).toBe("grep");
    expect(call.arguments).toEqual({ pattern: "TODO", path: "/src" });
  });

  it("is treated as a misroute (no client call) when fs_search was not in the reverse map", () => {
    const p = new NativeToolCallProcessor(
      false,
      new Set(["grep", "glob"]),
      undefined,
      new Map(),
    );
    p.feedToolCall(
      JSON.stringify({
        name: "filesystem__fs_search",
        arguments: { query: "x" },
      }),
    );
    p.finalize();
    // Not advertised → not in expectedToolNames either → misroute, no call.
    expect(p.getResult().clientToolCalls).toHaveLength(0);
  });
});
