/**
 * Connector registry: manifests + invoke + policy routing for the enabled
 * connectors. The webapp bridge maps invoke_tool onto invoke(); the OpenAI
 * /v1 tool path can reuse the same surface.
 *
 * Execution lives in the native addon (engine.ts); this registry keeps
 * policy routing, enablement and the approval gate host-side.
 */

import type { ConnectorsConfig } from "../app/config.js";
import { getDataDir } from "../app/paths.js";
import { resolve } from "path";
import { isContainerEnv } from "../app/env.js";
import { ApprovalGate } from "./approval-gate.js";
import { createEngineBackends, type EngineRegistry } from "./engine.js";
import { ConnectorError } from "./types.js";
import type {
  ApprovalRequest,
  ApprovalResponder,
  ConnectorManifest,
} from "./types.js";

/**
 * Bash armament gate for deployed environments (audit F1 residual).
 *
 * In a container bash shares the app uid and can read everything the app
 * can — including the vault key the process must read. No OS mechanism
 * masks one path from a same-uid child, so deployments must opt in
 * explicitly. Detection mirrors common practice: /.dockerenv or the
 * BOX_CONTAINER marker the compose file could set; BOX_ALLOW_BASH=1 is
 * the operator's explicit consent. Never blocks the desktop/dev runs.
 */
function bashAllowedInDeployment(): boolean {
  // SSOT: containerized detection lives in env.ts (docker + kubernetes);
  // BOX_CONTAINER=1 is our explicit compose-level override/marker.
  const deployed = isContainerEnv() || process.env.BOX_CONTAINER === "1";
  if (!deployed) return true;
  return process.env.BOX_ALLOW_BASH === "1";
}

interface ConnectorBackend {
  id: string;
  manifest(
    enabled: boolean,
    filesystemRoots: readonly string[],
  ): ConnectorManifest;
  policyFor(toolName: string): "auto" | "ask" | "deny";
  hasTool(toolName: string): boolean;
  run(toolName: string, input: unknown): Promise<unknown>;
}

/** Filesystem tools governed by the read policy instead of the write policy. */
const READ_TOOL_NAMES = new Set(["fs_read", "fs_search"]);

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
    // Audit F1 residual: in a deployed/container environment bash shares the
    // app uid and can therefore read the vault key the app itself must read.
    // There is no OS-level path masking short of a full sandbox, so arming
    // bash there requires an explicit opt-in from whoever controls the
    // deployment (composable: BOX_CONTAINER=1 auto-detect /.dockerenv).
    const bashArmed = config.bash.enabled && bashAllowedInDeployment();
    const engine = createEngineBackends(
      {
        filesystem: {
          enabled: config.filesystem.enabled,
          roots: config.filesystem.roots,
          // "ask" keeps the write tools exposed and routes them through the
          // approval gate (same as the retired ts backends); only "deny"
          // removes them from the connector, matching the desktop settings
          // toggle semantic.
          write: config.filesystem.write !== "deny",
        },
        bash: { enabled: bashArmed },
        protected: protectedPaths,
      },
      engineRegistry,
    );
    for (const b of engine) {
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
          name: `${manifest.id}__${tool.name}`,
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
    context?: { read_only?: boolean; conversationId?: string | null },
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
        `Unknown tool ${connectorId}__${toolName}`,
        "not_found",
      );
    }

    const policy = backend.policyFor(toolName);
    if (policy === "deny" || context?.read_only) {
      throw new ConnectorError(
        `Tool ${connectorId}__${toolName} is blocked by policy`,
        "denied",
      );
    }
    if (policy === "ask") {
      const approved = await this.gate.ask(
        connectorId,
        toolName,
        input,
        context?.conversationId ?? null,
      );
      if (!approved) {
        throw new ConnectorError(
          `Approval denied or timed out for ${connectorId}__${toolName}`,
          "denied",
        );
      }
    }
    return backend.run(toolName, input);
  }

  respondApproval(requestId: string, approved: boolean): boolean {
    return this.gate.respond(requestId, approved);
  }

  pendingApprovals(): ApprovalRequest[] {
    return this.gate.pendingRequests();
  }
}
