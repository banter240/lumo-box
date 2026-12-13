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
export const BASH_ENABLE_HINT = "Enable shell access in the settings";
export const BUILD_ADDON_COMMAND = "npm run build:addon";
export const ADDON_MISSING_DETAIL = `Native addon missing — run ${BUILD_ADDON_COMMAND}`;
export const FILESYSTEM_BLOCKED_DETAIL = "Add a folder to grant access";
