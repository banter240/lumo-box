/**
 * Client tools arrive in both shapes the upstream wire accepts:
 * nested {type:'function', function:{name,…}} (OpenAI standard) and flat
 * {type:'function', name, description?, parameters?} (OpenCode, HA;
 * upstream ChatCompletionsFlatFunctionTool). Normalize flat to nested ONCE
 * at the request boundary, mirroring upstream normalizeTools
 * (lumo-api-client core/chat-completions.ts), so every consumer can rely
 * on the nested shape.
 */

import type { OpenAITool } from "../api/types.js";
import { toWireToolName } from "../api/tools/agent-skill-alias.js";

export function normalizeClientTools(
  tools: OpenAITool[] | undefined,
): OpenAITool[] | undefined {
  if (!tools?.length) return tools;
  return tools.map((tool) => {
    // Wire alias (agent-skill-alias.ts): the host's `skill` tool is
    // advertised to Lumo as `agent_skill` so it can never collide with
    // Proton's skill machinery. Internal names stay untouched; the
    // inbound direction is mapped back in NativeToolCallProcessor.
    if (tool.function?.name) {
      return tool.function.name === "skill"
        ? {
            ...tool,
            function: {
              ...tool.function,
              name: toWireToolName(tool.function.name),
            },
          }
        : tool;
    }
    const flat = tool as unknown as {
      name?: string;
      description?: string;
      parameters?: Record<string, unknown>;
    };
    if (!flat.name) return tool;
    return {
      type: "function",
      function: {
        name: toWireToolName(flat.name),
        description: flat.description ?? "",
        ...(flat.parameters ? { parameters: flat.parameters } : {}),
      },
    };
  });
}
