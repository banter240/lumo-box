/**
 * Terse mode: gating matrix for terseInstruction + prepareToolsAndInstructions.
 *
 * Config contract (shared, lifted from server.terse):
 * - enabled: on by default
 * - appliesTo: "no-system" (default) = only when the client sends NO system
 *   prompt; "always" = append even under client system prompts
 * - suppressed in JSON mode (extraInstructions set via buildJsonFormatInstruction)
 *
 * These tests run against the real config defaults (enabled: true,
 * appliesTo: "no-system"), which is what config.defaults.yaml ships.
 */

import { describe, it, expect } from "vitest";
import {
  terseInstruction,
  prepareToolsAndInstructions,
} from "../../src/api/request-prep.js";

describe("terseInstruction", () => {
  it("fires without a client system prompt (no-system default)", () => {
    const out = terseInstruction(false, false);
    expect(out).toBeTruthy();
    expect(out).toContain("concise");
  });

  it("is suppressed when the client sends a system prompt (no-system)", () => {
    expect(terseInstruction(true, false)).toBeUndefined();
  });

  it("is suppressed in JSON mode", () => {
    expect(terseInstruction(false, true)).toBeUndefined();
  });

  it("json mode wins over system-present", () => {
    expect(terseInstruction(true, true)).toBeUndefined();
  });
});

describe("prepareToolsAndInstructions terse integration", () => {
  const fnTool = {
    type: "function" as const,
    function: {
      name: "bash",
      description: "run",
      parameters: { type: "object", properties: {} },
    },
  };

  it("appends terse when no system prompt and tools ride along (native)", () => {
    const prepared = prepareToolsAndInstructions([fnTool], "auto", undefined);
    expect(prepared.instructions).toContain("concise");
  });

  it("appends terse on the no-tools fallback path", () => {
    const prepared = prepareToolsAndInstructions(undefined, "auto", undefined);
    expect(prepared.instructions).toContain("concise");
  });

  it("does not append terse when a client system prompt is present", () => {
    const prepared = prepareToolsAndInstructions(
      [fnTool],
      "auto",
      "You are a coding agent. Be verbose in final answers.",
    );
    expect(prepared.instructions).not.toContain("Skip preambles");
  });

  it("does not append terse when a JSON format instruction rides along", () => {
    const prepared = prepareToolsAndInstructions(
      [fnTool],
      "auto",
      undefined,
      'Respond ONLY with valid JSON matching this schema: {"a": 1}',
    );
    expect(prepared.instructions).not.toContain("Skip preambles");
  });
});
