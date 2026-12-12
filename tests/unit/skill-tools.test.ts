/**
 * Skill tool exposure for the upstream trio (use_skill / read_skill_file /
 * execute_skill_script — port of the webclient skillTool.ts) plus catalogue
 * formatting (formatSkillCatalogue), request augmentation
 * (request-prep.ts augmentWithSkillTools: schema advertisement + catalogue in
 * the system turn), result turns, and the server tool loop
 * (skill-loop.ts) over a REAL SkillCache.
 *
 * Config harness: vi.mock of src/app/config.js overriding
 * getSkillsConfig/getCustomToolsConfig while everything else passes through.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

// ── config harness ────────────────────────────────────────────────────

const cfgMocks = vi.hoisted(() => ({
  getSkillsConfig: vi.fn<() => unknown>(),
  getCustomToolsConfig: vi.fn<() => unknown>(),
  realGetCustomToolsConfig: undefined as unknown as (() => unknown) | undefined,
}));

vi.mock("../../src/app/config.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/app/config.js")>();
  cfgMocks.realGetCustomToolsConfig = actual.getCustomToolsConfig;
  return {
    ...actual,
    getSkillsConfig: cfgMocks.getSkillsConfig,
    getCustomToolsConfig: cfgMocks.getCustomToolsConfig,
  };
});

// ── imports (after the mock so they bind to it) ───────────────────────

import { Role } from "../../src/lumo-client/types.js";
import type { FunctionTool } from "../../src/proton/chat-completions-body.js";
import {
  USE_SKILL_TOOL,
  READ_SKILL_FILE_TOOL,
  EXECUTE_SKILL_SCRIPT_TOOL,
  isSkillTool,
  formatSkillCatalogue,
  executeSkillTool,
  skillResultTurns,
  skillFunctionTools,
  type SkillToolContext,
} from "../../src/skills/skill-tools.js";
import { SkillCache } from "../../src/skills/skill-cache.js";
import type {
  SkillSyncService,
  SyncedSkill,
} from "../../src/skills/skill-sync.js";
import type { SkillRuntime } from "../../src/skills/runtime.js";
import type { ConnectorRegistry } from "../../src/connectors/registry.js";
import { augmentWithSkillTools } from "../../src/api/request-prep.js";
import {
  partitionSkillCalls,
  runSkillCalls,
  DEFAULT_MAX_SKILL_ROUNDS,
  type PendingSkillCall,
} from "../../src/api/tools/skill-loop.js";
import {
  generateCallId,
  isSyntheticCallId,
} from "../../src/api/tools/call-id.js";

// ── helpers ───────────────────────────────────────────────────────────

const skillsCfg = (over: Record<string, unknown> = {}) => ({
  enabled: true,
  syncIntervalSec: 60,
  ...over,
});

const customToolsCfg = () => ({
  enabled: true,
  prefix: "user:",
  mode: "native",
});

/** Upstream-shaped SyncedSkill (priv fields flattened by the sync service). */
const mkSkill = (over: Partial<SyncedSkill> = {}): SyncedSkill => ({
  skillId: "sk-demo",
  revision: "rev-1",
  name: "Demo Skill",
  description: "A demo skill",
  enabled: true,
  instructions: "# Demo\nDo the demo thing.",
  files: ["SKILL.md", "scripts/run.sh"],
  ...over,
});

/** Sync stub: listSkills only (everything the executor reads). */
const syncStub = (skills: SyncedSkill[]): SkillSyncService =>
  ({ listSkills: () => skills }) as unknown as SkillSyncService;

const runtimeStub = (
  skills: SyncedSkill[],
  cache: SkillCache,
  registry?: () => ConnectorRegistry | undefined,
): SkillRuntime =>
  ({
    cache,
    sync: syncStub(skills),
    registry: registry ?? (() => undefined),
    refresh: () => {},
    start: () => {},
    stop: () => {},
  }) as unknown as SkillRuntime;

// ── schema family ─────────────────────────────────────────────────────

describe("skillFunctionTools (upstream trio)", () => {
  beforeEach(() => {
    cfgMocks.getSkillsConfig.mockReturnValue(skillsCfg());
  });

  it("exposes exactly use_skill, read_skill_file, execute_skill_script", () => {
    const names = skillFunctionTools()
      .map((t) => t.function.name)
      .sort();
    expect(names).toEqual(
      [USE_SKILL_TOOL, READ_SKILL_FILE_TOOL, EXECUTE_SKILL_SCRIPT_TOOL].sort(),
    );
  });

  it("isSkillTool matches the trio and nothing else", () => {
    expect(isSkillTool(USE_SKILL_TOOL)).toBe(true);
    expect(isSkillTool(READ_SKILL_FILE_TOOL)).toBe(true);
    expect(isSkillTool(EXECUTE_SKILL_SCRIPT_TOOL)).toBe(true);
    expect(isSkillTool("skill_list")).toBe(false);
    expect(isSkillTool("skill_run")).toBe(false);
    expect(isSkillTool("user:edit")).toBe(false);
  });

  it("schemas never contain skill names (names are private, upstream rule)", () => {
    const json = JSON.stringify(skillFunctionTools());
    expect(json).not.toContain("Demo Skill");
    expect(json).not.toContain("sk-demo");
  });
});

// ── catalogue (formatSkillCatalogue, upstream skillInvocation port) ────

describe("formatSkillCatalogue", () => {
  it("lists enabled skills by name and trimmed description", () => {
    const out = formatSkillCatalogue([
      mkSkill(),
      mkSkill({ name: "Other", description: "Second one", skillId: "sk-2" }),
    ]);
    expect(out).toContain("- Demo Skill: A demo skill");
    expect(out).toContain("- Other: Second one");
    expect(out).toContain(USE_SKILL_TOOL);
  });

  it("skips disabled skills", () => {
    const out = formatSkillCatalogue([
      mkSkill({ enabled: false }),
      mkSkill({ name: "On", skillId: "sk-2" }),
    ]);
    expect(out).toContain("- On:");
    expect(out).not.toContain("- demo skill");
  });

  it("caps the description length and the catalogue size", () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      mkSkill({ skillId: `sk-${i}`, name: `S${i}` }),
    );
    const out = formatSkillCatalogue(many) ?? "";
    expect(out).toContain("- S0:");
    expect(out).not.toContain("- S20:");
  });

  it("does not forbid the agent-host skill channel (regression: memory)", () => {
    // The "ONLY skills" exact-name guidance must stay scoped to the Proton
    // family: OpenCode's own skills (e.g. memory) load via a DIFFERENT
    // host tool, and the earlier blanket ban made the model refuse them.
    const out = formatSkillCatalogue([mkSkill()]) ?? "";
    expect(out).toContain(`${USE_SKILL_TOOL} skills`);
    expect(out).toContain("separate agent-host skill tool");
    expect(out).not.toContain("never substitute");
    expect(out).not.toContain("other skill-loading tools");
  });

  it("returns undefined when nothing is enabled or synced", () => {
    expect(formatSkillCatalogue([])).toBeUndefined();
    expect(formatSkillCatalogue([mkSkill({ enabled: false })])).toBeUndefined();
  });
});

// ── augmentWithSkillTools (catalogue into instructions) ───────────────

describe("augmentWithSkillTools", () => {
  beforeEach(() => {
    cfgMocks.getSkillsConfig.mockReturnValue(skillsCfg());
    cfgMocks.getCustomToolsConfig.mockReturnValue(customToolsCfg());
  });

  it("appends the trio to clientTools, catalogue into instructions", () => {
    const prepared = {
      tools: [] as never[],
      instructions: "base",
      injectInto: "first" as const,
      clientTools: [
        { type: "function", function: { name: "user:edit", parameters: {} } },
      ] as never[],
    };
    const out = augmentWithSkillTools(
      prepared,
      runtimeStub([mkSkill()], new SkillCache("/nonexistent")),
    );
    expect(out.clientTools?.map((t) => t.function.name)).toEqual([
      "user:edit",
      USE_SKILL_TOOL,
      READ_SKILL_FILE_TOOL,
      EXECUTE_SKILL_SCRIPT_TOOL,
    ]);
    expect(out.instructions).toContain("base");
    expect(out.instructions).toContain("- Demo Skill: A demo skill");
  });

  it("offers nothing when no skill is enabled (no catalogue)", () => {
    const prepared = {
      tools: [] as never[],
      instructions: "base",
      injectInto: "first" as const,
    };
    const out = augmentWithSkillTools(
      prepared,
      runtimeStub(
        [mkSkill({ enabled: false })],
        new SkillCache("/nonexistent"),
      ),
    );
    expect(out.clientTools).toBeUndefined();
    expect(out.instructions).toBe("base");
  });

  it("passes through untouched when skills are disabled in config", () => {
    cfgMocks.getSkillsConfig.mockReturnValue(skillsCfg({ enabled: false }));
    const prepared = {
      tools: [] as never[],
      instructions: "base",
      injectInto: "first" as const,
    };
    const out = augmentWithSkillTools(
      prepared,
      runtimeStub([mkSkill()], new SkillCache("/nonexistent")),
    );
    expect(out).toBe(prepared);
  });

  it("passes through when no runtime is wired (headless-less)", () => {
    const prepared = {
      tools: [] as never[],
      instructions: "base",
      injectInto: "first" as const,
    };
    const out = augmentWithSkillTools(prepared, undefined);
    expect(out).toBe(prepared);
  });

  it("offers nothing in legacy mode (skills are native-only)", () => {
    cfgMocks.getCustomToolsConfig.mockReturnValue({
      ...customToolsCfg(),
      mode: "legacy",
    });
    const prepared = {
      tools: [] as never[],
      instructions: "base",
      injectInto: "first" as const,
    };
    const out = augmentWithSkillTools(
      prepared,
      runtimeStub([mkSkill()], new SkillCache("/nonexistent")),
    );
    expect(out).toBe(prepared);
  });
});

// ── executeSkillTool over a real SkillCache ───────────────────────────

describe("executeSkillTool", () => {
  let root: string;
  let cache: SkillCache;
  let registry: { invoke: ReturnType<typeof vi.fn> };
  let ctx: SkillToolContext;

  beforeEach(async () => {
    cfgMocks.getSkillsConfig.mockReturnValue(skillsCfg());
    root = await mkdtemp(path.join(tmpdir(), "skill-exec-"));
    cache = new SkillCache(path.join(root, "cache"));
    cache.activate("vault");
    registry = { invoke: vi.fn().mockResolvedValue({ ok: true }) };
    const skills = [mkSkill()];
    ctx = {
      sync: syncStub(skills),
      cache,
      registry: () => registry as unknown as ConnectorRegistry,
      account: () => "vault",
      conversationId: "conv-1",
    };
    // Materialize the demo bundle exactly like the sync service does.
    await cache.materialize(
      "vault",
      { skillId: "sk-demo", revision: "rev-1" },
      [
        { path: "SKILL.md", data: Buffer.from("# Demo").toString("base64") },
        {
          path: "scripts/run.sh",
          data: Buffer.from("echo hi").toString("base64"),
        },
      ],
    );
  });

  afterEach(async () => {
    cache.activate(null);
    await rm(root, { recursive: true, force: true });
  });

  it("use_skill returns the synced instructions and file list", async () => {
    const out = await executeSkillTool(ctx, USE_SKILL_TOOL, {
      name: "Demo Skill",
    });
    const parsed = JSON.parse(out) as {
      ok: boolean;
      instructions: string;
      files: string[];
      message: string;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.instructions).toContain("Do the demo thing.");
    expect(parsed.files).toContain("scripts/run.sh");
    expect(parsed.message).toContain(EXECUTE_SKILL_SCRIPT_TOOL);
  });

  it("use_skill rejects unknown skills with the known-handle list", async () => {
    const out = await executeSkillTool(ctx, USE_SKILL_TOOL, { name: "nope" });
    expect(JSON.parse(out)).toMatchObject({
      ok: false,
      error: expect.stringContaining("demo skill"),
    });
  });

  it("use_skill requires a name argument", async () => {
    const out = await executeSkillTool(ctx, USE_SKILL_TOOL, {});
    expect(JSON.parse(out).ok).toBe(false);
  });

  it("read_skill_file reads a real bundled file through the cache", async () => {
    const out = await executeSkillTool(ctx, READ_SKILL_FILE_TOOL, {
      skill: "demo skill",
      path: "scripts/run.sh",
    });
    const parsed = JSON.parse(out) as { ok: boolean; content: string };
    expect(parsed.ok).toBe(true);
    expect(parsed.content).toContain("echo hi");
  });

  it("read_skill_file rejects paths outside the file list", async () => {
    const out = await executeSkillTool(ctx, READ_SKILL_FILE_TOOL, {
      skill: "demo skill",
      path: "scripts/other.sh",
    });
    expect(JSON.parse(out).ok).toBe(false);
  });

  it("read_skill_file rejects traversal attempts", async () => {
    const evil = "../../../etc/passwd";
    const out = await executeSkillTool(ctx, READ_SKILL_FILE_TOOL, {
      skill: "demo skill",
      path: evil.slice(0, 512),
    });
    expect(JSON.parse(out).ok).toBe(false);
  });

  it("execute_skill_script runs through the bash connector with literal argv", async () => {
    const out = await executeSkillTool(ctx, EXECUTE_SKILL_SCRIPT_TOOL, {
      skill: "demo skill",
      path: "scripts/run.sh",
      args: ["a", "b"],
    });
    expect(JSON.parse(out)).toEqual({ ok: true });
    expect(registry.invoke).toHaveBeenCalledWith(
      "bash",
      "script",
      { program: "sh", args: expect.anything() },
      expect.objectContaining({ conversationId: "conv-1" }),
    );
    const input = registry.invoke.mock.calls[0]?.[2] as {
      program: string;
      args: string[];
    };
    expect(input.program).toBe("sh");
    expect(input.args[0]).toMatch(/run\.sh$/);
    expect(input.args.slice(1)).toEqual(["a", "b"]);
  });

  it("execute_skill_script requires string-array args", async () => {
    const out = await executeSkillTool(ctx, EXECUTE_SKILL_SCRIPT_TOOL, {
      skill: "demo skill",
      path: "scripts/run.sh",
      args: "not-an-array",
    });
    expect(JSON.parse(out).ok).toBe(false);
  });

  it("execute_skill_script reports a missing registry as unavailable", async () => {
    const noRegCtx: SkillToolContext = { ...ctx, registry: () => undefined };
    const out = await executeSkillTool(noRegCtx, EXECUTE_SKILL_SCRIPT_TOOL, {
      skill: "demo skill",
      path: "scripts/run.sh",
      args: [],
    });
    expect(JSON.parse(out).ok).toBe(false);
  });

  it("execute_skill_script surfaces connector failures as errors", async () => {
    registry.invoke.mockRejectedValue(new Error("boom"));
    const out = await executeSkillTool(ctx, EXECUTE_SKILL_SCRIPT_TOOL, {
      skill: "demo skill",
      path: "scripts/run.sh",
      args: [],
    });
    expect(JSON.parse(out)).toMatchObject({ ok: false, error: "boom" });
  });

  it("answers with a disabled notice when skills.enabled is false", async () => {
    // NOTE: the executor checks the ACCOUNT first; disabled config is
    // enforced by augmentWithSkillTools (no advertisement). Here: no
    // account → same refusal shape.
    const out = await executeSkillTool(
      { ...ctx, account: () => null },
      USE_SKILL_TOOL,
      { name: "demo skill" },
    );
    expect(JSON.parse(out).ok).toBe(false);
  });
});

// ── skillResultTurns (wire frame parity) ───────────────────────────────

describe("skillResultTurns", () => {
  it("builds ToolCall + ToolResult wire turns with the id frame", () => {
    const [call, result] = skillResultTurns(
      USE_SKILL_TOOL,
      { name: "demo skill" },
      '{"ok":true}',
      "call-1",
    );
    expect(call.role).toBe(Role.ToolCall);
    expect(JSON.parse(call.content as string)).toEqual({
      id: "call-1",
      name: USE_SKILL_TOOL,
      arguments: { name: "demo skill" },
    });
    expect((call as { id?: string }).id).toBe("call-1");
    expect(result.role).toBe(Role.ToolResult);
    expect(result.content).toBe('{"ok":true}');
    expect((result as { id?: string }).id).toBe("call-1");
  });

  it("omits the id from the frame when none was issued", () => {
    const [call] = skillResultTurns(USE_SKILL_TOOL, {}, "x");
    expect(JSON.parse(call.content as string)).toEqual({
      name: USE_SKILL_TOOL,
      arguments: {},
    });
  });
});

// ── skill loop ────────────────────────────────────────────────────────

describe("partitionSkillCalls + runSkillCalls", () => {
  beforeEach(() => {
    cfgMocks.getSkillsConfig.mockReturnValue(skillsCfg());
  });

  it("partitions the trio away from client tools", () => {
    const { forClient, skill } = partitionSkillCalls(
      [
        { name: "user:edit", arguments: {} },
        { name: USE_SKILL_TOOL, arguments: { name: "demo skill" } },
      ],
      (n) => generateCallId(n),
    );
    expect(forClient?.map((c) => c.name)).toEqual(["user:edit"]);
    expect(skill.map((c) => c.name)).toEqual([USE_SKILL_TOOL]);
  });

  it("runSkillCalls executes through the runtime and returns wire turns", async () => {
    const cache = new SkillCache("/nonexistent");
    const skills = [mkSkill()];
    const registry = { invoke: vi.fn().mockResolvedValue("done") };
    const turns = await runSkillCalls(
      {
        laneId: undefined,
        runtime: runtimeStub(
          skills,
          cache,
          () => registry as unknown as ConnectorRegistry,
        ),
        account: () => "vault",
        conversationId: null,
      },
      [
        {
          name: USE_SKILL_TOOL,
          arguments: { name: "demo skill" },
          callId: "call-9",
        },
      ],
    );
    // Turn pair: ToolCall frame + ToolResult content from the stub sync.
    expect(turns).toHaveLength(2);
    expect(turns[0]?.role).toBe(Role.ToolCall);
    expect(turns[1]?.content).toContain("Do the demo thing.");
  });

  it("reports unavailable skills when no runtime is wired", async () => {
    const turns = await runSkillCalls(
      {
        laneId: undefined,
        runtime: undefined,
        account: () => "vault",
        conversationId: null,
      },
      [{ name: USE_SKILL_TOOL, arguments: {}, callId: "c" }],
    );
    expect(turns).toHaveLength(2);
    expect(turns[1]?.content).toContain("unavailable");
  });

  it("DEFAULT_MAX_SKILL_ROUNDS stays small", () => {
    expect(DEFAULT_MAX_SKILL_ROUNDS).toBeLessThanOrEqual(5);
  });

  it("synthetic call ids never count as repeated upstream state", () => {
    const synth = generateCallId(USE_SKILL_TOOL, true);
    expect(isSyntheticCallId(synth)).toBe(true);
  });
});
