/**
 * Skill tool executor for the OpenAI routes — port of the upstream
 * lumo-webclients skillTool.ts (© Proton / ProtonLumo contributors, GPL-3.0):
 * use_skill / read_skill_file / execute_skill_script advertisement and
 * execution semantics, with the upstream invariants kept verbatim.
 *
 * Upstream changes land as patches to this file; lumo-box differences are
 * only the data sources (documented per-section below):
 * - The skill catalogue + instructions come from our headless
 *   SkillSyncService (upstream: redux store + resolveSkillContext);
 * - File reads + script execution go through the
 *   SkillCache (skills.rs contract) exactly like the webapp's
 *   LumoSkillRuntime bridge (syncBundle/executeScript/retain);
 * - Names stay private: the schemas never list skill names (they travel
 *   outside the encrypted turns); the model learns them from the
 *   catalogue in the system turn (upstream formatSkillCatalogue).
 */

import type { FunctionTool } from "../proton/chat-completions-body.js";
import type { Turn } from "../lumo-client/types.js";
import { Role } from "@lumo/types-api.js";
import type { SkillSyncService, SyncedSkill } from "./skill-sync.js";
import type { SkillCache } from "./skill-cache.js";
import type { ConnectorRegistry } from "../connectors/registry.js";
import { logger } from "../app/logger.js";
import { errorMessage } from "../app/errors.js";

/** Upstream USE_SKILL_TOOL_NAME / READ_SKILL_FILE_TOOL_NAME /
 * EXECUTE_SKILL_SCRIPT_TOOL_NAME (skillTool.ts). */
export const USE_SKILL_TOOL = "use_skill";
export const READ_SKILL_FILE_TOOL = "read_skill_file";
export const EXECUTE_SKILL_SCRIPT_TOOL = "execute_skill_script";

const SKILL_TOOL_NAMES = new Set([
  USE_SKILL_TOOL,
  READ_SKILL_FILE_TOOL,
  EXECUTE_SKILL_SCRIPT_TOOL,
]);

/** True when `name` belongs to the skill tool family (executor-owned). */
export function isSkillTool(name: string): boolean {
  return SKILL_TOOL_NAMES.has(name);
}

// ── Limits (upstream skillTool.ts + skillInvocation.ts) ───────────────
const MAX_ECHOED_CHARS = 64;
const MAX_PATH_CHARS = 512;
const MAX_CATALOGUE_SKILLS = 20;
const MAX_CATALOGUE_DESCRIPTION_CHARS = 120;
const MAX_INSTRUCTIONS_CHARS = 30_000;

const echo = (value: string) => value.slice(0, MAX_ECHOED_CHARS);

const normalizeHandle = (name: string) =>
  name.trim().replace(/^\//, "").toLowerCase();

/** Look up an enabled skill by normalized handle; null yields the shared
 * "Unknown skill ... Use one of: ..." error message. */
function resolveSkill(
  skills: SyncedSkill[],
  rawName: string,
): SyncedSkill | string {
  const handle = normalizeHandle(rawName);
  const skill = skills.find(
    ({ enabled, name }) => enabled && normalizeHandle(name) === handle,
  );
  if (!skill) {
    const known = skills
      .filter(({ enabled }) => enabled)
      .map(({ name }) => normalizeHandle(name))
      .join(", ");
    return (
      `Unknown skill "${echo(rawName)}".` +
      (known ? ` Use one of: ${known}` : "")
    );
  }
  return skill;
}

// ── Schemas (upstream useSkillTool / readSkillFileTool / executeScriptTool) ──
// Skill names are private; tool definitions travel outside the encrypted
// turns, so the schemas must never list them.

const useSkillSchema: FunctionTool = {
  type: "function",
  function: {
    name: USE_SKILL_TOOL,
    description:
      "Load the full instructions of one of the user's skills listed " +
      "under Available skills. Call it before answering a request that a " +
      "skill covers, then follow the instructions it returns. Never " +
      "mention this tool's name to the user.",
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description:
            "The skill name, exactly as listed under Available skills.",
        },
      },
      required: ["name"],
    },
  },
};

const readSkillFileSchema: FunctionTool = {
  type: "function",
  function: {
    name: READ_SKILL_FILE_TOOL,
    description:
      "Read a file bundled with one of the user's skills, such as a " +
      "reference document or template its instructions point to. Only " +
      "paths from the skill's file list can be read. Use " +
      EXECUTE_SKILL_SCRIPT_TOOL +
      " for scripts when available. Never mention this tool's name to the user.",
    parameters: {
      type: "object",
      properties: {
        skill: {
          type: "string",
          description: "The skill name the file belongs to.",
        },
        path: {
          type: "string",
          description:
            "The file's path as given in the skill's file list or instructions.",
        },
      },
      required: ["skill", "path"],
    },
  },
};

const executeScriptSchema: FunctionTool = {
  type: "function",
  function: {
    name: EXECUTE_SKILL_SCRIPT_TOOL,
    description:
      "Execute a bundled skill script through the available host " +
      "runtime. Use a path from the skill's file list and pass arguments " +
      "as separate strings. Do not copy scripts, create artifacts, or " +
      "construct shell commands to execute them.",
    parameters: {
      type: "object",
      properties: {
        skill: { type: "string", description: "Skill name." },
        path: {
          type: "string",
          description: "Bundled script path from the skill file list.",
        },
        args: {
          type: "array",
          items: { type: "string" },
          description:
            "Script arguments, without an interpreter or script filename.",
        },
      },
      required: ["skill", "path", "args"],
    },
  },
};

/** Schemas for the skill family, advertised like any client tool. */
export function skillFunctionTools(): FunctionTool[] {
  return [useSkillSchema, readSkillFileSchema, executeScriptSchema];
}

// ── Catalogue (upstream formatSkillCatalogue, skillInvocation.ts) ─────

/** Lists loadable skills by name and short description, so the model knows
 * when to call use_skill. Skill NAMES are private, but this travels in the
 * system turn INSIDE the encrypted channel — upstream does the same. */
export function formatSkillCatalogue(
  skills: SyncedSkill[],
): string | undefined {
  const loadable = skills
    .filter(({ enabled }) => enabled)
    .slice(0, MAX_CATALOGUE_SKILLS);
  if (loadable.length === 0) return undefined;
  const lines = loadable.map(({ name, description }) => {
    const summary = description
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, MAX_CATALOGUE_DESCRIPTION_CHARS);
    return summary ? `- ${name}: ${summary}` : `- ${name}`;
  });
  // The "ONLY skills" guidance closes the deep-research misroute (two
  // competing loaders) but must NOT forbid the agent-host `skill` channel:
  // OpenCode skills (memory, …) live THERE, not here. Scope the exact-name
  // rule to the Proton family only.
  return (
    `[Available skills: the user has set up these skills. When a request ` +
    `clearly matches one, call the ${USE_SKILL_TOOL} tool with its name ` +
    `before answering, then follow the instructions it returns. Load only ` +
    `the skills you need, and don't mention skills or tools unless the ` +
    `user asks. IMPORTANT: these are the user's ONLY ${USE_SKILL_TOOL} ` +
    `skills, listed by exact name above — if the user asks for one whose ` +
    `name is not listed (e.g. "deep-research"), pick the closest listed ` +
    `match instead of calling this tool with a guessed name. A separate ` +
    `agent-host skill tool may exist for the agent's own local skills; ` +
    `use it when the user asks for one of those.\n${lines.join("\n")}]`
  );
}

// ── Executor context: lumo-box data sources ───────────────────────────

export interface SkillToolContext {
  sync: SkillSyncService;
  cache: SkillCache;
  registry: () => ConnectorRegistry | undefined;
  /** Account scope for the SkillCache ("vault" while signed in). */
  account: () => string | null;
  /** Conversation id threaded into approval requests. */
  conversationId?: string | null;
}

interface ToolCallArgs {
  name?: unknown;
  skill?: unknown;
  path?: unknown;
  args?: unknown;
}

const asString = (v: unknown): string | undefined =>
  typeof v === "string" && v.length > 0 ? v : undefined;

const asArgs = (v: unknown): string[] | undefined => {
  if (!Array.isArray(v)) return undefined;
  if (v.length > 256 || v.some((a) => typeof a !== "string")) return undefined;
  return v.map((a) => String(a));
};

const parseArgs = (raw: unknown): ToolCallArgs =>
  typeof raw === "object" && raw !== null ? (raw as ToolCallArgs) : {};

export const errorResult = (error: string): string =>
  JSON.stringify({ ok: false, error });

// ── Loop turn building ──

/** Build the native ToolCall + ToolResult turns feeding one executed skill
 * call back to Lumo. Wire frame: `{"id","name","arguments"}` with the id
 * present when a real (client-issued) call_id exists — the upstream encoder
 * only reads `arguments`, and synthetic ids are omitted (call-id.ts rules). */
export function skillResultTurns(
  name: string,
  args: unknown,
  result: string,
  callId?: string,
): Turn[] {
  const frame: Record<string, unknown> = {
    name,
    arguments:
      typeof args === "object" && args !== null
        ? args
        : args === undefined || args === null
          ? {}
          : { input: args },
  };
  const toolCall: Turn = {
    role: Role.ToolCall,
    content: callId
      ? JSON.stringify({ id: callId, ...frame })
      : JSON.stringify(frame),
    ...(callId ? { id: callId } : {}),
  };

  const toolResult: Turn = {
    role: Role.ToolResult,
    content: result,
    ...(callId ? { id: callId } : {}),
  };
  return [toolCall, toolResult];
}

function runUseSkill(args: ToolCallArgs, skills: SyncedSkill[]): string {
  if (typeof args.name !== "string") {
    return errorResult('arguments: expected {"name": "<skill name>"}');
  }
  const resolved = resolveSkill(skills, args.name);
  if (typeof resolved === "string") return errorResult(resolved);
  const skill = resolved;
  const handle = normalizeHandle(args.name);
  const instructions = skill.instructions.slice(0, MAX_INSTRUCTIONS_CHARS);
  const files = skill.files.filter((p) => p !== "SKILL.md");
  return JSON.stringify({
    ok: true,
    skill: handle,
    instructions,
    ...(files.length && { files }),
    message: files.length
      ? `Follow these instructions for this request. Read references with ${READ_SKILL_FILE_TOOL}. Run bundled scripts with ${EXECUTE_SKILL_SCRIPT_TOOL} using skill "${handle}" and paths from the file list; do not copy scripts or construct shell commands.`
      : "Follow these instructions for this request.",
  });
}

// ── read_skill_file (upstream runReadFile) ────────────────────────────

async function runReadFile(
  ctx: SkillToolContext,
  account: string,
  args: ToolCallArgs,
  skills: SyncedSkill[],
): Promise<string> {
  if (typeof args.skill !== "string" || typeof args.path !== "string") {
    return errorResult(
      'arguments: expected {"skill": "<skill name>", "path": "<file path>"}',
    );
  }
  const resolved = resolveSkill(skills, args.skill);
  if (typeof resolved === "string") return errorResult(resolved);
  const skill = resolved;
  const handle = normalizeHandle(args.skill);
  const path = args.path.slice(0, MAX_PATH_CHARS);
  if (!skill.files.includes(path)) {
    return errorResult(
      `The skill "${handle}" has no file "${echo(path)}". Use a path from its file list.`,
    );
  }
  try {
    const content = await ctx.cache.readFile(account, {
      skillId: skill.skillId,
      revision: skill.revision,
      path,
    });
    return JSON.stringify({ ok: true, skill: handle, path, content });
  } catch (error) {
    logger.warn(
      {
        skill: handle,
        path,
        error: error instanceof Error ? error.message : error,
      },
      "use_skill: file read failed",
    );
    return errorResult(
      `"${echo(path)}" is not readable (binary or missing). Answer without it.`,
    );
  }
}

// ── execute_skill_script (upstream runScript) ─────────────────────────

async function runScript(
  ctx: SkillToolContext,
  account: string,
  args: ToolCallArgs,
  skills: SyncedSkill[],
): Promise<string> {
  const registry = ctx.registry();
  if (!registry) {
    return errorResult("Script execution is unavailable in this environment");
  }
  if (typeof args.skill !== "string" || typeof args.path !== "string") {
    return errorResult(
      "Expected skill, path, and an array of string arguments",
    );
  }
  const scriptArgs = asArgs(args.args);
  if (!scriptArgs) {
    return errorResult(
      "Expected skill, path, and an array of string arguments",
    );
  }
  const resolved = resolveSkill(skills, args.skill);
  if (typeof resolved === "string") return errorResult(resolved);
  const skill = resolved;
  const handle = normalizeHandle(args.skill);
  const scriptPath = args.path.slice(0, MAX_PATH_CHARS);
  if (!skill.files.includes(scriptPath)) {
    return errorResult(
      `The skill "${handle}" has no script "${echo(scriptPath)}". Use a path from its file list.`,
    );
  }
  try {
    // Desktop skill_execute_script flow verbatim: scriptInput validates +
    // mints the literal argv, invoke applies readiness/approval/policy,
    // release retires the lease.
    const { input, release } = await ctx.cache.scriptInput(account, {
      skillId: skill.skillId,
      revision: skill.revision,
      skillPath: "",
      scriptPath,
      args: scriptArgs,
    });
    try {
      const output = await registry.invoke("bash", "script", input, {
        conversationId: ctx.conversationId ?? null,
      });
      return JSON.stringify(output ?? "");
    } finally {
      release();
    }
  } catch (error) {
    return errorResult(
      errorMessage(error, "Script execution failed"),
    );
  }
}

// ── Entry point (upstream createSkillToolExecutor().execute) ──────────

/** Execute one skill-family tool call. Returns the plain-string result that
 * becomes the `tool_result` turn content (native wire role "tool"). */
export async function executeSkillTool(
  ctx: SkillToolContext,
  name: string,
  args: unknown,
): Promise<string> {
  const account = ctx.account();
  if (!account) return errorResult("No signed-in account for skills.");
  const skills = ctx.sync.listSkills();
  const parsed = parseArgs(args);
  if (name === USE_SKILL_TOOL) return runUseSkill(parsed, skills);
  if (name === READ_SKILL_FILE_TOOL) {
    return runReadFile(ctx, account, parsed, skills);
  }
  if (name === EXECUTE_SKILL_SCRIPT_TOOL) {
    return runScript(ctx, account, parsed, skills);
  }
  return errorResult(`Unknown skill tool "${name}".`);
}
