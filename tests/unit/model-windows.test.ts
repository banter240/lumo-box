/**
 * model-windows: live per-model context windows in /v1/models.
 *
 * Regression pins:
 * 1. The advertised context_window is the LIVE per-model value from
 *    GET ai/v1/models when Proton reports one, the calibrated constant
 *    otherwise (the old behavior — one hardcoded number for every tier —
 *    made OpenCode size compaction against a phantom 262144 window).
 * 2. Parse hardening: garbage/null/empty payloads keep the fallback.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __setLiveWindowsForTest,
  contextWindowFor,
} from "../../src/api/model-windows.js";
import { MODELS } from "../../src/app/const.js";

describe("model-windows", () => {
  afterEach(() => {
    __setLiveWindowsForTest(undefined);
  });

  it("serves the live per-model window when present", () => {
    __setLiveWindowsForTest(new Map([["lumo-max", 130000]]));
    expect(contextWindowFor("lumo-max", MODELS.CONTEXT_WINDOW)).toBe(130000);
  });

  it("falls back to the constant for unknown ids and empty tables", () => {
    __setLiveWindowsForTest(new Map([["lumo-max", 130000]]));
    expect(contextWindowFor("lumo-lite", MODELS.CONTEXT_WINDOW)).toBe(
      MODELS.CONTEXT_WINDOW,
    );
    __setLiveWindowsForTest(undefined);
    expect(contextWindowFor("lumo-max", MODELS.CONTEXT_WINDOW)).toBe(
      MODELS.CONTEXT_WINDOW,
    );
  });
});

describe("model-windows refresh parse (hardening)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    __setLiveWindowsForTest(undefined);
  });

  it("ignores non-list payloads and keeps the fallback", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ object: "list", data: "nope" }), {
            status: 200,
          }),
      ),
    );
    const { refreshModelWindows } =
      await import("../../src/api/model-windows.js");
    await refreshModelWindows();
    expect(contextWindowFor("lumo-max", MODELS.CONTEXT_WINDOW)).toBe(
      MODELS.CONTEXT_WINDOW,
    );
  });

  it("loads a well-formed list", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              object: "list",
              data: [{ id: "lumo-max", max_context_length: 130000 }],
            }),
            { status: 200 },
          ),
      ),
    );
    const { refreshModelWindows } =
      await import("../../src/api/model-windows.js");
    await refreshModelWindows();
    expect(contextWindowFor("lumo-max", MODELS.CONTEXT_WINDOW)).toBe(130000);
  });
});
