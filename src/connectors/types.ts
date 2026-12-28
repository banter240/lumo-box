/**
 * Connector engine types mirroring the desktop bridge contract: OpenAI-shaped
 * tool manifests with namespaced names `{connector_id}__{tool_name}`, JSON
 * results, per-tool approval policies.
 */

export interface ConnectorTool {
  name: string;
  description: string;
  input_schema: unknown;
  read_only?: boolean;
  /** Desktop tool titles (e.g. "Search Files"); used in approval cards. */
  title?: string;
}

export interface ConnectorManifest {
  id: string;
  display_name: string;
  version: string;
  readiness: {
    state: "ready" | "setup" | "error" | "blocked";
    detail?: string;
  };
  status: { state: "ready" | "setup" | "error" | "blocked"; detail?: string };
  enabled: boolean;
  tools: ConnectorTool[];
}

/**
 * Manifest in the desktop bridge's readiness/status vocabulary, shared by
 * get_tool_registry and schedule tool scoping so both describe it the same way.
 */
export function upstreamConnectorManifest(m: ConnectorManifest): {
  id: string;
  display_name: string;
  version: string;
  enabled: boolean;
  readiness: { state: "ready" } | { state: "blocked"; reason: string };
  status:
    | { state: "ready" }
    | { state: "warning"; error: string }
    | { state: "not_ready"; reason: string };
  tools: ConnectorTool[];
} {
  return {
    id: m.id,
    display_name: m.display_name,
    version: m.version,
    enabled: m.enabled,
    readiness:
      m.readiness.state === "ready"
        ? { state: "ready" }
        : {
            state: "blocked",
            reason: m.readiness.detail ?? m.readiness.state,
          },
    status:
      m.status.state === "ready"
        ? { state: "ready" }
        : m.status.state === "error"
          ? { state: "warning", error: m.status.detail ?? m.status.state }
          : {
              state: "not_ready",
              reason: m.status.detail ?? m.status.state,
            },
    tools: m.tools,
  };
}

export class ConnectorError extends Error {
  constructor(
    message: string,
    readonly code:
      | "not_found"
      | "disabled"
      | "outside_roots"
      | "denied"
      | "invalid_input"
      | "not_ready"
      | "unreachable"
      | "execution" = "execution",
  ) {
    super(message);
  }
}

export interface ApprovalRequest {
  requestId: string;
  connectorId: string;
  toolName: string;
  input: unknown;
  /** Conversation the tool call belongs to (0.5.10 approval wire). */
  conversationId?: string | null;
}

/** Async gate in front of tools with policy "ask". */
export interface ApprovalResponder {
  (request: ApprovalRequest): void;
}

/** Blocked-manifest remedies shared by engine and registry so the wording
 * cannot drift between the blocked card, the load error and the CLI hint.
 * Shown to container operators; keep them plain and actionable. */
/** Separator between connector id and tool name in namespaced tool names
 * (`{connector_id}__{tool_name}`). One source for the producer in
 * registry.namespacedTools() and the CLI's split helper. */
export const NAMESPACE_SEP = "__";

/** Split a namespaced tool name into connector id and tool name; returns
 * empty strings when the name lacks the separator. */
export function splitNamespacedTool(name: string): {
  connectorId: string;
  toolName: string;
} {
  const at = name.indexOf(NAMESPACE_SEP);
  if (at === -1) return { connectorId: "", toolName: "" };
  return {
    connectorId: name.slice(0, at),
    toolName: name.slice(at + NAMESPACE_SEP.length),
  };
}

export const BASH_ENABLE_HINT = "Enable shell access in the settings";
export const BUILD_ADDON_COMMAND = "npm run build:addon";
export const ADDON_MISSING_DETAIL = `Native addon missing — run ${BUILD_ADDON_COMMAND}`;
export const FILESYSTEM_BLOCKED_DETAIL = "Add a folder to grant access";
