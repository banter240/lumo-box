import type { ToolName } from "./types.js";
import { fromWireToolName } from "../api/tools/agent-skill-alias.js";

const INTERNAL_TOOLS: ToolName[] = ["proton_info"];
const EXTERNAL_TOOLS: ToolName[] = [
  "web_search",
  "web_extract",
  "weather",
  "stock",
  "cryptocurrency",
];
/** Same set as the web client's `imageTools` (WebClients lumo-api-client core/client.ts). */
export const IMAGE_TOOLS: ToolName[] = [
  "generate_image",
  "describe_image",
  "edit_image",
];

/** Native Lumo tools to advertise on the Proton request. */
export function selectNativeTools(options: {
  includeInternal: boolean;
  webSearch: boolean;
  /** Image tools run server-side and mix with client tools, so they don't depend on includeInternal.
   * true = all image tools; a list = only those. */
  imageTools?: boolean | ToolName[];
}): ToolName[] {
  const wanted = options.imageTools;
  const image =
    wanted === true
      ? IMAGE_TOOLS
      : Array.isArray(wanted)
        ? IMAGE_TOOLS.filter((t) => wanted.includes(t))
        : [];
  return [
    ...(options.includeInternal ? INTERNAL_TOOLS : []),
    ...(options.webSearch ? EXTERNAL_TOOLS : []),
    ...image,
  ];
}

/**
 * FUNCTIONAL web-tool collision gate.
 *
 * dropCollidingClientTools above handles NAME collisions; this one handles
 * FUNCTIONAL duplicates: a client that brings its own web fetch/search tools
 * (OpenCode: `webfetch`, `websearch`) must not ALSO see Lumo's native
 * web_search/web_extract — two overlapping tools invite misrouted calls.
 * weather/stock/cryptocurrency have no common host equivalents and are
 * unaffected.
 *
 * Match is on the tool name (after alias mapping); shared prefix / exact
 * against known host web tools. Conservative: only well-known agent-client
 * names, so exotic host tools don't silently disable natives.
 */
const HOST_WEB_TOOL_NAMES: ReadonlySet<string> = new Set([
  "webfetch",
  "websearch",
  "web_fetch",
  "web_search",
  "web__fetch",
  "browser_fetch",
  "browser__fetch",
]);

/** True when the client tools include a host-side web fetch/search tool. */
export function hasHostWebTools<T extends { function: { name: string } }>(
  clientTools: T[] | undefined,
): boolean {
  if (!clientTools?.length) return false;
  return clientTools.some((t) =>
    HOST_WEB_TOOL_NAMES.has(fromWireToolName(t.function.name)),
  );
}

/**
 * Drop client (host) tools that collide with a native tool offered on THIS
 * request. Hosts may advertise their own generate_image (routed to an
 * external image backend the proxy does not control) next to Lumo's native
 * one; with two same-named schemas on the wire the model picks at random,
 * and histories anchored on a broken host route keep losing. Native wins
 * the collision (server-side, verified); without natives on the request
 * the host tool passes through untouched.
 *
 * Names arrive after the agent-skill alias mapping, so comparing the mapped
 * name is enough — same SSOT as expectedToolNames below.
 */
export function dropCollidingClientTools<
  T extends { function: { name: string } },
>(clientTools: T[] | undefined, nativeTools: ToolName[]): T[] | undefined {
  if (!clientTools?.length) return clientTools;
  const offered = new Set(nativeTools);
  const kept = clientTools.filter(
    (t) => !offered.has(fromWireToolName(t.function.name) as ToolName),
  );
  return kept.length === clientTools.length ? clientTools : kept;
}
