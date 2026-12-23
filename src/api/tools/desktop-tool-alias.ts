/**
 * Desktop connector tool-name aliases (native mode only).
 *
 * The Lumo desktop app advertises its connector tools namespaced as
 * `<connector-id>__<toolname>`: `bash__run`, `filesystem__fs_read`,
 * `filesystem__fs_write`, `filesystem__fs_edit` (and `filesystem__fs_search`).
 * Source of truth: the desktop app itself — webview/bridges/connectors.ts
 * `namespaceTools` (`${c.id}__${t.name}`) and the Rust connector descriptors
 * (src-tauri/src/tools/connectors/{bash,filesystem}.rs: connector ids
 * `bash`/`filesystem`, tool names `run`/`fs_read`/`fs_write`/`fs_edit`).
 * Models trained on the desktop surface recognize those names; the box
 * speaks OpenCode names (`shell`, `read`, `write`, `edit`), so the
 * advertisement was a recognition mismatch.
 *
 * This alias bridges the gap WITHOUT changing OpenCode semantics:
 *
 * - Outbound (advertisement only): the four exactly-matching OpenCode tool
 *   names are renamed on the wire. The parameter schemas stay OpenCode —
 *   history replays carry OpenCode arguments and dominate model behavior, so
 *   the wire must not contradict the history; only the NAME signal changes.
 * - Inbound: native tool_calls arriving under a desktop wire name are mapped
 *   back to the internal name (via the per-request reverse map built from
 *   what was actually advertised), and desktop snake_case argument keys are
 *   translated back to their OpenCode counterparts. OpenCode keys always win:
 *   translation only fills keys the caller didn't already provide.
 *
 * Deliberately NOT mapped:
 * - `grep`/`glob`: the desktop has a single `filesystem__fs_search` with
 *   different semantics (2-onto-1), which a rename cannot express.
 * - Tools behind an OpenCode prefix (e.g. `user:shell`): only the exact
 *   unprefixed name matches; a prefixed advertisement is left alone.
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

/** Desktop connector tool names for the four exactly-matching OpenCode tools. */
export const DESKTOP_BASH_RUN = "bash__run";
export const DESKTOP_FS_READ = "filesystem__fs_read";
export const DESKTOP_FS_WRITE = "filesystem__fs_write";
export const DESKTOP_FS_EDIT = "filesystem__fs_edit";
/** Desktop's unified search tool (filesystem.rs: query/root/mode/max_results).
 * Not a rename: one desktop tool covering TWO OpenCode tools — routed by
 * `mode` on the way in, synthesized on the wire when both targets are
 * advertised. */
export const DESKTOP_FS_SEARCH = "filesystem__fs_search";

/**
 * Internal (OpenCode) tool name → desktop wire name.
 * Only exact, unprefixed names map; grep/glob and prefixed variants
 * deliberately do not (see module doc).
 */
export const DESKTOP_TOOL_ALIASES: ReadonlyMap<string, string> = new Map([
  ["shell", DESKTOP_BASH_RUN],
  ["read", DESKTOP_FS_READ],
  ["write", DESKTOP_FS_WRITE],
  ["edit", DESKTOP_FS_EDIT],
]);

/**
 * Desktop→OpenCode argument-key repairs, per mapped tool. The model trained
 * on desktop schemas emits snake_case keys (`old_string`, …); the box's
 * tools speak OpenCode camelCase. Applied inbound, only when the
 * OpenCode key is not already present (caller wins over the repair).
 * `bash__run` needs no repair: OpenCode `shell` shares `command`/`timeout`,
 * and `workdir` is not an OpenCode shell parameter but passes through
 * harmlessly as an extra key (schemas tolerate additional properties).
 *
 * `filesystem__fs_read` deliberately has NO translation: desktop `start`/
 * `end` are BYTE offsets into the file (filesystem.rs `File::read at
 * start..end`), OpenCode `offset`/`limit` are LINE numbers. Mapping the
 * former onto the latter makes the model read the WRONG lines while the
 * call looks perfectly healthy. Instead the keys pass through as ignored
 * extras and the read starts from the top of the file — a superset, never
 * corrupted data.
 */
const DESKTOP_ARG_TRANSLATIONS: ReadonlyMap<
  string,
  ReadonlyArray<readonly [string, string]>
> = new Map([
  [
    DESKTOP_FS_EDIT,
    [
      ["old_string", "oldString"],
      ["new_string", "newString"],
      ["replace_all", "replaceAll"],
    ],
  ],
]);

/**
 * Outbound: desktop wire name for an already-alias-resolved internal tool
 * name (post agent-skill alias), or undefined when the name must not be
 * renamed. Prefixed names (customTools.prefix, e.g. `user:shell`) never
 * map: the wire name must be exactly `bash__run`, so a prefixed tool is
 * left under its prefixed name.
 */
export function toDesktopWireName(name: string): string | undefined {
  return DESKTOP_TOOL_ALIASES.get(name);
}

/**
 * Inbound: internal name for a desktop wire name, resolved against the
 * reverse map of the tools ACTUALLY advertised on this request
 * (buildDesktopAliasReverseMap). When the per-request map has no entry,
 * fall back to the static inverse of DESKTOP_TOOL_ALIASES: desktop-trained
 * models emit these names as a first reflex even when this particular
 * request did not advertise them (fresh session, tool list changed), and a
 * pass-through would be a guaranteed dead call ("No tool named … available").
 * The fallback is a fixed four-entry table (no side effects) and does NOT
 * change outbound advertisement or the legacy pin. `allowedInternal` (the
 * client-space names offered in THIS request) gates it: the static fallback
 * only fires when the internal counterpart is actually offered, so a client
 * tool that legitimately bears a desktop wire name is never hijacked.
 * Unknown names still pass through untouched.
 */
export function fromDesktopWireName(
  wireName: string,
  reverseMap: ReadonlyMap<string, string>,
  allowedInternal?: ReadonlySet<string>,
): string {
  const mapped = reverseMap.get(wireName);
  if (mapped !== undefined) return mapped;
  const fallback = DESKTOP_TOOL_ALIASES_ENTRY_BY_WIRE.get(wireName);
  if (fallback === undefined) return wireName;
  // Static fallback only when the internal counterpart is actually part of
  // this request's client tools — otherwise a client tool that legitimately
  // bears a desktop wire name would be hijacked (aliases off / generic client).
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
  function?: { name?: string };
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
 * wire translation as the four renames: offered exactly when its targets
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
 * Build the per-request reverse map wire-name → internal-name from the
 * merged client tools (nested OpenAI shape, as they ride the request AFTER
 * normalizeClientTools applied the agent-skill alias and the desktop alias).
 * Values are the PRE-desktop-alias internal names — exactly what
 * normalizeClientTools saw and what the loop/routes/persistence speak.
 * The four exact renames only enter the map when `customTools.desktop.aliases`
 * is on; filesystem__fs_search maps to itself only when it is routable
 * (glob and grep are both part of the request) — a client-owned tool of that
 * name stays untouched otherwise.
 */
export function buildDesktopAliasReverseMap(
  tools: readonly ClientToolLike[] | undefined,
): Map<string, string> {
  const map = new Map<string, string>();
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
      const internal = DESKTOP_TOOL_ALIASES_ENTRY_BY_WIRE.get(wireName);
      if (origin && internal && origin === internal)
        map.set(wireName, internal);
    }
    // fs_search is routable to glob/grep only when both targets are part of
    // the request; a client-owned tool of that name without the targets
    // passes through untouched.
    if (wireName === DESKTOP_FS_SEARCH && fsSearchRoutable)
      map.set(wireName, wireName);
  }
  return map;
}

/** Index: desktop wire name → internal name (inverse of DESKTOP_TOOL_ALIASES). */
const DESKTOP_TOOL_ALIASES_ENTRY_BY_WIRE: ReadonlyMap<string, string> = new Map(
  [...DESKTOP_TOOL_ALIASES].map(([internal, wire]) => [wire, internal]),
);

/** The static desktop wire names (inverse table keys), i.e. every name the
 * fallback in fromDesktopWireName understands. */
export function staticDesktopWireNames(): string[] {
  return [...DESKTOP_TOOL_ALIASES_ENTRY_BY_WIRE.keys()];
}

/** Static desktop wire name → internal name, undefined for non-alias names
 * (the table behind the fromDesktopWireName fallback). Callers that must
 * stay generic gate this on the internal tool actually being requested. */
export function staticDesktopAliasTarget(wireName: string): string | undefined {
  return DESKTOP_TOOL_ALIASES_ENTRY_BY_WIRE.get(wireName);
}

/**
 * Inbound argument repair: translate desktop snake_case keys to their
 * OpenCode counterparts for a mapped tool. Only keys absent from the
 * caller's arguments are filled (caller wins); everything else passes
 * through untouched, unknown tools included.
 */
export function translateDesktopArgs(wireName: string, args: unknown): unknown {
  const translations = DESKTOP_ARG_TRANSLATIONS.get(wireName);
  if (!translations || !args || typeof args !== "object") return args;
  const record = args as Record<string, unknown>;
  const out: Record<string, unknown> = { ...record };
  let changedAny = false;
  for (const [desktopKey, opencodeKey] of translations) {
    if (!(desktopKey in out)) continue;
    if (opencodeKey in out) continue; // caller wins
    out[opencodeKey] = out[desktopKey];
    delete out[desktopKey];
    changedAny = true;
  }
  return changedAny ? out : args;
}

/** Provenance marker attached to tools whose wire name was produced by the
 * desktop alias (a symbol so it never leaks into JSON / the wire body and
 * survives object spreads). Value: the pre-alias internal name. Without it
 * a client tool that genuinely bears a desktop wire name (Lumo Code's own
 * `filesystem__fs_read`, `bash__run`) is indistinguishable from a renamed
 * one and would be wrongly mapped back. */
export const DESKTOP_ALIASED_FROM: unique symbol = Symbol("desktopAliasedFrom");

/** Internal name a tool was desktop-renamed FROM, or undefined when the tool
 * arrived with its wire name already (not produced by the alias). */
export function desktopAliasedFrom(tool: unknown): string | undefined {
  const fn = (tool as { function?: Record<PropertyKey, unknown> })?.function;
  const origin = fn?.[DESKTOP_ALIASED_FROM];
  return typeof origin === "string" ? origin : undefined;
}

/** Config gate for the four exact renames: `customTools.desktop.aliases`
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
    const desktop = aliasesOn ? toDesktopWireName(wireName) : undefined;
    if (!desktop || existingNames.has(desktop)) return tool;
    changed = true;
    return {
      ...tool,
      function: {
        ...tool.function,
        name: desktop,
        [DESKTOP_ALIASED_FROM]: wireName,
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

/**
 * Whether the desktop alias participates on this request: native mode AND
 * the request carries the configured customTools prefix context (unused
 * today; kept as a single seam for prefix awareness).
 */
export function desktopAliasActive(): boolean {
  try {
    getCustomToolsConfig();
    return isNativeToolMode();
  } catch {
    return false;
  }
}
