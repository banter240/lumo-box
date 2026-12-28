/**
 * Connector registry: manifests + invoke + policy routing for the enabled
 * connectors. The webapp bridge maps invoke_tool onto invoke(); the OpenAI
 * /v1 tool path can reuse the same surface.
 *
 * Execution lives in the native addon (engine.ts); this registry keeps
 * policy routing, enablement and the approval gate host-side.
 */

import type { ConnectorsConfig, ToolPolicy } from "../app/config.js";
import { getDataDir } from "../app/paths.js";
import { logger } from "../app/logger.js";
import { resolve } from "path";
import { ApprovalGate } from "./approval-gate.js";
import {
  createEngineBackends,
  createMcpBackend,
  type EngineRegistry,
} from "./engine.js";
import { ConnectorError, NAMESPACE_SEP } from "./types.js";
import { BASH_ENABLE_HINT, BUILD_ADDON_COMMAND } from "./types.js";
import type {
  ApprovalRequest,
  ApprovalResponder,
  ConnectorManifest,
} from "./types.js";

/** Why bash is disarmed, for the blocked connector card. */
function bashDisarmReason(configBashEnabled: boolean): string {
  if (process.env.BOX_DISARM_BASH === "1") {
    return "Shell is force-disabled via BOX_DISARM_BASH=1 (deployment kill switch).";
  }
  return BASH_ENABLE_HINT;
}

/**
 * Bash arment gate: config.yaml decides (see connectors.bash.enabled);
 * whoever controls the config file also controls the container's volume
 * mounts. BOX_DISARM_BASH=1 is a one-way kill switch: disable only.
 */
function bashAllowedInDeployment(configBashEnabled: boolean): boolean {
  if (process.env.BOX_DISARM_BASH === "1") return false;
  return configBashEnabled;
}

interface ConnectorBackend {
  id: string;
  manifest(
    enabled: boolean,
    filesystemRoots: readonly string[],
  ): ConnectorManifest;
  policyFor(toolName: string): ToolPolicy;
  hasTool(toolName: string): boolean;
  run(toolName: string, input: unknown): Promise<unknown>;
}

/** Filesystem tools governed by the read policy instead of the write policy. */
const READ_TOOL_NAMES = new Set(["fs_read", "fs_search"]);

/** Saved per-tool choice if one stands (lapse-aware), else ask — the
 * MCP arm of desktop get_tool_policy (the declared MCP default is ask
 * except for read-only catalog tools). */
function savedToolPolicyOrAsk(
  engine: EngineRegistry | undefined,
  connectorId: string,
  toolName: string,
): ToolPolicy {
  const saved = engine?.savedToolPolicy?.(connectorId, toolName);
  return saved === "auto_approve" || saved === "disable" || saved === "ask"
    ? saved
    : "ask";
}

export class ConnectorRegistry {
  private readonly gate: ApprovalGate;
  private readonly backends: ConnectorBackend[] = [];
  /** Per-connector enablement; disabled ones still appear (desktop shows
   * the full list with not-connected state) but refuse invocation. */
  private readonly enabledById = new Map<string, boolean>();

  constructor(
    config: ConnectorsConfig,
    onAsk: ApprovalResponder = () => {},
    onSettled: (
      request: ApprovalRequest,
      outcome: "approved" | "denied" | "timeout",
    ) => void = () => {},
    engineRegistry?: EngineRegistry,
  ) {
    this.gate = new ApprovalGate(
      1000 * config.approvals.timeoutSec,
      onAsk,
      onSettled,
    );

    // Desktop registers filesystem, bash, proton_mail, luminance (tools.rs);
    // there is no browser connector on the desktop either. Protected paths
    // mirror the desktop's app_directories: Lumo's own data (vault, config,
    // sessions) is never reachable from tools, even when a root accidentally
    // covers it.
    const protectedPaths = [resolve(getDataDir())];
    // config.yaml is the SSOT for bash arment (see bashAllowedInDeployment);
    // BOX_DISARM_BASH=1 is a one-way kill switch that can only disable.
    const bashArmed = bashAllowedInDeployment(config.bash.enabled);
    const engineResult = createEngineBackends(
      {
        filesystem: {
          enabled: config.filesystem.enabled,
          roots: config.filesystem.roots,
          // "ask" keeps write tools exposed and routes them through the
          // approval gate; only "disable" removes them from the connector,
          // matching the desktop settings toggle semantic.
          write: config.filesystem.write !== "disable",
        },
        bash: { enabled: bashArmed },
        bashBlockedDetail: bashArmed
          ? undefined
          : bashDisarmReason(config.bash.enabled),
        protected: protectedPaths,
      },
      engineRegistry,
    );
    this.engine = engineResult.engine;
    for (const b of engineResult.backends) {
      this.backends.push({
        id: b.id,
        manifest: (enabled, _filesystemRoots) => ({
          ...b.manifest(),
          enabled,
        }),
        policyFor: (toolName) =>
          b.id === "bash"
            ? config.bash.policy
            : READ_TOOL_NAMES.has(toolName)
              ? config.filesystem.read
              : config.filesystem.write,
        hasTool: (toolName) => b.hasTool(toolName),
        run: b.run,
      });
    }
    this.enabledById.set("filesystem", config.filesystem.enabled);
    this.enabledById.set("bash", bashArmed);
    this.filesystemRoots = config.filesystem.roots;
  }

  private readonly filesystemRoots: readonly string[] = [];
  /** Live addon handle for dynamic MCP registration; undefined on
   * degraded boot (no addon) — then registerMcp refuses cleanly. */
  private engine: EngineRegistry | undefined;

  /**
   * Upstream runs migrate_legacy_endpoints inside build_mcp_connectors,
   * rewriting saved servers on deprecated endpoints (Atlassian v1 OAuth)
   * before they become connectors. The embedding owns the saved list, so
   * the caller persists this result. Throws when the addon predates
   * migrateMcpServers — callers treat that as "pass through as-is".
   */
  async migrateMcpServers(
    servers: unknown[],
  ): Promise<{ servers: unknown[]; migrated: string[] }> {
    if (!this.engine?.migrateMcpServers) {
      throw new ConnectorError(
        `MCP endpoint migration needs the native addon — run ${BUILD_ADDON_COMMAND}`,
        "not_found",
      );
    }
    return this.engine.migrateMcpServers(servers);
  }

  /**
   * Register or replace an MCP server (desktop registry.replace).
   * `server` follows the desktop McpServerConfig record shape
   * (snake_case transport, validated by the addon).
   */
  async registerMcp(server: unknown): Promise<string> {
    if (!this.engine?.addMcpServer) {
      throw new ConnectorError(
        `MCP needs the native addon — run ${BUILD_ADDON_COMMAND}`,
        "not_found",
      );
    }
    const id = await this.engine.addMcpServer(server);
    // Replace the wrapped backend if this id was registered before
    // (desktop registry.replace), otherwise append.
    const mcp = createMcpBackend(this.engine, id);
    // Desktop get_tool_policy: a saved choice (fingerprint-checked) beats
    // the declared policy, which for MCP defaults to ask unless a catalog
    // server declares a tool read-only.
    const backend: ConnectorBackend = {
      id: mcp.id,
      manifest: (enabled, _roots) => ({ ...mcp.manifest(), enabled }),
      policyFor: (toolName) => savedToolPolicyOrAsk(this.engine, id, toolName),
      hasTool: mcp.hasTool,
      run: mcp.run,
    };
    const index = this.backends.findIndex((b) => b.id === id);
    if (index === -1) this.backends.push(backend);
    else this.backends.splice(index, 1, backend);
    this.enabledById.set(id, true);
    return id;
  }

  /** Store a per-tool policy choice (desktop set_tool_policy).
   * Persisted via the addon (connector_state.json); the config.yaml
   * per-connector policy stays the fallback for tools without a choice. */
  async chooseToolPolicy(
    connectorId: string,
    toolName: string,
    policy: "auto_approve" | "ask" | "disable",
  ): Promise<void> {
    await this.engine?.chooseToolPolicy?.(connectorId, toolName, policy);
  }

  /** Drop every stored policy/approval/always-allow for a connector
   * (desktop clear_tool_policies). */
  async forgetToolChoices(connectorId: string): Promise<void> {
    await this.engine?.forgetToolChoices?.(connectorId);
  }

  /** Retire an MCP server (desktop registry.retire). */
  retireMcp(serverId: string): void {
    this.engine?.removeMcpServer?.(serverId);
    const index = this.backends.findIndex((b) => b.id === `mcp-${serverId}`);
    if (index !== -1) this.backends.splice(index, 1);
    this.enabledById.delete(`mcp-${serverId}`);
  }

  manifests(): ConnectorManifest[] {
    return this.backends.map((backend) =>
      backend.manifest(
        this.enabledById.get(backend.id) ?? false,
        this.filesystemRoots,
      ),
    );
  }

  /** Namespaced OpenAI-format tools (`{connector_id}__{tool_name}`). */
  namespacedTools(): {
    name: string;
    description: string;
    parameters: unknown;
  }[] {
    return this.backends
      .filter((b) => this.enabledById.get(b.id) === true)
      .flatMap((backend) => {
        const manifest = backend.manifest(true, this.filesystemRoots);
        return manifest.tools.map((tool) => ({
          name: `${manifest.id}${NAMESPACE_SEP}${tool.name}`,
          description: tool.description,
          parameters: tool.input_schema,
        }));
      });
  }

  /** Full invoke path: policy gate + execution. Throws ConnectorError. */
  async invoke(
    connectorId: string,
    toolName: string,
    input: unknown,
    context?: {
      read_only?: boolean;
      conversationId?: string | null;
      /** The namespaced tool list offered the model included tools from
       * unvetted (hand-added) MCP servers (desktop offers_unvetted_tools). */
      offeredUnvetted?: boolean;
      /** Unattended run (scheduled task, upstream task.autoApprove): there is
       * no approval UI to answer "ask" policies or exposure asks. Still bound
       * by "disable" policies and exposure refusals. */
      autoApprove?: boolean;
    },
  ): Promise<unknown> {
    const backend = this.backends.find((b) => b.id === connectorId);
    if (!backend) {
      throw new ConnectorError(
        `Unknown connector: ${connectorId}`,
        "not_found",
      );
    }
    if (this.enabledById.get(connectorId) !== true) {
      throw new ConnectorError(
        `Connector ${connectorId} is not enabled on this server`,
        "denied",
      );
    }
    // Unknown tool names are routing errors, not policy denials.
    if (!backend.hasTool(toolName)) {
      throw new ConnectorError(
        `Unknown tool ${connectorId}${NAMESPACE_SEP}${toolName}`,
        "not_found",
      );
    }

    // Exposure gate first, like the desktop invoke order: untrusted
    // content read by the conversation turns into ask/refuse regardless
    // of the tool policy. "refuse" is immediate; "ask" goes through the
    // approval prompt below, with the reason on the request.
    const exposure = this.engine?.exposureGate?.(
      connectorId,
      toolName,
      input,
      null,
      context?.conversationId ?? null,
      context?.offeredUnvetted ?? false,
    );
    if (typeof exposure === "string" && exposure.startsWith("refuse:")) {
      throw new ConnectorError(
        `${connectorId}${NAMESPACE_SEP}${toolName}: ${exposure.slice("refuse:".length)}`,
        "denied",
      );
    }

    const policy = backend.policyFor(toolName);
    if (policy === "disable" || context?.read_only) {
      throw new ConnectorError(
        `Tool ${connectorId}${NAMESPACE_SEP}${toolName} is blocked by policy`,
        "denied",
      );
    }
    const exposureAsk = exposure?.startsWith("ask:") ?? false;
    // Unattended scheduled runs pass autoApprove=true: nobody is watching an
    // approval prompt, so asks are granted up front (disable/refuse still hold).
    const autoApprove = context?.autoApprove === true;

    if ((policy === "ask" || exposureAsk) && !autoApprove) {
      // A prior "Always allow" settles asks for the
      // connector+tool pair without prompting again — session pin first,
      // then the persisted, fingerprint-checked one (which lapses when an
      // MCP server changes the tool). The exposure gate applied its own
      // always-allowed lift inside, so a surviving ask here was not lifted.
      if (
        !exposureAsk &&
        (this.gate.isAlwaysApproved(connectorId, toolName, input) ||
          this.engine?.isAlwaysAllowed?.(connectorId, toolName))
      ) {
        const result = await backend.run(toolName, input);
        this.engine?.exposureRecord?.(
          connectorId,
          toolName,
          null,
          context?.conversationId ?? null,
          result ?? null,
        );
        return result;
      }
      const approved = await this.gate.ask(
        connectorId,
        toolName,
        input,
        context?.conversationId ?? null,
      );
      if (!approved) {
        throw new ConnectorError(
          `Approval denied or timed out for ${connectorId}${NAMESPACE_SEP}${toolName}`,
          "denied",
        );
      }
    }
    // Record what the call exposed, failed ones included — the remote's
    // error text can carry untrusted content too (desktop Tracker::record).
    try {
      const result = await backend.run(toolName, input);
      this.engine?.exposureRecord?.(
        connectorId,
        toolName,
        null,
        context?.conversationId ?? null,
        result ?? null,
      );
      return result;
    } catch (error) {
      this.engine?.exposureRecord?.(
        connectorId,
        toolName,
        null,
        context?.conversationId ?? null,
        null,
      );
      throw error;
    }
  }

  respondApproval(
    requestId: string,
    approved: boolean,
    always?: boolean,
  ): boolean {
    // Snapshot the request before the gate settles it, so the persisted
    // always-allow lands even when the caller ignores the outcome.
    const request = this.gate
      .pendingRequests()
      .find((pending) => pending.requestId === requestId);
    const settled = this.gate.respond(requestId, approved, always);
    if (settled && approved && always && request) {
      // Persisted pin; failures degrade to the session pin above only.
      void this.engine
        ?.alwaysAllow?.(request.connectorId, request.toolName)
        ?.catch((error: unknown) =>
          logger.warn(
            {
              connectorId: request.connectorId,
              toolName: request.toolName,
              error,
            },
            "registry: persisting always-allow failed",
          ),
        );
    }
    return settled;
  }

  pendingApprovals(): ApprovalRequest[] {
    return this.gate.pendingRequests();
  }
}
