/**
 * Inbound wire translation layer (SSOT): everything the client-advertised
 * tool list means on the way IN from Lumo.
 *
 * The box renames tools ON THE WIRE only (agent-skill alias `skill` →
 * `agent_skill`, desktop connector translation `shell` → `bash__run`,
 * read/write/edit → `filesystem__fs_*` with the desktop schemas, synthesized
 * `filesystem__fs_search`). Every internal surface — the OpenAI responses to
 * the client, persisted history, the loop — speaks the CLIENT's own names and
 * argument keys. This module is the one place that turns a wire name (and its
 * wire-shaped arguments) back into client space, shared by the native SSE
 * processor and the text-detector emit path so the two can never drift apart
 * again.
 */

import { fromWireToolName, toWireToolName } from "./agent-skill-alias.js";
import {
  DESKTOP_FS_SEARCH,
  buildDesktopAliasReverseMap,
  desktopAliasPairs,
  desktopAliasedFrom,
  desktopAliasesEnabled,
  fromDesktopWireName,
  resolveFsSearchCall,
  staticDesktopArgPairs,
  staticDesktopWireNames,
  toDesktopWireName,
  translateClientArgsToWire,
  translateDesktopArgs,
  type DesktopAliasReverseMap,
} from "./desktop-tool-alias.js";
import type { ParsedToolCall } from "./types.js";

interface ClientToolLike {
  function?: { name?: string; parameters?: unknown };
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
 * fs_search mode routing / desktop argument-key translation onto the client
 * tool's own property names.
 */
export function resolveWireToolCall(
  wireName: string,
  args: unknown,
  desktopAliasReverseMap: DesktopAliasReverseMap = new Map(),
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
  const entry = desktopAliasReverseMap.get(agentSkillResolved);
  const fsSearchRouted =
    desktopAliasResolved === DESKTOP_FS_SEARCH
      ? resolveFsSearchCall(
          desktopAliasResolved,
          argObject,
          desktopAliasReverseMap.has(DESKTOP_FS_SEARCH),
        )
      : undefined;
  if (fsSearchRouted) return fsSearchRouted;
  const pairs = entry?.argPairs.length
    ? entry.argPairs
    : staticDesktopArgPairs(agentSkillResolved);
  return {
    name: desktopAliasResolved,
    arguments: translateDesktopArgs(
      agentSkillResolved,
      argObject,
      pairs,
    ) as Record<string, unknown>,
  };
}

/** Outbound history translation (client → wire): a replayed tool_call frame
 * carries the CLIENT's tool name and argument keys, but the model is shown
 * the WIRE tool list (desktop name, description and parameter names).
 * Rewrite the frame's name and arguments to the advertised wire form so
 * history and schemas agree (otherwise the model imitates history and emits
 * an unadvertised name or the wrong keys). Only names whose wire form is
 * actually advertised are rewritten; everything else (unknown names,
 * non-JSON frames) passes through untouched. */
export function translateToolCallContentToWire(
  content: string,
  wireTools: readonly ClientToolLike[],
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
  const wireName = advertisedWireName(frame.name, wireTools);
  if (wireName === undefined || wireName === frame.name) return content;
  const advertised = wireTools.find(
    (t) => (t.function?.name ?? t.name) === wireName,
  );
  const next: Record<string, unknown> = { ...frame, name: wireName };
  // Desktop tool: rewrite the argument keys to the desktop schema's keys.
  if (desktopAliasesEnabled() && toDesktopWireName(frame.name) === wireName) {
    const pairs =
      desktopAliasPairs(advertised) ?? staticDesktopArgPairs(wireName);
    if (
      frame.arguments &&
      typeof frame.arguments === "object" &&
      !Array.isArray(frame.arguments)
    ) {
      next.arguments = translateClientArgsToWire(
        frame.arguments as Record<string, unknown>,
        pairs,
      );
    } else if (typeof frame.arguments === "string") {
      try {
        const parsedArgs: unknown = JSON.parse(frame.arguments);
        if (
          parsedArgs &&
          typeof parsedArgs === "object" &&
          !Array.isArray(parsedArgs)
        ) {
          next.arguments = JSON.stringify(
            translateClientArgsToWire(
              parsedArgs as Record<string, unknown>,
              pairs,
            ),
          );
        }
      } catch {
        // leave non-JSON arguments untouched
      }
    }
  }
  return JSON.stringify(next);
}

/** The wire name a client tool name is advertised under on this request, or
 * undefined when the name is not on the wire at all. */
function advertisedWireName(
  clientName: string,
  wireTools: readonly ClientToolLike[],
): string | undefined {
  if (desktopAliasesEnabled()) {
    const renamed = wireTools.find((t) => desktopAliasedFrom(t) === clientName);
    if (renamed) return renamed.function?.name ?? renamed.name;
    const specWire = toDesktopWireName(clientName);
    // Name-based fallback only when the client's own name is not itself on
    // the wire (otherwise a colliding client tool would be misread as its
    // desktop counterpart).
    if (
      specWire &&
      wireTools.some((t) => (t.function?.name ?? t.name) === specWire) &&
      !wireTools.some((t) => (t.function?.name ?? t.name) === clientName)
    ) {
      return specWire;
    }
  }
  const skill = toWireToolName(clientName);
  if (
    skill !== clientName &&
    wireTools.some((t) => (t.function?.name ?? t.name) === skill)
  ) {
    return skill;
  }
  return undefined;
}

/** Per-request inbound translator bound to the wire tool list actually
 * advertised to Lumo on this request. */
export interface ToolWireTranslation {
  /** Names the text detector may execute: wire names AND client names. */
  knownToolNames: string[];
  /** Translate a detected/extracted call into client space. */
  resolveCall(call: ParsedToolCall): ParsedToolCall;
}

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
    allowedInternal.add(reverseMap.get(base)?.internalName ?? base);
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
