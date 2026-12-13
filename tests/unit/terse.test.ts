/**
 * Terse mode: gating matrix for terseInstruction + prepareToolsAndInstructions.
 *
 * Config contract (shared, lifted from server.terse):
 * - enabled: on by default
 * - appliesTo: "agentic" (default) = only when the client brings its own
 *   tools[] (agents: many turns, reply length burns the per-turn output
 *   cap); "no-system" = only when the client sends NO system prompt;
 *   "always" = every request
 * - suppressed in JSON mode (extraInstructions set via buildJsonFormatInstruction)
 *
 * These tests run against the real config defaults (enabled: true,
 * appliesTo: "agentic"), which is what config.defaults.yaml ships.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  terseInstruction,
  prepareToolsAndInstructions,
} from "../../src/api/request-prep.js";
import { getServerConfig } from "../../src/app/config.js";

/** Flip appliesTo for one case; restores the shipped default afterwards. */
function withAppliesTo(
  value: "agentic" | "no-system" | "always",
  fn: () => void,
) {
  const terse = getServerConfig().terse as { appliesTo: string };
  const prev = terse.appliesTo;
  terse.appliesTo = value;
  try {
    fn();
  } finally {
    terse.appliesTo = prev;
  }
}

describe("terseInstruction (agentic default)", () => {
  it("fires when the client brings tools (agentic traffic)", () => {
    const out = terseInstruction(true, false, true);
    expect(out).toBeTruthy();
    expect(out).toContain("concise");
  });

  it("is suppressed when the client brings no tools", () => {
    // Human-facing clients (voice, chat integrations, scripts): their
    // reply IS the product — never tell the model to shorten it.
    expect(terseInstruction(true, false, false)).toBeUndefined();
    expect(terseInstruction(false, false, false)).toBeUndefined();
  });

  it("is suppressed in JSON mode", () => {
    expect(terseInstruction(false, true, true)).toBeUndefined();
  });

  it("is suppressed when the client system prompt already demands brevity", () => {
    // Lumo Code's /terse appends exactly this to its own system prompt;
    // OpenCode agents may carry their own brevity rule too. One brevity
    // instruction per system turn is enough — the server copy skips.
    for (const system of [
      "Keep replies concise. Skip preambles.",
      "Reply style: brief.",
      "You must be terse.",
      "Answer briefly.",
      "Keep the answer short.",
      "Answer concisely.",
      "Respond tersely.",
      "Keep responses short.",
    ]) {
      expect(terseInstruction(true, false, true, system)).toBeUndefined();
    }
    // A miss never widens the gap: unrecognized wording still gets the
    // server copy — worst case a duplicate, never a missing brevity rule.
    expect(
      terseInstruction(true, false, true, "Du bist ein Coding-Agent."),
    ).toBeTruthy();
  });

  it("fires under a client system prompt without brevity wording", () => {
    expect(
      terseInstruction(true, false, true, "You are a helpful coding agent."),
    ).toBeTruthy();
  });
});

describe("terseInstruction (explicit appliesTo modes)", () => {
  it("no-system: fires only without a client system prompt", () => {
    withAppliesTo("no-system", () => {
      expect(terseInstruction(false, false, false)).toBeTruthy();
      expect(terseInstruction(true, false, true)).toBeUndefined();
    });
  });

  it("always: fires regardless of system prompt and tools", () => {
    withAppliesTo("always", () => {
      expect(terseInstruction(true, false, true)).toBeTruthy();
      expect(terseInstruction(true, false, false)).toBeTruthy();
      expect(terseInstruction(false, false, false)).toBeTruthy();
    });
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

  it("appends terse when the client brings tools, even under its system prompt (native)", () => {
    const prepared = prepareToolsAndInstructions(
      [fnTool],
      "auto",
      "You are a coding agent. Be verbose in final answers.",
    );
    expect(prepared.instructions).toContain("concise");
  });

  it("does not append terse when the client brings no tools (agentic default)", () => {
    const prepared = prepareToolsAndInstructions(undefined, "auto", undefined);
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

  it("always mode: appends terse even without tools", () => {
    withAppliesTo("always", () => {
      const prepared = prepareToolsAndInstructions(
        undefined,
        "auto",
        undefined,
      );
      expect(prepared.instructions).toContain("concise");
    });
  });
});
