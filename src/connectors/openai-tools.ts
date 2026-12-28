/**
 * Connector registry manifests as OpenAI function tools (one shape for every
 * native-tools consumer: CLI loop and scheduled runs). Request prep maps
 * connectors through its own tool-alias layer instead.
 */

import type { FunctionTool } from "../proton/chat-completions-body.js";
import type { ConnectorRegistry } from "./registry.js";

/** The registry manifests as native client tools (OpenAI shape). */
export function registryClientTools(
  registry: ConnectorRegistry,
): FunctionTool[] {
  return registry.namespacedTools().map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters as FunctionTool["function"]["parameters"],
    },
  }));
}
