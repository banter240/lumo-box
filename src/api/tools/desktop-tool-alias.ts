/**
 * Desktop connector tool translation (native mode only).
 *
 * The Lumo Desktop advertises its connector tools namespaced as
 * `<connector-id>__<toolname>` with the connector's own JSON schemas:
 * `bash__run`, `filesystem__fs_read`, `filesystem__fs_write`,
 * `filesystem__fs_edit`, `filesystem__fs_search`. Source of truth: the desktop
 * app (webview/bridges/connectors.ts `namespaceTools` and the Rust connector
 * descriptors src-tauri/src/tools/connectors/{bash,filesystem}.rs, mirrored in
 * crates/lumo-tools-core). Models trained on that surface know those names
 * and parameter shapes; OpenAI API clients (OpenCode, Home Assistant, …) bring
 * their own tool names and their own JSON schemas.
 *
 * This module is the translation layer between the two, in both directions:
 *
 * - Outbound advertisement: a client tool that semantically is a desktop
 *   connector tool is advertised under the desktop name, description and
 *   parameter names (`path`, `old_string`, …) — the surface the model was
 *   trained on. `filesystem__fs_search` (the desktop's unified search) is
 *   synthesized when both client targets (`glob` and `grep`) are present.
 * - Inbound calls: desktop wire names — plus the desktop webclient's
 *   single-underscore reflex names (`filesystem_fs_read`, `bash_run`) —
 *   resolve back to the client tool name, and desktop argument keys map onto
 *   the client tool's own property names, detected from its schema.
 * - Outbound history: replayed `tool_call` frames are rewritten the same way
 *   (name and arguments) so the history agrees with the advertised schemas.
 *
 * fs_read ranges: the desktop reads BYTE ranges (`start`/`end`), OpenAI file
 * readers page by LINES (`offset`/`limit`). The proxy cannot read the client's
 * files, so a byte range cannot be converted; advertising byte offsets while
 * the client counts lines would silently read the wrong lines. The wire schema
 * therefore uses the line-based `offset`/`limit` vocabulary and its
 * description says so — desktop tool identity, client-compatible semantics.
 *
 * Deliberately NOT mapped:
 * - Tools behind an OpenCode prefix (e.g. `user:shell`): only the exact
 *   unprefixed name matches.
 * - Anything in legacy (JSON-in-text) mode: that protocol is pinned
 *   bit-identically; the mapping applies ONLY in native tool mode
 *   (generation-aware split, see isNativeToolMode).
 *
 * Translation lives HERE and nowhere else (SSOT), alongside — and orthogonal
 * to — the agent-skill alias (agent-skill-alias.ts), whose contract is
 * untouched: `skill`→`agent_skill` still applies first outbound, and the
 * desktop alias layers on top of its output.
 */

import { isNativeToolMode } from "./call-id.js";
import { getCustomToolsConfig } from "../../app/config.js";
import type { OpenAITool } from "../types.js";

/** Desktop connector tool names. */
export const DESKTOP_BASH_RUN = "bash__run";
export const DESKTOP_FS_READ = "filesystem__fs_read";
export const DESKTOP_FS_WRITE = "filesystem__fs_write";
export const DESKTOP_FS_EDIT = "filesystem__fs_edit";
/** Desktop's unified search tool (filesystem.rs: query/root/mode/max_results).
 * Not a rename: one desktop tool covering TWO client tools — routed by
 * `mode` on the way in, synthesized on the wire when both targets are
 * advertised. */
export const DESKTOP_FS_SEARCH = "filesystem__fs_search";

interface WireField {
  /** Desktop property name on the wire. */
  wire: string;
  /** Client parameter names standing for this field, first = fallback when
   * the client tool's schema is silent or carries none of them. */
  clientCandidates: readonly string[];
  /** Schema-less repair target (desktop reflex call without an advertised
   * client schema): the historical camelCase repair. Fields whose wire name
   * is ambiguous (`path` — valid in both vocabularies) carry none. */
  legacyRepair?: string;
  type: "string" | "integer" | "boolean";
  description: string;
  required?: boolean;
}

interface DesktopToolSpec {
  wireName: string;
  /** The client tool name this desktop tool is advertised for. */
  clientName: string;
  /** Single-underscore reflex names the desktop webclient normalizes
   * (packages/lumo-api-client/core/desktop-tools.ts). */
  reflexNames: readonly string[];
  description: string;
  fields: readonly WireField[];
}

const DESKTOP_TOOL_SPECS: readonly DesktopToolSpec[] = [
  {
    wireName: DESKTOP_BASH_RUN,
    clientName: "shell",
    reflexNames: ["bash_run"],
    description:
      "Run a shell command on this device. Use `workdir` to choose the starting directory. Returns exit code, stdout, and stderr.",
    fields: [
      {
        wire: "command",
        clientCandidates: ["command"],
        type: "string",
        description: "The shell command to execute",
        required: true,
      },
      {
        wire: "timeout",
        clientCandidates: ["timeout"],
        type: "integer",
        description: "Optional timeout in milliseconds",
      },
      {
        wire: "workdir",
        clientCandidates: [
          "workdir",
          "cwd",
          "working_directory",
          "workingDirectory",
        ],
        type: "string",
        description:
          "Working directory for the command. Defaults to the current working directory.",
      },
    ],
  },
  {
    wireName: DESKTOP_FS_READ,
    clientName: "read",
    reflexNames: ["filesystem_fs_read"],
    description:
      "Open and read a local file on the user's computer, including files found by fs_search. Use this tool for local files, rather than knowledge-base lookup or analysis tools, which cannot open local filesystem paths. Use `offset` and `limit` to read a file in sections (1-based line numbers).",
    fields: [
      {
        wire: "path",
        clientCandidates: ["filePath", "path", "file_path", "filepath"],
        type: "string",
        description: "File path to read",
        required: true,
      },
      {
        wire: "offset",
        clientCandidates: ["offset"],
        type: "integer",
        description: "The line number to start reading from (1-based)",
      },
      {
        wire: "limit",
        clientCandidates: ["limit"],
        type: "integer",
        description: "The maximum number of lines to read",
      },
    ],
  },
  {
    wireName: DESKTOP_FS_WRITE,
    clientName: "write",
    reflexNames: ["filesystem_fs_write"],
    description:
      "Create or overwrite a text file. Existing files are replaced entirely. Parent directories must already exist.",
    fields: [
      {
        wire: "path",
        clientCandidates: ["filePath", "path", "file_path", "filepath"],
        type: "string",
        description: "Path to the file to write to",
        required: true,
      },
      {
        wire: "content",
        clientCandidates: ["content"],
        type: "string",
        description: "Full file contents to write",
        required: true,
      },
    ],
  },
  {
    wireName: DESKTOP_FS_EDIT,
    clientName: "edit",
    reflexNames: ["filesystem_fs_edit"],
    description:
      "Edit a text file by replacing strings. Fails if `old_string` is not found unless `replace_all` is true and every occurrence is replaced.",
    fields: [
      {
        wire: "path",
        clientCandidates: ["filePath", "path", "file_path", "filepath"],
        type: "string",
        description: "File to edit",
        required: true,
      },
      {
        wire: "old_string",
        clientCandidates: ["oldString", "old_string"],
        legacyRepair: "oldString",
        type: "string",
        description: "Text to find in the file",
        required: true,
      },
      {
        wire: "new_string",
        clientCandidates: ["newString", "new_string"],
        legacyRepair: "newString",
        type: "string",
        description: "Replacement text",
        required: true,
      },
      {
        wire: "replace_all",
        clientCandidates: ["replaceAll", "replace_all"],
        legacyRepair: "replaceAll",
        type: "boolean",
        description: "Replace every occurrence instead of just the first",
      },
    ],
  },
];

/** One wire argument name → client property name mapping. */
export type ArgPair = readonly [wire: string, client: string];

const SPEC_BY_WIRE = new Map<string, DesktopToolSpec>();
const SPEC_BY_REFLEX = new Map<string, DesktopToolSpec>();
const SPEC_BY_CLIENT = new Map<string, DesktopToolSpec>();
for (const spec of DESKTOP_TOOL_SPECS) {
  SPEC_BY_WIRE.set(spec.wireName, spec);
  SPEC_BY_CLIENT.set(spec.clientName, spec);
  for (const reflex of spec.reflexNames) SPEC_BY_REFLEX.set(reflex, spec);
}

/** Internal (client) tool name → desktop wire name. */
export const DESKTOP_TOOL_ALIASES: ReadonlyMap<string, string> = new Map(
  DESKTOP_TOOL_SPECS.map((spec) => [spec.clientName, spec.wireName]),
);

/** Schema-aware pairs: the client tool's own property names when its schema
 * names any candidate, else the preferred candidate. */
function resolveArgPairs(
  spec: DesktopToolSpec,
  parameters?: unknown,
): ArgPair[] {
  const props = new Set(
    Object.keys(
      (parameters as { properties?: Record<string, unknown> } | undefined)
        ?.properties ?? {},
    ),
  );
  return spec.fields.map((field) => [
    field.wire,
    field.clientCandidates.find((candidate) => props.has(candidate)) ??
      field.clientCandidates[0],
  ]);
}

/** Schema-less pairs: only the historical camelCase repairs (ambiguous keys
 * like `path` stay untouched when no client schema is known). */
function legacyArgPairs(spec: DesktopToolSpec): ArgPair[] {
  return spec.fields
    .filter((field) => field.legacyRepair !== undefined)
    .map((field) => [field.wire, field.legacyRepair!] as const);
}

/** Desktop wire schema for one tool (OpenAI function parameters shape). */
function wireParameters(spec: DesktopToolSpec): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const field of spec.fields) {
    properties[field.wire] = {
      type: field.type,
      description: field.description,
    };
    if (field.required) required.push(field.wire);
  }
  return { type: "object", properties, required };
}

/** Outbound: desktop wire name for an internal tool name (post agent-skill
 * alias), or undefined when the name is not mapped. */
export function toDesktopWireName(name: string): string | undefined {
  return SPEC_BY_CLIENT.get(name)?.wireName;
}

/** Static desktop wire/reflex name → internal name (undefined for non-alias
 * names). */
export function staticDesktopAliasTarget(
  wireName: string,
): string | undefined {
  return (
    SPEC_BY_WIRE.get(wireName)?.clientName ??
    SPEC_BY_REFLEX.get(wireName)?.clientName
  );
}

/** The static desktop wire names (incl. reflex names), i.e. every name the
 * fromDesktopWireName fallback understands. */
export function staticDesktopWireNames(): string[] {
  return DESKTOP_TOOL_SPECS.flatMap((spec) => [
    spec.wireName,
    ...spec.reflexNames,
  ]);
}

/** Fallback argument pairs for a desktop name when the client tool's schema
 * is not known (schema-less reflex calls): the historical camelCase repairs. */
export function staticDesktopArgPairs(wireName: string): readonly ArgPair[] {
  const spec = SPEC_BY_WIRE.get(wireName) ?? SPEC_BY_REFLEX.get(wireName);
  return spec ? legacyArgPairs(spec) : [];
}

/** Per-request reverse entry: the client-space name a wire tool resolves to
 * plus the argument mapping of THAT client tool. */
export interface DesktopAliasEntry {
  internalName: string;
  argPairs: readonly ArgPair[];
}

export type DesktopAliasReverseMap = ReadonlyMap<string, DesktopAliasEntry>;

/**
 * Inbound: internal name for a desktop wire name, resolved against the
 * reverse map of the tools ACTUALLY advertised on this request
 * (buildDesktopAliasReverseMap). When the per-request map has no entry, fall
 * back to the static table: desktop-trained models emit these names as a
 * first reflex even when this particular request did not advertise them
 * (fresh session, tool list changed), and a pass-through would be a
 * guaranteed dead call ("No tool named … available"). `allowedInternal` (the
 * client-space names offered in THIS request) gates the fallback so a client
 * tool that legitimately bears a desktop wire name is never hijacked.
 * Unknown names still pass through untouched.
 */
export function fromDesktopWireName(
  wireName: string,
  reverseMap: DesktopAliasReverseMap,
  allowedInternal?: ReadonlySet<string>,
): string {
  const mapped = reverseMap.get(wireName);
  if (mapped !== undefined) return mapped.internalName;
  const fallback = staticDesktopAliasTarget(wireName);
  if (fallback === undefined) return wireName;
  if (allowedInternal && !allowedInternal.has(fallback)) return wireName;
  return fallback;
}

/** Route a desktop fs_search frame to (target tool, translated args).
 * Called by the processor when the wire name is filesystem__fs_search and
 * the fs_search reverse entry was advertised. Mirrors the OUTBOUND synthesis
 * decision (fsSearchEnabled) — only requests that advertised fs_search
 * route it. */
export function resolveFsSearchCall(
  wireName: string,
  args: unknown,
  fsSearchAdvertised: boolean,
): { name: string; arguments: Record<string, unknown> } | undefined {
  if (wireName !== DESKTOP_FS_SEARCH || !fsSearchAdvertised) return undefined;
  return routeFsSearch(wireName, args);
}

interface ClientToolLike {
  function?: { name?: string; parameters?: unknown };
  name?: string;
}

/** Desktop fs_search schema (filesystem.rs fs_search ToolDefinition):
 * kept inline so the synthesized advertisement matches the real tool
 * bit-for-bit in the eyes of a model trained on the desktop surface. */
const FS_SEARCH_SCHEMA = {
  type: "object",
  properties: {
    query: { type: "string" },
    root: {
      type: "string",
      description:
        "Subdirectory of an allowed root to search under; omit for all roots.",
    },
    mode: {
      type: "string",
      enum: ["name", "content"],
      default: "name",
      description: "name matches filenames, content matches file contents.",
    },
    max_results: { type: "integer", default: 20 },
  },
  required: ["query"],
} as const;

/** Whether fs_search synthesis is on for this request: native mode AND both
 * OpenCode targets (glob+grep) actually advertised — a promise of
 * `mode:"content"` routing needs grep to be there. Part of the same desktop
 * wire translation as the four mapped tools: offered exactly when its targets
 * are present and `desktop.aliases` is on. A client that already advertises
 * a tool with that name keeps it — no duplicate is synthesized. */
export function fsSearchEnabled(
  tools: readonly ClientToolLike[] | undefined,
): boolean {
  if (!isNativeToolMode() || !desktopAliasesEnabled()) return false;
  const names = new Set((tools ?? []).map((t) => t?.function?.name ?? t?.name));
  if (names.has(DESKTOP_FS_SEARCH)) return false;
  return names.has("glob") && names.has("grep");
}

/** Route a desktop fs_search call to its OpenCode target + translate args.
 * mode:"name" (default) → glob (desktop matches basenames with `*q*` glob
 * semantics; OpenCode glob patterns are richer — the query passes through
 * as pattern), mode:"content" → grep (desktop is case-insensitive substring;
 * OpenCode grep takes regex — pass through and let grep decide). `root`
 * → `path`, `max_results` → `limit` (both targets accept it). */
export function routeFsSearch(
  wireName: string,
  args: unknown,
): { name: string; arguments: Record<string, unknown> } {
  const record =
    args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  const out: Record<string, unknown> = {};
  const mode = typeof record.mode === "string" ? record.mode : "name";
  if (typeof record.query === "string") out.pattern = record.query;
  if (typeof record.root === "string") out.path = record.root;
  if (typeof record.max_results === "number") out.limit = record.max_results;
  return { name: mode === "content" ? "grep" : "glob", arguments: out };
}

/**
 * Build the per-request reverse map wire-name → entry from the merged client
 * tools (nested OpenAI shape, as they ride the request AFTER
 * normalizeClientTools applied the agent-skill alias and the desktop alias).
 * Values carry the PRE-desktop-alias internal name plus the argument mapping
 * of the original client tool. The four exact renames only enter the map
 * when `customTools.desktop.aliases` is on; filesystem__fs_search maps to
 * itself only when it is routable (glob and grep are both part of the
 * request) — a client-owned tool of that name stays untouched otherwise.
 */
export function buildDesktopAliasReverseMap(
  tools: readonly ClientToolLike[] | undefined,
): Map<string, DesktopAliasEntry> {
  const map = new Map<string, DesktopAliasEntry>();
  if (!tools?.length) return map;
  const aliasesOn = desktopAliasesEnabled();
  const names = new Set(
    tools.map((t) => t?.function?.name ?? t?.name).filter(Boolean),
  );
  const fsSearchRoutable =
    aliasesOn &&
    names.has(DESKTOP_FS_SEARCH) &&
    names.has("glob") &&
    names.has("grep");
  for (const tool of tools) {
    const wireName = tool?.function?.name;
    if (!wireName) continue;
    if (aliasesOn) {
      // Only tools the alias actually renamed map back: a client tool that
      // genuinely bears a desktop wire name (Lumo Code host sends
      // filesystem__fs_read/bash__run itself) is client vocabulary and must
      // never be rewritten to read/shell.
      const origin = desktopAliasedFrom(tool);
      const spec = SPEC_BY_WIRE.get(wireName);
      if (origin && spec && origin === spec.clientName)
        map.set(wireName, {
          internalName: origin,
          argPairs:
            desktopAliasPairs(tool) ??
            (tool.function?.parameters
              ? resolveArgPairs(spec, tool.function.parameters)
              : legacyArgPairs(spec)),
        });
    }
    // fs_search is routable to glob/grep only when both targets are part of
    // the request; a client-owned tool of that name without the targets
    // passes through untouched.
    if (wireName === DESKTOP_FS_SEARCH && fsSearchRoutable)
      map.set(wireName, { internalName: wireName, argPairs: [] });
  }
  return map;
}

/**
 * Inbound argument translation: desktop wire keys → the client tool's own
 * property names. A client key already present wins (a model imitating the
 * client's schema); the wire duplicate is dropped. Unknown tools pass through
 * untouched.
 */
export function translateDesktopArgs(
  wireName: string,
  args: unknown,
  pairs: readonly ArgPair[] = staticDesktopArgPairs(wireName),
): unknown {
  if (!pairs.length || !args || typeof args !== "object" || Array.isArray(args))
    return args;
  const out: Record<string, unknown> = {
    ...(args as Record<string, unknown>),
  };
  let changedAny = false;
  for (const [wireKey, clientKey] of pairs) {
    if (wireKey === clientKey || !(wireKey in out)) continue;
    if (!(clientKey in out)) out[clientKey] = out[wireKey];
    delete out[wireKey];
    changedAny = true;
  }
  return changedAny ? out : args;
}

/** Outbound history translation: client property names → desktop wire keys. */
export function translateClientArgsToWire(
  args: Record<string, unknown>,
  pairs: readonly ArgPair[],
): Record<string, unknown> {
  let out: Record<string, unknown> | undefined;
  for (const [wireKey, clientKey] of pairs) {
    if (wireKey === clientKey || !(clientKey in args)) continue;
    if (!out) out = { ...args };
    if (!(wireKey in out)) out[wireKey] = out[clientKey];
    delete out[clientKey];
  }
  return out ?? args;
}

/** Provenance marker attached to tools whose wire name/schema was produced by
 * the desktop alias (a symbol so it never leaks into JSON / the wire body and
 * survives object spreads). Value: the pre-alias internal name. Without it
 * a client tool that genuinely bears a desktop wire name (Lumo Code's own
 * `filesystem__fs_read`, `bash__run`) is indistinguishable from a renamed
 * one and would be wrongly mapped back. */
export const DESKTOP_ALIASED_FROM: unique symbol = Symbol("desktopAliasedFrom");

/** Argument mapping the alias resolved for this wire tool (wire key ↔ client
 * key). Carried next to the provenance marker so reverse-map building and
 * history rewriting use the client tool's actual property names. */
export const DESKTOP_ALIAS_PAIRS: unique symbol = Symbol("desktopAliasPairs");

/** Internal name a tool was desktop-renamed FROM, or undefined when the tool
 * arrived with its wire name already (not produced by the alias). */
export function desktopAliasedFrom(tool: unknown): string | undefined {
  const fn = (tool as { function?: Record<PropertyKey, unknown> })?.function;
  const origin = fn?.[DESKTOP_ALIASED_FROM];
  return typeof origin === "string" ? origin : undefined;
}

/** Argument pairs attached by the alias, or undefined (not renamed). */
export function desktopAliasPairs(
  tool: unknown,
): readonly ArgPair[] | undefined {
  const fn = (tool as { function?: Record<PropertyKey, unknown> })?.function;
  const pairs = fn?.[DESKTOP_ALIAS_PAIRS];
  return Array.isArray(pairs) ? (pairs as ArgPair[]) : undefined;
}

/** Config gate for the desktop translation: `customTools.desktop.aliases`
 * (`off` default, `on` enables). Read defensively because tests may call
 * this without server config initialized. */
export function desktopAliasesEnabled(): boolean {
  try {
    const setting = getCustomToolsConfig().desktop?.aliases;
    return setting === "on";
  } catch {
    return false;
  }
}

/**
 * Legacy pin: the desktop alias applies ONLY in native tool mode. Returns
 * the input unchanged in legacy mode so the pinned JSON-in-text protocol
 * never advertises desktop names.
 */
export function maybeApplyDesktopAlias(
  tools: OpenAITool[] | undefined,
): OpenAITool[] | undefined {
  if (!tools?.length || !isNativeToolMode()) return tools;
  let changed = false;
  const aliasesOn = desktopAliasesEnabled();
  // A desktop wire name the client itself already advertises is genuine
  // client vocabulary (Lumo Code host): never rename the internal counterpart
  // onto it — duplicate schema names on the wire.
  const existingNames = new Set(
    tools.map((t) => t?.function?.name).filter((n): n is string => !!n),
  );
  const out = tools.map((tool) => {
    const wireName = tool?.function?.name;
    if (!wireName) return tool;
    const spec = aliasesOn ? SPEC_BY_CLIENT.get(wireName) : undefined;
    if (!spec || existingNames.has(spec.wireName)) return tool;
    changed = true;
    return {
      ...tool,
      function: {
        ...tool.function,
        name: spec.wireName,
        description: spec.description,
        parameters: wireParameters(spec),
        [DESKTOP_ALIASED_FROM]: wireName,
        [DESKTOP_ALIAS_PAIRS]: tool.function.parameters
          ? resolveArgPairs(spec, tool.function.parameters)
          : legacyArgPairs(spec),
      },
    };
  });
  // Synthesize the desktop's unified search tool when its two OpenCode
  // targets are advertised and the config gate is open — the model trained
  // on the desktop surface recognizes filesystem__fs_search (see module
  // doc); grep/glob stay advertised alongside so history replays keep working.
  if (fsSearchEnabled(tools)) {
    changed = true;
    out.push({
      type: "function",
      function: {
        name: DESKTOP_FS_SEARCH,
        description:
          "Search files by name pattern or content. mode 'name' matches file names, 'content' matches file contents (case-insensitive substring).",
        parameters: FS_SEARCH_SCHEMA,
      },
    });
  }
  return changed ? out : tools;
}
