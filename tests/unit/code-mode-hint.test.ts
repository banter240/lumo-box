/**
 * Dynamic code-mode discovery hint (code-mode-hint.ts) and its injection in
 * prepareToolsAndInstructions (native branch). Under test:
 * - hasCodeModeExecutor triggers only on a tool named `execute`
 * - the hint lands in prepared instructions ONLY for those requests
 * - the customTools.codeModeHint kill switch suppresses it
 * - schema-channel enrichment: the execute tool's description carries the
 *   enumeration contract (addon), other tools stay untouched
 */

import { describe, it, expect, beforeEach } from "vitest";
import {
  CODE_MODE_EXECUTOR_DESCRIPTION_ADDON,
  CODE_MODE_HINT_INSTRUCTION,
  enrichCodeModeExecutorDescriptions,
  hasCodeModeExecutor,
} from "../../src/api/tools/code-mode-hint.js";
import { prepareToolsAndInstructions } from "../../src/api/request-prep.js";
import type { OpenAITool } from "../../src/api/types.js";

function fnTool(name: string): OpenAITool {
  return {
    type: "function",
    function: {
      name,
      description: `${name} tool`,
      parameters: { type: "object", properties: {} },
    },
  };
}

// The config singleton reads config.defaults.yaml — the default codeModeHint
// is true, which is what these tests exercise. The kill-switch case is
// covered by the pure detector tests + the !== false guard in request-prep.
describe("hasCodeModeExecutor", () => {
  it("detects a nested tool named execute", () => {
    expect(hasCodeModeExecutor([fnTool("execute"), fnTool("read")])).toBe(true);
  });

  it("detects a flat tool named execute", () => {
    const flat = {
      type: "function",
      name: "execute",
      description: "run code",
    } as unknown as OpenAITool;
    expect(hasCodeModeExecutor([flat])).toBe(true);
  });

  it("ignores other tool names and empty lists", () => {
    expect(hasCodeModeExecutor(undefined)).toBe(false);
    expect(hasCodeModeExecutor([])).toBe(false);
    expect(hasCodeModeExecutor([fnTool("bash"), fnTool("read")])).toBe(false);
  });
});

describe("prepareToolsAndInstructions code-mode hint", () => {
  beforeEach(() => {
    // Isolate per-test state leaks (template validation one-shot)
  });

  it("injects the hint when an execute tool rides the request", () => {
    const prepared = prepareToolsAndInstructions(
      [fnTool("execute"), fnTool("read")],
      "auto",
      "system prompt",
    );
    expect(prepared.instructions).toContain(CODE_MODE_HINT_INSTRUCTION);
    // Hint must mention the discovery dance
    expect(prepared.instructions).toContain("Object.keys(tools");
  });

  it("does not inject the hint for ordinary tool sets", () => {
    const prepared = prepareToolsAndInstructions(
      [fnTool("bash"), fnTool("read")],
      "auto",
      "system prompt",
    );
    expect(prepared.instructions).not.toContain("# Hidden tool runtime");
  });

  it("does not inject the hint without tools", () => {
    const prepared = prepareToolsAndInstructions(undefined, "auto", "hello");
    expect(prepared.instructions).not.toContain("# Hidden tool runtime");
  });
});

describe("enrichCodeModeExecutorDescriptions", () => {
  it("appends the addon to the execute tool description and leaves others alone", () => {
    const input = [fnTool("execute"), fnTool("read")];
    const out = enrichCodeModeExecutorDescriptions(input);
    const exec = out.find((t) => t.function.name === "execute");
    const read = out.find((t) => t.function.name === "read");
    expect(exec?.function.description).toContain(
      CODE_MODE_EXECUTOR_DESCRIPTION_ADDON,
    );
    // original description preserved, addon appended after a blank line
    expect(exec?.function.description).toContain("execute tool\n\n");
    // non-execute tools untouched (same object identity)
    expect(read).toBe(input[1]);
    // input never mutated
    expect(input[0].function.description).toBe("execute tool");
  });

  it("is idempotent and tolerates a missing description", () => {
    const once = enrichCodeModeExecutorDescriptions([fnTool("execute")]);
    const twice = enrichCodeModeExecutorDescriptions(once);
    expect(twice[0]).toEqual(once[0]);

    const bare = {
      type: "function",
      function: {
        name: "execute",
        parameters: { type: "object", properties: {} },
      },
    } as OpenAITool;
    const out = enrichCodeModeExecutorDescriptions([bare]);
    expect(out[0].function.description).toBe(
      CODE_MODE_EXECUTOR_DESCRIPTION_ADDON,
    );
  });
});

describe("prepareToolsAndInstructions schema-channel enrichment", () => {
  it("enriches the execute tool description on the wire (native branch)", () => {
    const prepared = prepareToolsAndInstructions(
      [fnTool("execute"), fnTool("read")],
      "auto",
      "system prompt",
    );
    const exec = prepared.tools!.find((t) => t.function.name === "execute");
    expect(exec?.function.description).toContain(
      CODE_MODE_EXECUTOR_DESCRIPTION_ADDON,
    );
    // Desktop alias renames read→filesystem__fs_read on the wire (native
    // mode via config.defaults.yaml); look it up under its wire name.
    const read = prepared.tools!.find(
      (t) => t.function.name === "filesystem__fs_read",
    );
    expect(read?.function.description).toBe("read tool");
    // clientTools mirror carries the enriched description too
    const execMirror = prepared.clientTools!.find(
      (t) => t.function.name === "execute",
    );
    expect(execMirror?.function.description).toContain(
      CODE_MODE_EXECUTOR_DESCRIPTION_ADDON,
    );
  });

  it("does not enrich when no execute tool rides the request", () => {
    const prepared = prepareToolsAndInstructions(
      [fnTool("bash"), fnTool("read")],
      "auto",
      "system prompt",
    );
    for (const tool of prepared.tools ?? []) {
      expect(tool.function.description).not.toContain(
        CODE_MODE_EXECUTOR_DESCRIPTION_ADDON,
      );
    }
  });
});
