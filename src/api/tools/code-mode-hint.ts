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
 */

import type { OpenAITool } from "../types.js";

/** Compact on purpose — it rides every turn of a session. */
export const CODE_MODE_HINT_INSTRUCTION = `# Hidden tool runtime
One tool, \`execute\`, hosts additional tools at runtime: its JavaScript runtime exposes a namespaced \`tools\` object. If a task or instruction references a tool that is NOT in the function list above, do not guess or announce it as missing — discover it inside \`execute\`: \`Object.keys(tools)\` for namespaces, \`Object.keys(tools["<namespace>"])\` for tools, then call it there (not as a direct function call).`;

/** True when the request carries a code-mode executor tool (OpenCode). */
export function hasCodeModeExecutor(tools: OpenAITool[] | undefined): boolean {
  if (!tools?.length) return false;
  return tools.some((tool) => {
    const name =
      tool.function?.name ?? (tool as unknown as { name?: string }).name;
    return name === "execute";
  });
}
