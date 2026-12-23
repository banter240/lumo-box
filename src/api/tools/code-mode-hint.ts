/**
 * Dynamic code-mode discovery hint (OpenCode et al.).
 *
 * Some agent clients do not send their real tools as function schemas.
 * OpenCode's Code Mode offers ONE tool literally named `execute` whose
 * runtime hosts the actual tool registry (MCP servers, host tools, …)
 * behind a namespaced `tools` object. Lumo sees neither names nor schemas,
 * so instructions referencing those tools ("call ha_search_tools") drive
 * the model into blind guessing.
 *
 * The hint is paid ONLY by requests that actually carry a code-mode
 * executor — no static YAML module that taxes every request.
 *
 * Trigger: presence of a client tool named `execute`. Config kill switch:
 * server.customTools.codeModeHint (default true).
 *
 * Separately, code-mode executor DESCRIPTION enrichment (below) moves the
 * discovery contract INTO the tool schema itself — the channel the desktop
 * goldstandard uses for its tool catalogs (connectors.ts carries the
 * deferred-tool catalog inside the tool_search__search_tools description).
 * The legacy instruction hint stays untouched and independently gated.
 */

import type { OpenAITool } from "../types.js";

/** Compact on purpose — it rides every turn of a session. */
export const CODE_MODE_HINT_INSTRUCTION = `# Hidden tool runtime
One tool, \`execute\`, hosts additional tools at runtime: its JavaScript runtime exposes a namespaced \`tools\` object. If a task or instruction references a tool that is NOT in the function list above, do not guess or announce it as missing — discover it inside \`execute\`: \`Object.keys(tools)\` for namespaces, \`Object.keys(tools["<namespace>\"])\` for tools, then call it there (not as a direct function call).`;

/**
 * Schema-channel addition appended to the `execute` tool's description
 * (native mode only, same trigger as the instruction hint). Mechanical
 * contract only — NO claims about session composition (which namespaces
 * exist varies per client/MCP setup; asserting them would be the next
 * hallucination seed).
 * Desktop goldstandard (connectors.ts): describe HOW to enumerate real
 * tools, never WHAT a session contains; the catalog principle lives in
 * tool_search__search_tools's description listing REAL names only.
 */
export const CODE_MODE_EXECUTOR_DESCRIPTION_ADDON = `Additional tools may be hosted INSIDE this tool's JS runtime as a namespaced \`tools\` object, which varies by session. If a referenced tool is not in the function list, enumerate what this session actually provides — \`Object.keys(tools)\` for namespaces, \`Object.keys(tools["<namespace>"])\` for methods — and call only a method you have seen. Do not invent tools or namespaces.`;

/**
 * Append the code-mode addon to every tool named `execute` in the request
 * (both nested `function` and flat shapes). Returns the same array with
 * cloned, description-extended entries; never mutates the input.
 * Idempotent: skips tools already carrying the addon.
 */
export function enrichCodeModeExecutorDescriptions(
  tools: OpenAITool[],
): OpenAITool[] {
  return tools.map((tool) => {
    const fn = tool.function;
    if (!fn || fn.name !== "execute") return tool;
    const desc = fn.description ?? "";
    if (desc.includes('Object.keys(tools["<namespace>"])')) return tool;
    return {
      ...tool,
      function: {
        ...fn,
        description: `${desc}${desc ? "\n\n" : ""}${CODE_MODE_EXECUTOR_DESCRIPTION_ADDON}`,
      },
    };
  });
}

/** True when the request carries a code-mode executor tool (OpenCode). */
export function hasCodeModeExecutor(tools: OpenAITool[] | undefined): boolean {
  if (!tools?.length) return false;
  return tools.some((tool) => {
    const name =
      tool.function?.name ?? (tool as unknown as { name?: string }).name;
    return name === "execute";
  });
}
