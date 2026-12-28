/**
 * Connector registry tests: policy routing, approval gate timing,
 * enablement, manifest shape, namespaced names — plus the standalone
 * browser connector. Execution semantics (containment, bash capture) are
 * owned by the crate (crates/lumo-tools-core) and pinned by its upstream
 * tests; the engine adapter envelope is pinned in engine.test.ts.
 */

import { describe, it, expect } from "vitest";
import { BrowserConnector } from "../../src/connectors/browser.js";
import { ConnectorRegistry } from "../../src/connectors/registry.js";
import { ApprovalGate } from "../../src/connectors/approval-gate.js";
import { ConnectorError } from "../../src/connectors/types.js";
import type { WebappConfig } from "../../src/app/config.js";
import type { ApprovalRequest } from "../../src/connectors/types.js";
import type { EngineRegistry } from "../../src/connectors/engine.js";

function expectConnectorError(
  promise: Promise<unknown>,
  code: string,
): Promise<void> {
  return promise.then(
    () => {
      throw new Error("expected ConnectorError");
    },
    (error: unknown) => {
      expect(error).toBeInstanceOf(ConnectorError);
      expect((error as ConnectorError).code).toBe(code);
    },
  );
}

/** Addon-style manifest for the fake engine registry (napi lib.rs shape). */
function engineManifest(id: string, tools: string[]): Record<string, unknown> {
  return {
    id,
    display_name: id === "bash" ? "Shell" : "Filesystem",
    version: "1.0.0",
    readiness: { state: "ready" },
    status: { state: "ready" },
    enabled: true,
    tools: tools.map((name) => ({
      name,
      description: `${id} tool ${name}`,
      input_schema: { type: "object", properties: {} },
    })),
  };
}

/**
 * Fake engine registry mirroring the addon's arming rules
 * (crates/lumo-tools-core-napi/src/lib.rs): bash arms iff enabled,
 * filesystem arms iff roots are non-empty. Invoke answers with a canned
 * success envelope so registry semantics can be pinned in isolation.
 */
function fakeEngineRegistry(options: {
  bashEnabled: boolean;
  roots: string[];
  writeEnabled?: boolean;
}): EngineRegistry {
  const writeTools =
    options.writeEnabled === false ? [] : ["fs_write", "fs_edit"];
  return {
    manifests: () => [
      ...(options.bashEnabled ? [engineManifest("bash", ["run"])] : []),
      ...(options.roots.length > 0
        ? [
            engineManifest("filesystem", [
              "fs_read",
              "fs_search",
              ...writeTools,
            ]),
          ]
        : []),
    ],
    invoke: async (connectorId, toolName, input) =>
      JSON.stringify({
        ok: true,
        value: { connectorId, toolName, input },
      }),
  };
}

describe("approval gate", () => {
  it("times out to denied when nobody answers", async () => {
    const gate = new ApprovalGate(20);
    const result = await gate.ask("bash", "run", { code: "x" });
    expect(result).toBe(false);
    expect(gate.pendingCount()).toBe(0);
  });

  it("resolves when responded in time", async () => {
    const requests: ApprovalRequest[] = [];
    const gate = new ApprovalGate(5000, (request) => requests.push(request));
    const decision = gate.ask("bash", "run", { code: "x" });
    const request = await new Promise<ApprovalRequest>((resolve) => {
      const poll = setInterval(() => {
        if (requests.length > 0) {
          clearInterval(poll);
          resolve(requests[0]!);
        }
      }, 5);
    });
    expect(gate.respond(request.requestId, true)).toBe(true);
    expect(await decision).toBe(true);
  });

  it("ignores answers for unknown ids", () => {
    const gate = new ApprovalGate(1000);
    expect(gate.respond("nope", true)).toBe(false);
  });

  it("re-prompts when the arguments differ from the always-approved call", async () => {
    const requests: ApprovalRequest[] = [];
    const gate = new ApprovalGate(5000, (request) => requests.push(request));
    const first = gate.ask("bash", "run", { command: "echo a" });
    await new Promise<void>((resolve) => {
      const poll = setInterval(() => {
        if (requests.length > 0) {
          clearInterval(poll);
          resolve();
        }
      }, 5);
    });
    expect(gate.respond(requests[0]!.requestId, true, true)).toBe(true);
    expect(await first).toBe(true);
    // Same arguments: settles without prompting.
    expect(gate.isAlwaysApproved("bash", "run", { command: "echo a" })).toBe(true);
    // Different arguments: the fingerprint pin does not cover them.
    expect(gate.isAlwaysApproved("bash", "run", { command: "rm -rf /" })).toBe(false);
  });

  it("honors pre-fingerprint always-allows (backwards compatibility)", async () => {
    const requests: ApprovalRequest[] = [];
    const gate = new ApprovalGate(5000, (request) => requests.push(request));
    const decision = gate.ask("filesystem", "fs_read", { path: "a.txt" });
    await new Promise<void>((resolve) => {
      const poll = setInterval(() => {
        if (requests.length > 0) {
          clearInterval(poll);
          resolve();
        }
      }, 5);
    });
    gate.respond(requests[0]!.requestId, true, true);
    expect(await decision).toBe(true);
    // Pin was stored WITH a fingerprint (respond always stores one), so a
    // different path re-prompts — no heuristic ever widens a fresh pin.
    expect(gate.isAlwaysApproved("filesystem", "fs_read", { path: "b.txt" })).toBe(
      false,
    );
    // Input-less check keeps approving so a pin never silently lapses.
    expect(gate.isAlwaysApproved("filesystem", "fs_read")).toBe(true);
  });

  it("honors explicitly seeded legacy pins argument-agnostically", () => {
    const gate = new ApprovalGate(5000);
    // Simulates restoring a pre-fingerprint pin from a persisted
    // connector_state.json via pinAlwaysAllowed.
    gate.pinAlwaysAllowed("bash", "run");
    expect(gate.isAlwaysApproved("bash", "run", { command: "anything" })).toBe(
      true,
    );
    // A legacy pin on one pair never widens a fresh fingerprint pin on
    // another — pairs are independent.
    gate.ask("filesystem", "fs_read", { path: "a.txt" });
    expect(gate.isAlwaysApproved("filesystem", "fs_read", { path: "b.txt" })).toBe(
      false,
    );
  });
});

describe("registry policy routing", () => {
  function registry(
    onAsk?: (request: ApprovalRequest) => void,
    overrides?: Partial<{
      filesystemEnabled: boolean;
      bashEnabled: boolean;
      roots: string[];
      write: "auto_approve" | "ask" | "disable";
      bashPolicy: "auto_approve" | "ask" | "disable";
    }>,
  ) {
    const filesystemEnabled = overrides?.filesystemEnabled ?? true;
    const bashEnabled = overrides?.bashEnabled ?? true;
    const roots = overrides?.roots ?? ["/fake-root"];
    const write = overrides?.write ?? "disable";
    const config = {
      filesystem: {
        enabled: filesystemEnabled,
        roots,
        read: "auto_approve",
        write,
      },
      bash: {
        enabled: bashEnabled,
        policy: overrides?.bashPolicy ?? "ask",
      },
      browser: { enabled: false, policy: "auto_approve" },
      approvals: { timeoutSec: 1 },
    } as unknown as WebappConfig["connectors"];
    return new ConnectorRegistry(
      config,
      onAsk,
      undefined,
      fakeEngineRegistry({
        bashEnabled,
        roots,
        writeEnabled: write !== "disable",
      }),
    );
  }

  it("serves manifests and namespaced tools", () => {
    const reg = registry();
    const ids = reg
      .manifests()
      .map((m) => m.id)
      .sort();
    // Desktop contract (tools.rs): filesystem + bash register always; the
    // browser connector is not part of the desktop registry.
    expect(ids).toEqual(["bash", "filesystem"]);
    const names = reg.namespacedTools().map((t) => t.name);
    expect(names).toContain("filesystem__fs_read");
    expect(names).toContain("bash__run");
  });

  it("routes auto-policy reads straight to the engine", async () => {
    const reg = registry();
    const result = (await reg.invoke("filesystem", "fs_read", {
      path: "notes.txt",
    })) as { toolName: string; input: { path: string } };
    expect(result.toolName).toBe("fs_read");
    expect(result.input.path).toBe("notes.txt");
  });

  it("blocks deny-policy writes before the engine sees them", async () => {
    const reg = registry();
    await expectConnectorError(
      reg.invoke("filesystem", "fs_write", { path: "x.txt", content: "x" }),
      "denied",
    );
  });

  it("holds ask-policy calls until approved", async () => {
    const reg = registry((request) => {
      // approve asynchronously, like the SSE responder would
      setTimeout(() => reg.respondApproval(request.requestId, true), 10);
    });
    const result = (await reg.invoke("bash", "run", {
      command: "echo approved-run",
    })) as { input: { command: string } };
    expect(result.input.command).toBe("echo approved-run");
  });

  it("denies ask-policy calls when the answer is no", async () => {
    const reg = registry((request) => {
      setTimeout(() => reg.respondApproval(request.requestId, false), 10);
    });
    await expectConnectorError(
      reg.invoke("bash", "run", { command: "echo x" }),
      "denied",
    );
  });

  it("forces read-only in schedule context even for auto tools", async () => {
    const reg = registry();
    await expectConnectorError(
      reg.invoke(
        "filesystem",
        "fs_write",
        { path: "sched.txt", content: "x" },
        { read_only: true },
      ),
      "denied",
    );
  });

  it("rejects unknown connectors and tools", async () => {
    const reg = registry();
    await expectConnectorError(reg.invoke("nope", "run", {}), "not_found");
    await expectConnectorError(
      reg.invoke("filesystem", "not_a_tool", {}),
      "not_found",
    );
  });

  it("routes the bridge's bash script dispatch through the bash policy", async () => {
    // The vendored skill runtime calls ("bash", "script") — upstream folded
    // it into run, so it must stay routable under the same policy gate.
    const reg = registry(
      (request) => {
        setTimeout(() => reg.respondApproval(request.requestId, true), 10);
      },
      { bashPolicy: "ask" },
    );
    const result = (await reg.invoke("bash", "script", {
      program: "bash",
      args: ["-c", "echo skill"],
    })) as { input: { script: unknown } };
    expect(result.input.script).toMatchObject({ program: "bash" });
  });

  it("keeps deny-policy write tools routable but blocked", async () => {
    // write=deny hides the tools from the manifest but the registry must
    // answer "blocked by policy", not "unknown tool" — the retired ts
    // backend behaved the same way.
    const reg = registry(undefined, { write: "disable" });
    const names = reg.namespacedTools().map((t) => t.name);
    expect(names).not.toContain("filesystem__fs_write");
    expect(
      reg
        .manifests()
        .find((m) => m.id === "filesystem")!
        .tools.map((t) => t.name),
    ).not.toContain("fs_write");
    await expectConnectorError(
      reg.invoke("filesystem", "fs_write", { path: "x.txt", content: "x" }),
      "denied",
    );
  });

  it("shows disabled connectors as not enabled instead of hiding them", () => {
    const config = {
      filesystem: { enabled: false, roots: [], read: "auto_approve", write: "disable" },
      bash: {
        enabled: false,
        policy: "ask",
      },
      browser: { enabled: false, policy: "auto_approve" },
      approvals: { timeoutSec: 1 },
    } as unknown as WebappConfig["connectors"];
    const reg = new ConnectorRegistry(
      config,
      undefined,
      undefined,
      fakeEngineRegistry({ bashEnabled: false, roots: [] }),
    );
    // Desktop contract (tools.rs): the registry always holds filesystem +
    // bash; disabled ones show as not connected and refuse invocation.
    expect(
      reg
        .manifests()
        .map((m) => m.id)
        .sort(),
    ).toEqual(["bash", "filesystem"]);
    expect(reg.manifests().every((m) => m.enabled === false)).toBe(true);
  });

  it("autoApprove bypasses ask policies but not disable", async () => {
    const asked: ApprovalRequest[] = [];
    const askedReg = registry((request) => asked.push(request), {
      bashPolicy: "ask",
    });
    // No autoApprove: policy ask routes through the approval gate (times out).
    await expectConnectorError(
      askedReg.invoke("bash", "run", { command: "echo x" }),
      "denied",
    );
    expect(asked).toHaveLength(1);
    // Unattended run: ask is granted up front, never prompted.
    const result = (await askedReg.invoke(
      "bash",
      "run",
      { command: "echo x" },
      { autoApprove: true },
    )) as { toolName: string };
    expect(result.toolName).toBe("run");
    expect(asked).toHaveLength(1);
    // Disable policy still blocks even with autoApprove.
    const disabledWrite = registry(undefined, { write: "disable" });
    await expectConnectorError(
      disabledWrite.invoke(
        "filesystem",
        "fs_write",
        { path: "x.txt", content: "x" },
        { autoApprove: true },
      ),
      "denied",
    );
  });

  it("disabled connectors refuse invocation even with a good tool name", async () => {
    const reg = registry(undefined, { filesystemEnabled: false });
    await expectConnectorError(
      reg.invoke("filesystem", "fs_read", { path: "x" }),
      "denied",
    );
  });
});

describe("browser connector", () => {
  // Desktop does not register the browser connector; the class is kept as a
  // standalone building block, so these tests exercise it directly.
  function browser(policy: "auto_approve" | "ask" | "disable" = "auto_approve") {
    return new BrowserConnector(policy);
  }

  it("fetches a public URL and returns text", async () => {
    const result = (await browser().run("fetch", {
      url: "https://example.com/",
    })) as { status: number; body: string };
    expect(result.status).toBe(200);
    expect(result.body).toContain("Example Domain");
  });

  it("strips html tags and scripts", async () => {
    const result = (await browser().run("fetch", {
      url: "https://example.com/",
    })) as { body: string };
    expect(result.body).not.toContain("<");
  });

  it("refuses loopback and private hosts", async () => {
    for (const url of [
      "http://127.0.0.1:18080/health",
      "http://localhost/x",
      "http://192.168.1.1/router",
      "http://10.0.0.1/x",
    ]) {
      await expectConnectorError(browser().run("fetch", { url }), "denied");
    }
  });

  it("rejects invalid and non-http schemes", async () => {
    await expectConnectorError(
      browser().run("fetch", { url: "not-a-url" }),
      "invalid_input",
    );
    await expectConnectorError(
      browser().run("fetch", { url: "file:///etc/passwd" }),
      "invalid_input",
    );
  });

  it("rejects missing urls", async () => {
    await expectConnectorError(browser().run("fetch", {}), "invalid_input");
  });
});

describe("bash armement: config.yaml is the SSOT", () => {
  const ENV_KEYS = ["BOX_DISARM_BASH"];

  function withEnv(values: Record<string, string | undefined>): () => void {
    const saved = ENV_KEYS.map((k) => [k, process.env[k]] as const);
    for (const [k, v] of Object.entries(values)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    return () => {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    };
  }

  /** Same shape as the policy-routing harness: injected fake engine. */
  function gatedRegistry(bashEnabled: boolean) {
    const config = {
      filesystem: {
        enabled: true,
        roots: ["/fake-root"],
        read: "auto_approve",
        write: "disable",
      },
      bash: { enabled: bashEnabled, policy: "ask" },
      browser: { enabled: false, policy: "auto_approve" },
      approvals: { timeoutSec: 1 },
    } as unknown as WebappConfig["connectors"];
    return new ConnectorRegistry(config, undefined, undefined,
      fakeEngineRegistry({
        bashEnabled: true,
        roots: ["/fake-root"],
        writeEnabled: false,
      }),
    );
  }

  it("arms bash when the config enables it — also in containers (config is the SSOT)", () => {
    // No double gate anymore: whoever controls config.yaml controls shell
    // access, the same person who controls the container volume mounts.
    const restore = withEnv({ BOX_DISARM_BASH: undefined });
    try {
      expect(
        gatedRegistry(true).namespacedTools().some((t) => t.name.startsWith("bash__")),
      ).toBe(true);
    } finally {
      restore();
    }
  });

  it("never enables bash when the config disables it", () => {
    const restore = withEnv({ BOX_DISARM_BASH: undefined });
    try {
      expect(
        gatedRegistry(false).namespacedTools().some((t) => t.name.startsWith("bash__")),
      ).toBe(false);
    } finally {
      restore();
    }
  });

  it("BOX_DISARM_BASH=1 (kill switch) disarms even when the config enables it", () => {
    const restore = withEnv({ BOX_DISARM_BASH: "1" });
    try {
      expect(
        gatedRegistry(true).namespacedTools().some((t) => t.name.startsWith("bash__")),
      ).toBe(false);
    } finally {
      restore();
    }
  });
});

describe("mcp endpoint migration (upstream build_mcp_connectors parity)", () => {
  const legacyServer = {
    id: "atlassian",
    display_name: "Atlassian",
    transport: { type: "http", url: "https://mcp.atlassian.com/v1/mcp", auth: { type: "oauth" } },
  };

  function migratingEngine(): EngineRegistry & {
    migrateMcpServers: (servers: unknown[]) => Promise<{ servers: unknown[]; migrated: string[] }>;
  } {
    return {
      ...fakeEngineRegistry({ bashEnabled: true, roots: [] }),
      migrateMcpServers: async (servers) => {
        const migrated = servers
          .filter((s) => (s as { transport?: { url?: string } }).transport?.url?.includes("/v1/mcp"))
          .map((s) => (s as { id: string }).id);
        return {
          servers: servers.map((s) => {
            const server = s as { transport: { url: string } };
            if (migrated.includes((s as { id: string }).id)) {
              return { ...server, transport: { ...server.transport, url: "https://mcp.atlassian.com/v2/mcp" } };
            }
            return server;
          }),
          migrated,
        };
      },
    } as EngineRegistry & {
      migrateMcpServers: (servers: unknown[]) => Promise<{ servers: unknown[]; migrated: string[] }>;
    };
  }

  function registryFor(engine?: EngineRegistry): ConnectorRegistry {
    const config = {
      filesystem: { enabled: false, roots: [], policy: "ask" },
      bash: { enabled: false, policy: "ask" },
      browser: { enabled: false, policy: "auto_approve" },
      approvals: { timeoutSec: 1 },
    } as unknown as WebappConfig["connectors"];
    return new ConnectorRegistry(
      config,
      () => {},
      () => {},
      engine,
    );
  }

  it("forwards the saved list and returns the rewritten one", async () => {
    const registry = registryFor(migratingEngine());
    const outcome = await registry.migrateMcpServers([legacyServer]);
    expect(outcome.migrated).toEqual(["atlassian"]);
    expect((outcome.servers[0] as { transport: { url: string } }).transport.url).toBe(
      "https://mcp.atlassian.com/v2/mcp",
    );
  });

  it("throws not_found when the addon predates migrateMcpServers", async () => {
    const registry = registryFor(fakeEngineRegistry({ bashEnabled: true, roots: [] }));
    await expectConnectorError(registry.migrateMcpServers([]), "not_found");
  });
});
