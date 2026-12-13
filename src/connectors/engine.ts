/**
 * Connector engine: wraps the lumo-tools-core native addon (built from
 * crates/lumo-tools-core-napi) behind the registry's ConnectorBackend
 * contract. The registry keeps owning policy routing, enablement and the
 * approval gate; this engine supplies execution and manifests.
 *
 * The addon is required for connector execution. A failed load degrades:
 * both connectors surface blocked manifests ("npm run build:addon") and
 * chat/API/CLI keep working — a fresh clone without the Rust toolchain
 * must not lose the whole server over it.
 */
import { join } from "path";
import { createRequire } from "module";
import { logger } from "../app/logger.js";
import { ConnectorError } from "./types";
import {
  ADDON_MISSING_DETAIL,
  BASH_ENABLE_HINT,
  BUILD_ADDON_COMMAND,
  FILESYSTEM_BLOCKED_DETAIL,
} from "./types";
import type { ConnectorManifest } from "./types";

export interface EngineBackendOptions {
  filesystem: { enabled: boolean; roots: readonly string[]; write: boolean };
  bash: { enabled: boolean };
  /**
   * Why bash is not armed when `bash.enabled` is false: shown on the
   * connector card instead of a generic "Enable shell access" that sends
   * container operators hunting for a settings toggle that is already on.
   * Plain strings (no rich types) to avoid engine->registry cycles.
   */
  bashBlockedDetail?: string;
  /** Absolute paths the desktop's app_directories equivalent protects. */
  protected: readonly string[];
  /**
   * Data dir for the addon: MCP tool caches (mcp_tools/) and connector
   * secrets (upstream: account-scoped dirs + OS keychain behind Tauri).
   */
  dataDir?: string;
  addonDir?: string;
}

interface NapiInvokeOutcome {
  ok: boolean;
  value?: unknown;
  error?: { code: string; message: string };
}

/** The addon's FacadeRegistry surface (JSON-string envelopes). */
export interface EngineRegistry {
  manifests(): unknown[];
  invoke(
    connectorId: string,
    toolName: string,
    input: unknown,
  ): Promise<string>;
  /** Register or replace an MCP server (desktop registry.replace).
   * `server` is a desktop McpServerConfig record; resolves to the
   * connector id (`mcp-<id>`). Optional: absent on older addons/fixtures. */
  addMcpServer?(server: unknown): Promise<string>;
  /** Retire an MCP server and drop its cached tool list. */
  removeMcpServer?(serverId: string): void;
  /** Persist an "Always allow" with fingerprint pin (lapses when the MCP
   * server changes the tool). Desktop registry.always_allow. */
  alwaysAllow?(connectorId: string, toolName: string): Promise<void>;
  /** Whether a persisted always-allow still stands for this tool. */
  isAlwaysAllowed?(connectorId: string, toolName: string): boolean;
  /** Store an explicit tool-policy choice, desktop vocabulary
   * (auto_approve|ask|disable). Withdraws a stored always-allow unless
   * the choice itself is auto_approve. */
  chooseToolPolicy?(
    connectorId: string,
    toolName: string,
    policy: "auto_approve" | "ask" | "disable",
  ): Promise<void>;
  /** Drop every stored policy/approval/always-allow for a connector. */
  forgetToolChoices?(connectorId: string): Promise<void>;
  /** Saved per-tool policy with lapse semantics: "unset" | "ask" |
   * "auto_approve" | "disable" (desktop saved_tool_policy; "unset" means
   * fall back to the connector's declared policy). */
  savedToolPolicy?(connectorId: string, toolName: string): string;
  /** Exposure gate decision for a call: "allow" |
   * "ask:<kind>:<sources csv>" | "refuse:<reason>" (upstream
   * exposure::Tracker::gate; the always-allowed lift is applied inside). */
  exposureGate?(
    connectorId: string,
    toolName: string,
    input: unknown,
    run: string | null,
    conversation: string | null,
    offeredUnvetted: boolean,
  ): string;
  /** Record a call's exposure afterwards (failed calls included).
   * Returns the merged source flags for diagnostics. */
  exposureRecord?(
    connectorId: string,
    toolName: string,
    run: string | null,
    conversation: string | null,
    result: unknown | null,
  ): string;
}

export interface EngineBackend {
  id: string;
  manifest: () => ConnectorManifest;
  hasTool(toolName: string): boolean;
  run(toolName: string, input: unknown): Promise<unknown>;
}

/**
 * Routing-level tool names per connector. The manifest may expose fewer
 * tools (write=deny filters fs_write/fs_edit out of the addon's list), but
 * the registry answers "blocked by policy" for those, not "unknown tool" —
 * same posture the retired TS backends had.
 */
const TOOL_NAMES: Record<"filesystem" | "bash", ReadonlySet<string>> = {
  filesystem: new Set(["fs_read", "fs_search", "fs_write", "fs_edit"]),
  bash: new Set(["run", "script"]),
};

function loadAddon(addonDir?: string): {
  ctor: new (
    settings: unknown,
    protectedPaths: string[],
    dataDir: string,
  ) => EngineRegistry;
} {
  const dir = addonDir ?? join(process.cwd(), "build", "Release");
  const bindingPath = join(dir, "lumo-tools-core-napi.node");
  let raw: unknown;
  try {
    // ESM-safe dynamic load of the native binding (the compiled dist is ESM
    // where bare `require` is undefined; createRequire works in both).
    const require = createRequire(import.meta.url);
    raw = require(bindingPath);
  } catch (e) {
    throw new ConnectorError(
      `Native connector addon failed to load (${bindingPath}): ` +
        `${(e as Error).message}. build the native addon first: ` +
        BUILD_ADDON_COMMAND,
      "not_found",
    );
  }
  const ctor = (raw as Record<string, unknown>).FacadeRegistry;
  if (typeof ctor !== "function") {
    throw new ConnectorError(
      `Native addon at ${bindingPath} does not export FacadeRegistry`,
      "not_found",
    );
  }
  return {
    ctor: ctor as new (
      settings: unknown,
      protectedPaths: string[],
      dataDir: string,
    ) => EngineRegistry,
  };
}

/**
 * Blocked placeholder for connectors the addon did not arm (disabled bash,
 * filesystem without roots). The desktop tools.rs always registers both,
 * so the UI can show their not-connected state; these refuse every tool.
 */
function blockedManifest(
  id: "filesystem" | "bash",
  detail: string,
): ConnectorManifest {
  return {
    id,
    display_name: id === "bash" ? "Shell" : "Filesystem",
    version: "1.0.0",
    readiness: { state: "blocked", detail },
    status: { state: "blocked", detail },
    enabled: true,
    tools: [],
  };
}

/**
 * Builds the connector backends. `registryInjection` substitutes the real
 * addon-backed registry — used by the tests to pin the napi envelope and
 * the registry semantics without a rust toolchain.
 */
export interface EngineBackendsResult {
  backends: EngineBackend[];
  /** The live addon handle (undefined on degraded boot). */
  engine: EngineRegistry | undefined;
}

export function createEngineBackends(
  options: EngineBackendOptions,
  registryInjection?: EngineRegistry,
): EngineBackendsResult {
  const registry =
    registryInjection ??
    (() => {
      let ctorResult: ReturnType<typeof loadAddon>;
      try {
        ctorResult = loadAddon(options.addonDir);
      } catch (e) {
        // Degraded boot: chat/API/CLI must stay usable without the Rust
        // toolchain. Both connectors come up blocked with the remedy in the
        // manifest; the CLI/webapp surfaces render that state like any other
        // not-connected connector.
        logger.warn(
          { error: e },
          `Native connector addon unavailable — connectors blocked (${BUILD_ADDON_COMMAND})`,
        );
        return undefined;
      }
      const settings = {
        filesystem_allowed_roots: [...options.filesystem.roots],
        filesystem_write_enabled: options.filesystem.write,
        bash_enabled: options.bash.enabled,
      };
      const armed = new ctorResult.ctor(
        settings,
        [...options.protected],
        options.dataDir ?? process.cwd(),
      );
      // Old/addon builds may lack the exposure-tracking methods; a silently
      // skipped untrusted-content gate must not go unnoticed.
      if (
        armed &&
        (typeof armed.exposureGate !== "function" ||
          typeof armed.exposureRecord !== "function")
      ) {
        logger.warn(
          "Native connector addon lacks exposure tracking (exposureGate/exposureRecord) — " +
            `the untrusted-content gate is inactive; rebuild the addon: ${BUILD_ADDON_COMMAND}`,
        );
      }
      return armed;
    })();
  const byId = new Map(
    ((registry?.manifests() as ConnectorManifest[] | undefined) ?? []).map(
      (m) => [m.id, m],
    ),
  );

  const backends = (["filesystem", "bash"] as const).map((id) => {
    const manifest =
      byId.get(id) ??
      blockedManifest(
        id,
        // No addon at all: both connectors land here with the real remedy.
        // Without it the fallback texts would mislead ("add a folder" when
        // the engine itself is missing).
        registry
          ? id === "bash"
            ? // Point at the actual remedy. The registry knows why bash is
              // disarmed (settings toggle vs container opt-in gate) — see
              // bashBlockedDetail in EngineBackendOptions.
              options.bashBlockedDetail ?? BASH_ENABLE_HINT
            : FILESYSTEM_BLOCKED_DETAIL
          : ADDON_MISSING_DETAIL,
      );
    const armed = byId.has(id);
    const toolNames = TOOL_NAMES[id];
    return {
      id,
      manifest: () => manifest,
      hasTool: (toolName: string) => toolNames.has(toolName),
      run: async (toolName: string, input: unknown) => {
        if (!armed) {
          throw new ConnectorError(
            `Connector "${id}" is not available (see manifest readiness)`,
            "not_found",
          );
        }
        // bash__script: the vendored bridge dispatches the skill runtime
        // under this name; upstream folded script execution into run's
        // undocumented script object (same permission gate, literal argv).
        const wireTool =
          id === "bash" && toolName === "script" ? "run" : toolName;
        const wireInput =
          id === "bash" && toolName === "script" ? { script: input } : input;
        // Contract (single truth, see crates/lumo-tools-core-napi/src/lib.rs):
        // invoke returns one JSON envelope string {ok, value?, error?} where
        // value is the tool result as an embedded JSON value (never a string
        // needing a second parse). Malformed envelopes throw loudly — masking
        // them cost us a debugging round (unknown-rust-engine-error era).
        const raw = await registry!.invoke(id, wireTool, wireInput);
        if (typeof raw !== "string") {
          throw new ConnectorError(
            `engine: non-string invoke envelope (${typeof raw})`,
            "execution",
          );
        }
        let outcome: NapiInvokeOutcome;
        try {
          outcome = JSON.parse(raw);
        } catch {
          throw new ConnectorError(
            `engine: unparseable invoke envelope: ${String(raw).slice(0, 200)}`,
            "execution",
          );
        }
        if (outcome.ok) {
          return outcome.value ?? undefined;
        }
        const err = outcome.error ?? {
          code: "execution",
          message: "engine: ok=false without error payload",
        };
        throw new ConnectorError(err.message, err.code as never);
      },
    };
  });
  return { backends, engine: registry };
}

/**
 * Wrap a dynamically registered MCP connector (`mcp-<id>`, added through
 * addMcpServer) as a registry backend. The manifest is read live from the
 * addon on every query, so reconnection-refreshed tool lists and readiness
 * changes propagate (desktop: registry queries the connector each time).
 */
export function createMcpBackend(
  engine: EngineRegistry,
  id: string,
): EngineBackend {
  const liveManifest = (): ConnectorManifest | undefined =>
    (engine.manifests() as ConnectorManifest[]).find((m) => m.id === id);
  return {
    id,
    manifest: () =>
      liveManifest() ?? {
        id,
        display_name: id,
        version: "1.0.0",
        readiness: { state: "error", detail: "not registered" },
        status: { state: "error", detail: "not registered" },
        enabled: true,
        tools: [],
      },
    hasTool: (toolName) =>
      liveManifest()?.tools.some((tool) => tool.name === toolName) ?? false,
    run: async (toolName, input) => {
      const raw = await engine.invoke(id, toolName, input);
      if (typeof raw !== "string") {
        throw new ConnectorError(
          `engine: non-string invoke envelope (${typeof raw})`,
          "execution",
        );
      }
      let outcome: NapiInvokeOutcome;
      try {
        outcome = JSON.parse(raw);
      } catch {
        throw new ConnectorError(
          `engine: unparseable invoke envelope: ${String(raw).slice(0, 200)}`,
          "execution",
        );
      }
      if (outcome.ok) {
        return outcome.value ?? undefined;
      }
      const err = outcome.error ?? {
        code: "execution",
        message: "engine: ok=false without error payload",
      };
      throw new ConnectorError(err.message, err.code as never);
    },
  };
}
