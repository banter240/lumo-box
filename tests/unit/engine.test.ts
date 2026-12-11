/**
 * Contract tests for the connector engine adapter.
 *
 * Pins the napi invoke envelope contract (single JSON string, embedded
 * result value) against a fake registry, plus — when the native addon is
 * built — a real integration round-trip. The integration test is what would
 * have caught the string-vs-object transport bug immediately; the unit tests
 * pin the adapter behavior on every CI run without a rust toolchain.
 */
import { describe, expect, it } from "vitest";
import { existsSync } from "fs";
import { join } from "path";

import { ConnectorError } from "../../src/connectors/types.js";

function makeRegistryFixture(
  envelope: (tool: string, input: unknown) => unknown,
) {
  return {
    manifests: () => [
      {
        id: "bash",
        display_name: "Shell",
        version: "0.0.0-test",
        readiness: { state: "ready" },
        status: { state: "ready" },
        enabled: true,
        tools: [
          {
            name: "run",
            description: "run a command",
            input_schema: {
              type: "object",
              properties: { command: { type: "string" } },
            },
          },
        ],
      },
    ],
    invoke: async (_connectorId: string, toolName: string, input: unknown) =>
      envelope(toolName, input),
  };
}

async function harness(envelope: (tool: string, input: unknown) => unknown) {
  const { createEngineBackends } =
    await import("../../src/connectors/engine.js");
  return (
    await createEngineBackends(
      {
        filesystem: { enabled: false, roots: [], write: false },
        bash: { enabled: true },
        protected: [],
        addonDir: "/fixture",
      },
      makeRegistryFixture(envelope) as never,
    )
  ).backends;
}

describe("engine adapter — napi envelope contract", () => {
  it("parses a string envelope and unwraps the embedded result value", async () => {
    const backends = await harness(() =>
      JSON.stringify({ ok: true, value: { stdout: "hi", exit_code: 0 } }),
    );
    const result = await backends[1].run("run", { command: "hi" });
    expect(result).toEqual({ stdout: "hi", exit_code: 0 });
  });

  it("maps the error payload onto ConnectorError with the wire code", async () => {
    const backends = await harness(() =>
      JSON.stringify({
        ok: false,
        error: {
          code: "outside_roots",
          message: "path outside allowed roots: /etc",
        },
      }),
    );
    await expect(backends[1].run("run", {})).rejects.toMatchObject({
      code: "outside_roots",
      message: expect.stringContaining("outside allowed roots"),
    });
  });

  it("throws loudly on a non-string envelope instead of masking", async () => {
    const backends = await harness(() => ({ ok: true, value: 42 }));
    await expect(backends[1].run("run", {})).rejects.toBeInstanceOf(
      ConnectorError,
    );
  });

  it("throws loudly on an unparseable envelope with diagnostics", async () => {
    const backends = await harness(() => "not json at all");
    await expect(backends[1].run("run", {})).rejects.toMatchObject({
      message: expect.stringContaining("unparseable invoke envelope"),
    });
  });

  it("treats ok:true without value as undefined result", async () => {
    const backends = await harness(() => JSON.stringify({ ok: true }));
    expect(await backends[1].run("run", {})).toBeUndefined();
  });
});

const ADDON = join(
  process.cwd(),
  "build",
  "Release",
  "lumo-tools-core-napi.node",
);
describe("engine adapter — bridge compat and arming", () => {
  it("rewires the bridge's script dispatch into run's script input", async () => {
    const { createEngineBackends } =
      await import("../../src/connectors/engine.js");
    const backends = (
      createEngineBackends(
      {
        filesystem: { enabled: false, roots: [], write: false },
        bash: { enabled: true },
        protected: [],
      },
      {
        manifests: () => [
          {
            id: "bash",
            display_name: "Shell",
            version: "0.0.0-test",
            readiness: { state: "ready" },
            status: { state: "ready" },
            enabled: true,
            tools: [
              {
                name: "run",
                description: "run a command",
                input_schema: {},
              },
            ],
          },
        ],
        invoke: async (_cid, tool, input) =>
          JSON.stringify({
            ok: true,
            value: { tool, input },
          }),
      },
    )).backends;
    const bash = backends.find((b) => b.id === "bash")!;
    expect(bash.hasTool("script")).toBe(true);
    const out = (await bash.run("script", {
      program: "bash",
      args: ["-c", "echo x"],
    })) as { tool: string; input: { script: unknown } };
    expect(out.tool).toBe("run");
    expect(out.input.script).toMatchObject({
      program: "bash",
      args: ["-c", "echo x"],
    });
  });

  it("synthesizes blocked placeholders for unarmed connectors", async () => {
    const { createEngineBackends } =
      await import("../../src/connectors/engine.js");
    const backends = (
      createEngineBackends(
      {
        filesystem: { enabled: true, roots: [], write: false },
        bash: { enabled: false },
        protected: [],
      },
      // Mimics the addon arming rules: nothing is armed (bash disabled,
      // filesystem without roots), so both fall back to placeholders.
      {
        manifests: () => [],
        invoke: async () => {
          throw new Error("unreachable");
        },
      },
    )).backends;
    expect(backends.map((b) => b.id).sort()).toEqual(["bash", "filesystem"]);
    for (const b of backends) {
      expect(b.manifest().readiness.state).toBe("blocked");
      expect(b.manifest().tools).toEqual([]);
      // Routing names stay known even for unarmed connectors; invocation is
      // what fails.
      expect(b.hasTool(b.id === "bash" ? "run" : "fs_read")).toBe(true);
      await expect(b.run("run", {})).rejects.toMatchObject({
        code: "not_found",
      });
    }
  });
});

describe.skipIf(!existsSync(ADDON))("engine — real addon integration", () => {
  it("executes bash through the native addon end-to-end", async () => {
    const { createEngineBackends } =
      await import("../../src/connectors/engine.js");
    const backends = createEngineBackends({
      filesystem: { enabled: false, roots: [process.cwd()], write: false },
      bash: { enabled: true },
      protected: [],
    }).backends;
    const bash = backends.find((b) => b.id === "bash")!;
    const out = (await bash.run("run", {
      command: "echo napi-contract-ok",
    })) as { stdout?: string };
    expect(out.stdout?.trim()).toBe("napi-contract-ok");
  });
});
