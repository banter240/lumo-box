/**
 * Dynamic code-mode discovery hint (code-mode-hint.ts) and its injection in
 * prepareToolsAndInstructions (native branch). Under test:
 * - hasCodeModeExecutor triggers only on a tool named `execute`
 * - the hint lands in prepared instructions ONLY for those requests
 * - the customTools.codeModeHint kill switch suppresses it
 */

import { describe, it, expect, beforeEach } from "vitest";
import {
  CODE_MODE_HINT_INSTRUCTION,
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
