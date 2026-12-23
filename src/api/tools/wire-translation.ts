/**
 * Inbound wire translation layer (SSOT): everything the client-advertised
 * tool list means on the way IN from Lumo.
 *
 * The box renames tools ON THE WIRE only (agent-skill alias `skill` →
 * `agent_skill`, desktop connector aliases `shell` → `bash__run`,
 * read/write/edit → `filesystem__fs_*`, synthesized `filesystem__fs_search`).
 * Every internal surface — the OpenAI responses to the client, persisted
 * history, the loop — speaks the CLIENT's own names. This module is the one
 * place that turns a wire name (and its wire-shaped arguments) back into
 * client space, shared by the native SSE processor and the text-detector
 * emit path so the two can never drift apart again.
 */

import { fromWireToolName, toWireToolName } from "./agent-skill-alias.js";
import {
  DESKTOP_FS_SEARCH,
  buildDesktopAliasReverseMap,
  desktopAliasesEnabled,
  fromDesktopWireName,
  resolveFsSearchCall,
  staticDesktopWireNames,
  toDesktopWireName,
  translateDesktopArgs,
} from "./desktop-tool-alias.js";
import type { ParsedToolCall } from "./types.js";

interface ClientToolLike {
  function?: { name?: string };
  name?: string;
}

/** Resolved call in the CLIENT's naming space. */
export interface ResolvedToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

/**
 * Unwrap model-side argument wrappers: a sole `input`/`value` key holding a
 * JSON-object STRING is the double-encoded shape Lumo emits when imitating
 * legacy history — the real payload is that string. Only plain-object
 * payloads unwrap; any other argument object passes through untouched.
 */
function unwrapArgumentWrappers(
  args: Record<string, unknown>,
): Record<string, unknown> {
  const keys = Object.keys(args);
  if (keys.length !== 1) return args;
  const key = keys[0];
  if (key !== "input" && key !== "value") return args;
  const raw = args[key];
  if (typeof raw !== "string") return args;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return args;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // not JSON — leave untouched
  }
  return args;
}

/**
 * Inbound wire name + arguments → client-space name + arguments.
 * Applies, in order: argument wrapper unwrap → agent-skill reverse alias →
 * desktop wire-name reverse map (with the static fallback) → desktop
 * fs_search mode routing / snake_case argument repair.
 */
export function resolveWireToolCall(
  wireName: string,
  args: unknown,
  desktopAliasReverseMap: ReadonlyMap<string, string> = new Map(),
  allowedInternal?: ReadonlySet<string>,
): ResolvedToolCall {
  const argObject =
    args && typeof args === "object" && !Array.isArray(args)
      ? unwrapArgumentWrappers(args as Record<string, unknown>)
      : {};
  const agentSkillResolved = fromWireToolName(wireName);
  const desktopAliasResolved = fromDesktopWireName(
    agentSkillResolved,
    desktopAliasReverseMap,
    allowedInternal,
  );
  const fsSearchRouted =
    desktopAliasResolved === DESKTOP_FS_SEARCH
      ? resolveFsSearchCall(
          desktopAliasResolved,
          argObject,
          desktopAliasReverseMap.has(DESKTOP_FS_SEARCH),
        )
      : undefined;
  if (fsSearchRouted) return fsSearchRouted;
  return {
    name: desktopAliasResolved,
    arguments: translateDesktopArgs(agentSkillResolved, argObject) as Record<
      string,
      unknown
    >,
  };
}

/** Outbound history translation (client → wire): a replayed tool_call
 * frame carries the CLIENT's tool name, but the model is shown the WIRE
 * tool list. Rewrite the frame's `name` to the advertised wire name so
 * history and schemas agree (otherwise the model imitates history and emits
 * an unadvertised name). Only names whose wire form is actually advertised
 * are rewritten; everything else (results, unknown names, non-JSON frames)
 * passes through untouched. */
export function translateToolCallContentToWire(
  content: string,
  wireNames: ReadonlySet<string>,
): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return content;
  }
  if (typeof parsed !== "object" || parsed === null) return content;
  const frame = parsed as Record<string, unknown>;
  if (typeof frame.name !== "string") return content;
  const base = toWireToolName(frame.name);
  const desktop = desktopAliasesEnabled()
    ? toDesktopWireName(base)
    : undefined;
  const wireName = desktop ?? base;
  if (wireName === frame.name || !wireNames.has(wireName)) return content;
  return JSON.stringify({ ...frame, name: wireName });
}

/** Per-request inbound translator bound to the wire tool list actually
 * advertised to Lumo on this request. */
export interface ToolWireTranslation {
  /** Names the text detector may execute: wire names AND client names. */
  knownToolNames: string[];
  /** Translate a detected/extracted call into client space. */
  resolveCall(call: ParsedToolCall): ParsedToolCall;
}

/**
 * Build the inbound translation for one request from the WIRE tools (the
 * post-normalize list advertised to Lumo: desktop aliases + agent_skill).
 * The reverse map covers what was advertised; the static desktop table
 * covers desktop-trained reflex names whose client tool is present under
 * its internal name.
 */
/** Internal client-space names a request advertises: the wire names map back
 * through the agent-skill and desktop alias chains to the names misroute
 * detection expects. Shared by the completion path (expectedToolNames) and
 * any caller that needs the same vocabulary. */
export function buildExpectedToolNames(
  wireTools: readonly ClientToolLike[] | undefined,
): Set<string> {
  const reverseMap = buildDesktopAliasReverseMap(wireTools);
  // Client-space names actually offered on this request: gate for the
  // static desktop fallback so a client tool that legitimately bears a
  // desktop wire name (aliases off / generic client) is never hijacked.
  const offeredNames = new Set(
    (wireTools ?? []).map((t) => fromWireToolName(t.function?.name ?? t.name ?? "")),
  );
  return new Set(
    (wireTools ?? []).map((t) =>
      fromDesktopWireName(
        fromWireToolName(t.function?.name ?? t.name ?? ""),
        reverseMap,
        offeredNames,
      ),
    ),
  );
}

export function createToolWireTranslation(
  wireTools: readonly ClientToolLike[] | undefined,
): ToolWireTranslation {
  const reverseMap = buildDesktopAliasReverseMap(wireTools);
  // Client-space names actually offered in this request: a wire name maps
  // back through the per-request reverse map when the alias was applied,
  // otherwise the wire name IS the client's name. This set gates the static
  // desktop fallback so a client tool that legitimately bears a desktop
  // wire name (aliases off / generic client) is never hijacked.
  const allowedInternal = new Set<string>();
  const wireNames: string[] = [];
  for (const tool of wireTools ?? []) {
    const wireName = tool?.function?.name ?? tool?.name;
    if (!wireName) continue;
    wireNames.push(wireName);
    const base = fromWireToolName(wireName);
    allowedInternal.add(reverseMap.get(base) ?? base);
  }
  const names = new Set<string>();
  for (const wireName of wireNames) {
    names.add(wireName);
    names.add(
      fromDesktopWireName(
        fromWireToolName(wireName),
        reverseMap,
        allowedInternal,
      ),
    );
  }
  // Desktop reflex wire names resolve statically (fromDesktopWireName) even
  // when not advertised in this request — accept them when their internal
  // client tool is actually part of the request.
  for (const wireName of staticDesktopWireNames()) {
    const internal = fromDesktopWireName(wireName, reverseMap, allowedInternal);
    if (names.has(internal)) names.add(wireName);
  }
  const knownToolNames = [...names];
  return {
    knownToolNames,
    resolveCall(call: ParsedToolCall): ParsedToolCall {
      const resolved = resolveWireToolCall(
        call.name,
        call.arguments,
        reverseMap,
        allowedInternal,
      );
      return { name: resolved.name, arguments: resolved.arguments };
    },
  };
}
