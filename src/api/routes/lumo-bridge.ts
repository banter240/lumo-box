/**
 * Tauri-command bridge for the vendored desktop webview bundles
 * (packages/lumo-webview). Speaks the real desktop IPC contract:
 * POST /invoke routes tauri commands, /events streams the Tauri event
 * names with upstream payload shapes. Wire conversions (snake_case from
 * the web side, our camelCase storage) live here and nowhere else, so an
 * upstream refresh never needs adapter edits.
 */

import { Router } from "express";
import { randomUUID } from "crypto";
import { resolve as pathResolve, dirname, join as pathJoin } from "path";
import { existsSync, readdirSync } from "fs";
import { readFile } from "fs/promises";
import {
  authConfig,
  getConnectorsConfig,
  getWebappConfig,
} from "../../app/config.js";
import { isHostOnlySettingKey } from "../../app/host-only-config.js";
import { isLocalRequest } from "../access.js";
import { updateConfigYaml } from "../../app/config-file.js";
import { readJsonFile, writeJsonFileAtomic } from "../../app/json-file.js";
import { logger } from "../../app/logger.js";
import { insertAfterHead } from "../../webapp/head-inject.js";
import { resolveDataPath, resolveProjectPath } from "../../app/paths.js";
import { NAV_MOUNT_JS } from "../../webapp/nav-shell.js";
import { setSSEHeaders } from "./shared.js";
import { ConnectorRegistry } from "../../connectors/registry.js";
import { SkillCache } from "../../skills/skill-cache.js";
import { skillAccountScope } from "../../skills/account-scope.js";
import type {
  ApprovalRequest,
  ConnectorManifest,
} from "../../connectors/types.js";
import type { ConnectorsConfig } from "../../app/config.js";
import {
  ScheduleCoordinator,
  type ScheduleRunner,
} from "../../schedules/coordinator.js";
import { ScheduleStore } from "../../schedules/store.js";
import type { ScheduleDefinition, ScheduleRun } from "../../schedules/types.js";

export { BRIDGE_PREFIX } from "../../webapp/bridge-constants.js";
import {
  BRIDGE_INJECT_ROUTE,
  BRIDGE_NAV_ROUTE,
  BRIDGE_SETTINGS_PATH,
  EVT_APPROVAL_REQUEST,
  EVT_APPROVAL_RESOLVED,
  EVT_SHOW_SETTINGS_TAB,
  EVT_WEB_THEME_CHANGED,
  EVT_WORK_AVAILABLE,
} from "../../webapp/bridge-constants.js";
import { errorMessage } from "../../app/errors.js";

const SCHEDULE_STORE_FILE = "schedules.json";

interface SseClient {
  send: (event: string, data: unknown) => void;
}

class Bridge {
  private registry: ConnectorRegistry;
  private configKey: string;
  private clients = new Set<SseClient>();

  constructor(private readonly readConfig: () => ConnectorsConfig) {
    this.configKey = JSON.stringify(readConfig());
    this.registry = this.build();
  }

  /** Approvals must survive across requests; swap the registry only when
   * the connectors config actually changed. */
  sync(): ConnectorRegistry {
    const key = JSON.stringify(this.readConfig());
    if (key !== this.configKey) {
      this.configKey = key;
      this.registry = this.build();
      // The vendored bridge reloads its registry on this event.
      this.broadcast("connectors:changed", {});
      logger.info("webapp bridge: registry rebuilt after config change");
    }
    return this.registry;
  }

  private build(): ConnectorRegistry {
    const registry = new ConnectorRegistry(
      this.readConfig(),
      (request) =>
        this.broadcast(EVT_APPROVAL_REQUEST, approvalRequestPayload(request)),
      (request, outcome) =>
        this.broadcast(EVT_APPROVAL_RESOLVED, {
          request_id: request.requestId,
          // Timeout: no approved field, like the desktop resolver.
          ...(outcome === "timeout"
            ? {}
            : { approved: outcome === "approved" }),
          conversation_id: request.conversationId ?? null,
        }),
    );
    // Saved MCP servers become live connectors. Upstream first migrates
    // legacy endpoints inside build_mcp_connectors (Atlassian v1 OAuth →
    // v2) and persists the rewritten list; the boot server owns the file
    // here, so migrateBootServers() rewrites it before this runs. Without
    // the addon the file passes through as-is.
    for (const server of readMcpServersFile()) {
      void registry.registerMcp(server).catch((error: unknown) => {
        logger.warn(
          { serverId: (server as { id?: string }).id, error },
          "bridge: mcp connector registration failed",
        );
      });
    }
    return registry;
  }

  addClient(client: SseClient): void {
    this.clients.add(client);
  }

  removeClient(client: SseClient): void {
    this.clients.delete(client);
  }

  /**
   * Upstream runs migrate_legacy_endpoints inside build_mcp_connectors,
   * rewriting saved servers on deprecated endpoints (Atlassian v1 OAuth)
   * before they become connectors. The embedding owns mcp_servers.json,
   * so rewrite the file here; build() then registers the migrated list.
   * Failures leave the file untouched — the next boot retries, matching
   * upstream's "will retry migration" behavior.
   */
  async migrateBootServers(): Promise<void> {
    const registry = this.sync();
    try {
      const outcome = await registry.migrateMcpServers(readMcpServersFile());
      if (outcome.migrated.length > 0) {
        writeMcpServersFile(outcome.servers as Record<string, unknown>[]);
        // build() registered the pre-migration list synchronously;
        // replace-or-append semantics let the migrated definitions
        // take over their slots (upstream: "reconnect required").
        for (const server of outcome.servers as Record<string, unknown>[]) {
          const id = String(server.id ?? "");
          if (outcome.migrated.includes(id)) {
            void registry.registerMcp(server).catch((error: unknown) => {
              logger.warn(
                { serverId: id, error },
                "bridge: migrated mcp connector registration failed",
              );
            });
          }
        }
        for (const id of outcome.migrated) {
          logger.info(
            { serverId: id },
            "bridge: mcp server moved to the current endpoint",
          );
        }
      }
    } catch (error) {
      // Older addons without migrateMcpServers, or degraded boot: the
      // saved list registers as-is; retry happens on the next boot.
      logger.debug({ error }, "bridge: mcp endpoint migration unavailable");
    }
  }

  broadcast(event: string, data: unknown): void {
    for (const client of this.clients) {
      try {
        client.send(event, data);
      } catch {
        // Dead SSE connection: drop it, keep broadcasting to the rest.
        this.clients.delete(client);
      }
    }
  }
}

/** tool:approval_request payload, upstream snake_case field names. */
function approvalRequestPayload(
  request: ApprovalRequest,
): Record<string, unknown> {
  return {
    request_id: request.requestId,
    connector_id: request.connectorId,
    tool_name: request.toolName,
    input: request.input,
    conversation_id: request.conversationId ?? null,
  };
}

/** Upstream ConnectorManifest readiness/status vocab differs from ours. */
function upstreamManifest(m: ConnectorManifest): Record<string, unknown> {
  return {
    id: m.id,
    display_name: m.display_name,
    version: m.version,
    readiness:
      m.readiness.state === "ready"
        ? { state: "ready" }
        : { state: "blocked", reason: m.readiness.detail ?? "setup" },
    status:
      m.status.state === "ready"
        ? { state: "ready" }
        : { state: "not_ready", reason: m.status.detail ?? "setup" },
    enabled: m.enabled,
    tools: m.tools,
  };
}

/** Public v1 run DTO: booleans always present, server-only extras stripped. */
function bridgeRun(r: ScheduleRun): Record<string, unknown> {
  return {
    runId: r.runId,
    scheduleId: r.scheduleId,
    timingRevision: r.timingRevision,
    scheduledFor: r.scheduledFor,
    manual: r.manual === true,
    late: r.late === true,
    status: r.status,
    updatedAt: r.updatedAt,
  };
}

/** The schedules bridge transmits snake_case; our store keeps camelCase. */
function definitionFromWire(wire: Record<string, unknown>): ScheduleDefinition {
  const timing = wire.timing as ScheduleDefinition["timing"];
  if (
    typeof wire.id !== "string" ||
    !timing ||
    typeof timing !== "object" ||
    !((timing as { kind?: unknown }).kind as string)
  ) {
    throw new Error("Invalid schedule definition");
  }
  return {
    id: wire.id,
    timingRevision: Number(wire.timing_revision ?? 0),
    enabled: wire.enabled !== false,
    timing,
    missedRunPolicy:
      wire.missed_run_policy === "run_once" ? "run_once" : "catch_up",
  };
}

/**
 * Saved MCP server definitions (desktop `mcp_servers.json` shape, config.rs:
 * { id, display_name, description?, transport: stdio|http, ... }). No secret
 * storage yet: http auth/secrets need a keychain equivalent first.
 */
function mcpServersPath(): string {
  return resolveDataPath("mcp_servers.json");
}

function includesControlChar(id: string): boolean {
  return [...id].some((c) => {
    const code = c.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });
}

function readMcpServersFile(): Record<string, unknown>[] {
  const parsed = readJsonFile<{ servers?: Record<string, unknown>[] }>(
    mcpServersPath(),
    {},
  );
  return Array.isArray(parsed.servers) ? parsed.servers : [];
}

function writeMcpServersFile(servers: Record<string, unknown>[]): void {
  writeJsonFileAtomic(mcpServersPath(), { servers });
}

/** The vendored bridges send camelCase top-level; nested objects keep the
 * desktop's snake_case. Some callers hedge both casings — one place to
 * settle it if the desktop ever standardizes. */
function wireArg(args: Record<string, unknown>, ...names: string[]): string {
  for (const name of names) {
    const value = args[name];
    if (typeof value === "string" && value) return value;
  }
  return "";
}

/** Build a one-off KeyManager-backed session for user-settings access
 * (theme read/write). Same path the conversation store init uses. */
async function themeSession(options: BridgeOptions): Promise<{
  protonApi: import("../../lumo-client/types.js").ProtonApi;
  keyManager: import("../../conversations/key-manager.js").KeyManager;
}> {
  const protonApi = options.protonApi?.();
  const keyPassword = options.keyPassword?.();
  if (!protonApi || !keyPassword) {
    throw new Error("Requires a signed-in account");
  }
  const cached = options.cachedKeys?.();
  const { KeyManager } = await import("../../conversations/key-manager.js");
  const keyManager = new KeyManager({
    protonApi,
    cachedUserKeys: cached?.userKeys as never,
    cachedMasterKeys: cached?.masterKeys as never,
  });
  await keyManager.initialize(keyPassword);
  return { protonApi, keyManager };
}

interface BridgeOptions {
  config?: () => ConnectorsConfig;
  scheduleStorePath?: string;
  scheduleRunner?: ScheduleRunner;
  maxConcurrency?: number;
  /** Live in-memory session; the vault file may lag (deleted while the
   * server holds tokens, or rewritten on the next refresh). */
  isAuthenticated?: () => boolean;
  /** SSOT skill cache, shared with the API skill runtime. Unset = the
   * router builds its own (tests, standalone bridge mounts); production
   * always injects the runtime's instance so web-app pushes and API
   * catalogue/execution see the same bundles. */
  skillCache?: import("../../skills/skill-cache.js").SkillCache;
  /** Authenticated API for server-side protocol calls (user settings). */
  protonApi?: () => import("../../lumo-client/types.js").ProtonApi | undefined;
  /** keyPassword when the session can decrypt keys; else undefined. */
  keyPassword?: () => string | undefined;
  /** Cached userKeys/masterKeys from the vault, if any. */
  cachedKeys?: () =>
    | {
        userKeys?: unknown[];
        masterKeys?: unknown[];
      }
    | undefined;
  /** Receives the live registry (rebuilt on config change) so other
   * surfaces (API skill execution) share the SAME approval gate. */
  onRegistry?: (accessor: () => ConnectorRegistry) => void;
  /** Receives the bridge's SSE broadcast (account-switch fan-out to every
   * connected webapp tab). Wire-level shape: {accountId}. */
  onBroadcast?: (broadcaster: (event: string, data: unknown) => void) => void;
  /** Multi-account roster for the nav-rail switcher ({id,label,isActive}[]
   * or undefined when multiAccount.enabled is false). */
  listAccounts?: () =>
    { id: string; label: string; isActive: boolean }[] | undefined;
  /** Activate a stored account (server boots the slot, then broadcasts). */
  activateAccount?: (id: string) => Promise<void>;
  /** Active multi-account id (skill-cache scope); undefined/legacy when
   * multi-account is off, in which case skillAccount() stays "vault". */
  skillAccountId?: () => string | undefined;
}

export function createLumoBridgeRouter(options: BridgeOptions = {}): Router {
  const readConfig = options.config ?? getConnectorsConfig;
  const bridge = new Bridge(readConfig);
  // Endpoint migration must land before the first registration wave:
  // fire-and-forget, upstream-style (rewrites retry on the next boot).
  void bridge.migrateBootServers();
  const router = Router();
  // Share the live registry (sync() rebuilds on config change): the API
  // skill executor must pass through the SAME approval gate as the webapp.
  options.onRegistry?.(() => bridge.sync());
  // Multi-account fan-out: auth routes and quota failover broadcast the
  // account-switch event through the same SSE stream as everything else.
  options.onBroadcast?.((event, data) => bridge.broadcast(event, data));

  // Latest connected web client; work_available must carry its connectionId
  // or the vendored bridge discards the notice (schedules.ts payload check).
  let scheduleConnectionId: string | null = null;

  // Tab a settings-open request left behind; the page claims it on load.
  let pendingSettingsTab: string | null = null;

  // Theme the hosted app last rendered, resolved (never "auto");
  // the bundled pages fall back to the OS preference while null.
  let webTheme: "light" | "dark" | null = null;

  const scheduleStore = new ScheduleStore(
    options.scheduleStorePath ?? resolveDataPath(SCHEDULE_STORE_FILE),
  );

  // Skill runtime cache (desktop skills.rs contract): plaintext bundles,
  // account-bound, cleared on sign-out. One account today (the vault);
  // the id changes with sign-in state so plaintext never crosses sessions.
  const skillCache =
    options.skillCache ?? new SkillCache(resolveDataPath("skill-cache"));
  // Skill cache scope: "vault" while authenticated (single-account servers
  // and mock mode), the active account id when multi-account is on so
  // plaintext bundles never cross account boundaries.
  const skillAccount = () =>
    skillAccountScope(
      options.isAuthenticated ?? (() => false),
      options.skillAccountId,
    );
  // Auth can flip after router construction (login via /auth while the
  // server is already running). The cache lifetime must follow: activate()
  // is a no-op while the account is unchanged and re-binds (clearing the
  // plaintext) the moment it changes — exactly like the API skill runtime
  // does via refreshAuthBindings, which this router has no hook into.
  const bindSkillCache = () => skillCache.activate(skillAccount());
  bindSkillCache();
  const coordinator = options.scheduleRunner
    ? new ScheduleCoordinator(
        scheduleStore,
        options.scheduleRunner,
        options.maxConcurrency ?? 1,
        () => {
          if (scheduleConnectionId) {
            bridge.broadcast(EVT_WORK_AVAILABLE, {
              connectionId: scheduleConnectionId,
            });
          }
        },
      )
    : null;
  coordinator?.start();

  const commands: Record<
    string,
    (
      args: Record<string, unknown>,
      ctx: { isLocal: boolean },
    ) => unknown | Promise<unknown>
  > = {
    // --- connectors (tools/commands.rs contract) ---
    get_tool_registry: () => bridge.sync().manifests().map(upstreamManifest),
    get_builtin_tools: () => [],
    get_desktop_feature_flags: () => ({ experimentalConnectors: false }),
    set_desktop_feature_flags: () => ({}),
    invoke_tool: async (args) => {
      const output = await bridge.sync().invoke(
        String(args.connectorId ?? ""),
        String(args.toolName ?? ""),
        args.input,
        // 0.5.10 wire: the conversation rides along for exposure tracking.
        typeof args.conversationId === "string"
          ? { conversationId: args.conversationId }
          : undefined,
      );
      // Native envelope: only {value, file_transport} crosses the boundary.
      return { value: output, file_transport: false };
    },
    // --- stubs for window-less desktop features (quick-ask popup, file
    // manager reveal): the proxied app has no OS window/file manager. ---
    take_quick_ask: () => null,
    reveal_download: () => ({}),

    // --- skills (skills.rs contract) ---
    skill_sync_bundle: async (args) => {
      bindSkillCache(); // auth may have flipped since construction
      const account = skillAccount();
      if (!account) throw new Error("Skill sync requires a signed-in account");
      const files = Array.isArray(args.files)
        ? (args.files as Record<string, unknown>[])
        : [];
      await skillCache.materialize(
        account,
        {
          skillId: String(args.skillId ?? ""),
          revision: String(args.revision ?? ""),
        },
        files.map((f) => ({
          path: String(f.path ?? ""),
          data: String(f.data ?? ""),
        })),
      );
      return {};
    },
    skill_execute_script: async (args) => {
      bindSkillCache();
      const account = skillAccount();
      if (!account)
        throw new Error("Skill execution requires a signed-in account");
      const request = (args.request ?? {}) as Record<string, unknown>;
      const { input, release } = await skillCache.scriptInput(account, {
        skillId: String(request.skillId ?? ""),
        revision: String(request.revision ?? ""),
        skillPath: String(request.skillPath ?? ""),
        scriptPath: String(request.scriptPath ?? ""),
        args: Array.isArray(request.args)
          ? request.args.map((a) => String(a))
          : [],
      });
      try {
        // Normal shell readiness, approval, disabled/read-only policy, and
        // account result scope apply (skills.rs: registry.dispatch("bash")).
        const output = await bridge.sync().invoke("bash", "script", input);
        return { value: output, file_transport: false };
      } finally {
        release();
      }
    },
    skill_cache_retain: (args) => {
      bindSkillCache();
      const account = skillAccount();
      if (!account)
        throw new Error("Skill retention requires a signed-in account");
      const skills = Array.isArray(args.skills)
        ? (args.skills as Record<string, unknown>[])
        : [];
      skillCache.retain(
        account,
        skills.map((s) => ({ skillId: String(s.skillId ?? "") })),
      );
      return {};
    },
    // --- theme (server user settings — the app's own theme store) ---
    get_server_theme: async () => {
      const protonApi = options.protonApi?.();
      const keyPassword = options.keyPassword?.();
      if (!protonApi || !keyPassword) {
        throw new Error("Requires a signed-in account");
      }
      const { getWebappThemeMode } = await import("../../webapp/set-theme.js");
      const { KeyManager } = await import("../../conversations/key-manager.js");
      const keyManager = new KeyManager({ protonApi });
      await keyManager.initialize(keyPassword);
      return {
        mode: await getWebappThemeMode(
          protonApi,
          keyManager.getMasterKeyBase64(),
        ),
      };
    },
    set_web_theme: async (args) => {
      const mode = args.mode;
      if (mode !== "light" && mode !== "dark" && mode !== "auto") {
        throw new Error("mode must be light, dark or auto");
      }
      const { protonApi, keyManager } = await themeSession(options);
      const { setWebappThemeMode } = await import("../../webapp/set-theme.js");
      await setWebappThemeMode(
        protonApi,
        keyManager.getMasterKeyBase64(),
        mode,
      );
      return {};
    },
    respond_tool_approval: (args) => {
      const requestId = String(args.requestId ?? "");
      const ok = bridge
        .sync()
        .respondApproval(
          requestId,
          args.approved === true,
          args.always === true,
        );
      if (!ok) logger.debug({ requestId }, "bridge approval for unknown id");
      return {};
    },
    set_connector_enabled: (args) => {
      logger.info(
        { connectorId: args.connectorId, enabled: args.enabled },
        "bridge: connector enablement lives in config.yaml",
      );
      return {};
    },
    set_tool_policy: (args) => {
      // Per-tool policy choices persist in
      // connector_state.json (fingerprint-pinned for MCP auto-approvals).
      // Config.yaml stays the per-connector baseline; this is the per-tool
      // layer on top, exactly like the desktop settings page writes it.
      const connectorId = String(args.connectorId ?? "");
      const toolName = String(args.toolName ?? "");
      const policy = String(args.policy ?? "");
      if (!connectorId || !toolName) {
        throw new Error("set_tool_policy requires connectorId and toolName");
      }
      void bridge
        .sync()
        .chooseToolPolicy(
          connectorId,
          toolName,
          policy as "auto_approve" | "ask" | "disable",
        )
        .catch((error: unknown) =>
          logger.warn(
            { connectorId, toolName, policy, error },
            "bridge: tool policy choice could not be persisted",
          ),
        );
      logger.info({ connectorId, toolName, policy }, "bridge: tool policy set");
      return {};
    },
    connect_connector: () => {
      throw new Error("Connectors are managed in config.yaml on this server");
    },
    disconnect_connector: () => {
      throw new Error("Connectors are managed in config.yaml on this server");
    },
    open_settings_window: (args) => {
      // Desktop emits settings:show-tab and shows its native window; here
      // the injected listener navigates to the served settings page, which
      // claims the tab on load via take_pending_settings_tab.
      const tab = typeof args.tab === "string" ? args.tab : null;
      pendingSettingsTab = tab;
      if (tab) bridge.broadcast(EVT_SHOW_SETTINGS_TAB, tab);
      return {};
    },

    // --- settings page (settings/commands.rs contract) ---
    get_app_settings: () => {
      const c = getConnectorsConfig();
      return {
        search_shortcut: "",
        search_shortcut_enabled: false,
        launch_at_startup: false,
        filesystem_allowed_roots: c.filesystem.roots,
        filesystem_write_enabled: c.filesystem.write !== "disable",
        bash_enabled: c.bash.enabled,
        settings_hotkey_enabled: false,
      };
    },
    save_app_settings: (args, ctx) => {
      // Filesystem roots, write mode and bash enablement are host-only
      // decisions (HOST_ONLY_PATHS regime): a webapp session must not be
      // able to arm filesystem/bash remotely; /v1/config gates exactly the
      // same paths. Local requests (the host editing settings) stay
      // unrestricted.
      const s = (args.settings ?? {}) as Record<string, unknown>;
      // SSOT: a setting key is security-relevant exactly when it maps to a
      // host-only config path (host-only-config.ts) — the same regime that
      // gates /v1/config writes. New protected settings only need an entry
      // there, not a second hardcoded list here.
      const wantsSecuritySettings = Object.keys(s).some((key) =>
        isHostOnlySettingKey(key),
      );
      if (wantsSecuritySettings && !ctx.isLocal) {
        throw new Error(
          "Filesystem/shell settings are host-only; edit config.yaml on the server.",
        );
      }
      // Strings only: a non-string root ("[object Object]" incidents) is
      // client junk and must never reach config.yaml.
      const roots = (
        Array.isArray(s.filesystem_allowed_roots)
          ? s.filesystem_allowed_roots
          : []
      ).filter(
        (r): r is string => typeof r === "string" && r.trim().length > 0,
      );
      updateConfigYaml((doc) => {
        doc.setIn(["connectors", "filesystem", "roots"], roots);
        // Top-level connectors section (the legacy webapp.connectors path
        // is lifted on load and no longer written by the bridge).
        doc.setIn(
          ["connectors", "filesystem", "write"],
          s.filesystem_write_enabled === true && roots.length > 0
            ? "auto_approve"
            : "disable",
        );
        doc.setIn(
          ["webapp", "connectors", "filesystem", "enabled"],
          roots.length > 0,
        );
        doc.setIn(
          ["webapp", "connectors", "bash", "enabled"],
          s.bash_enabled === true,
        );
      });
      logger.info("bridge: app settings saved to config.yaml");
      return {};
    },
    is_account_signed_in: () =>
      options.isAuthenticated
        ? options.isAuthenticated()
        : existsSync(resolveDataPath(authConfig.vault.path)),
    take_pending_settings_tab: () => {
      const tab = pendingSettingsTab;
      pendingSettingsTab = null;
      return tab ?? "";
    },
    close_settings_window: () => ({}),
    get_web_theme: () => webTheme,
    report_web_theme: (args) => {
      const theme = args.theme === "dark" ? "dark" : "light";
      if (theme === webTheme) return;
      webTheme = theme;
      bridge.broadcast(EVT_WEB_THEME_CHANGED, theme);
    },
    is_secure_storage_available: () => {
      // No credential store exists, but false makes the settings page
      // refuse connecting, so report true.
      return true;
    },
    always_allow_tool: () => ({}),
    reset_local_configuration: () => {
      throw new Error("Reset is not supported on this server");
    },
    // Desktop uses the native folder dialog. Here the settings page's
    // interceptor opens a server-side directory browser instead (folders
    // must exist on the server); reaching this handler means the page
    // runs without the injector.
    pick_directory: () => {
      throw new Error("Directory picker unavailable");
    },
    // Server-side directory listing backing the browser picker modal.
    // Directories only: a folder picker never needs file names.
    box_list_directory: (args) => {
      const raw = typeof args.path === "string" ? args.path.trim() : "";
      const abs = raw ? pathResolve(raw) : (process.env.HOME ?? "/");
      let dirents;
      try {
        dirents = readdirSync(abs, { withFileTypes: true });
      } catch (error) {
        throw new Error(
          `Cannot read ${abs}: ${errorMessage(error)}`,
        );
      }
      const entries = dirents
        .filter((d) => d.isDirectory() && !d.name.startsWith("."))
        .map((d) => ({ name: d.name, path: pathJoin(abs, d.name) }))
        .sort((a, b) => a.name.localeCompare(b.name));
      const parentDir = dirname(abs);
      return {
        path: abs,
        parent: parentDir === abs ? null : parentDir,
        entries,
      };
    },
    list_mcp_servers: () => {
      return readMcpServersFile();
    },
    save_mcp_server: (args) => {
      const server = (args.server ?? {}) as Record<string, unknown>;
      const id = String(server.id ?? "");
      if (!id || /[\\/:]/.test(id) || includesControlChar(id)) {
        throw new Error(`invalid MCP server id: ${id}`);
      }
      const servers = readMcpServersFile().filter((s) => s.id !== id);
      servers.push(server);
      writeMcpServersFile(servers);
      // Live-register on the current registry (desktop registry.replace).
      // Fire-and-forget: the connector registers even when the server is
      // unreachable (manifest shows the error state, cached tools intact).
      void bridge
        .sync()
        .registerMcp(server)
        .then(() => bridge.broadcast("connectors:changed", {}))
        .catch((error: unknown) =>
          logger.warn(
            { serverId: id, error },
            "bridge: mcp connector registration failed",
          ),
        );
      logger.info({ serverId: id }, "bridge: mcp server saved");
      return {};
    },
    remove_mcp_server: (args) => {
      const id = String(args.serverId ?? "");
      writeMcpServersFile(readMcpServersFile().filter((s) => s.id !== id));
      bridge.sync().retireMcp(id);
      bridge.broadcast("connectors:changed", {});
      logger.info({ serverId: id }, "bridge: mcp server removed");
      return {};
    },
    export_pdf: () => ({ status: "cancelled" }),
    // ── Multi-account (nav-rail switcher, auth.multiAccount.enabled) ──
    // The nav-rail switcher lists the stored accounts and switches
    // through the same activate path as the /auth page.
    // account-identity.ts ALSO calls set_active_account (userId) after
    // resolving the app's own login; ids differ from user ids, so an
    // unknown argument is ignored rather than treated as an error.
    get_account_list: () => {
      const accounts = options.listAccounts?.();
      return { accounts: accounts ?? [] };
    },
    set_active_account: async (args) => {
      if (!options.activateAccount) return {};
      const id = String(args?.accountId ?? args?.account_id ?? "");
      if (!id) return {};
      try {
        await options.activateAccount(id);
      } catch (error) {
        logger.warn(
          { error, accountId: id },
          "bridge: set_active_account failed",
        );
        throw error instanceof Error ? error : new Error(String(error));
      }
      return {};
    },
    clear_active_account: () => ({}),
    register_schedule_execution_context: (args) => {
      // Wire is snake_case; the connection must be the one the client got
      // from schedule_connect, or the app aborts the run as interrupted.
      const connectionId =
        wireArg(args, "connection_id", "connectionId") ||
        scheduleConnectionId ||
        "";
      return {
        connectionId,
        runId: wireArg(args, "run_id", "runId"),
      };
    },

    // --- schedules (schedules/bridge.rs contract) ---
    schedule_connect: (args) => {
      const version = Number(args.protocolVersion);
      if (version !== 1) {
        throw new Error("Unsupported schedule protocol version");
      }
      const connectionId = randomUUID();
      scheduleConnectionId = connectionId;
      return { connectionId, protocolVersion: 1 };
    },
    schedule_replace: (args) => {
      const wires = Array.isArray(args.schedules)
        ? (args.schedules as Record<string, unknown>[])
        : [];
      for (const wire of wires) {
        scheduleStore.put(definitionFromWire(wire));
      }
      logger.info({ count: wires.length }, "bridge schedule_replace");
      return {};
    },
    schedule_run_now: (args) => {
      // Desktop queues the run and hands execution to the connected web
      // client (schedules.ts: "execution live in clients") — the client
      // opens the chat itself. Server-side execution would race it.
      const scheduleId = wireArg(args, "schedule_id", "scheduleId");
      const connectionId =
        wireArg(args, "connection_id", "connectionId") ||
        scheduleConnectionId ||
        "";
      const def = scheduleStore.get(scheduleId);
      if (!def) throw new Error("Unknown schedule");
      const run = scheduleStore.createRun({
        scheduleId,
        timingRevision: def.timingRevision,
        scheduledFor: new Date().toISOString(),
        manual: true,
      });
      bridge.broadcast(EVT_WORK_AVAILABLE, { connectionId });
      return bridgeRun(run);
    },
    // Desktop returns Vec<BridgeRun> directly (schedules/bridge.rs), and
    // the vendored bridge types the result as ScheduleRun[].
    schedule_pending: () => scheduleStore.pendingRuns().map(bridgeRun),
    schedule_unsettled: () => scheduleStore.unsettledRuns().map(bridgeRun),
    schedule_report_status: (args) => {
      const statuses: readonly string[] = [
        "accepted",
        "running",
        "succeeded",
        "failed",
        "interrupted",
        "skipped",
      ];
      const status = String(args.status ?? "");
      if (!statuses.includes(status)) {
        throw new Error(`Invalid run status: ${status}`);
      }
      scheduleStore.setStatus(
        wireArg(args, "run_id", "runId"),
        status as Parameters<typeof scheduleStore.setStatus>[1],
      );
      return {};
    },
  };

  // --- settings page (vendored 1:1 from lumo-desktop webview/static) ---
  const settingsDir = resolveProjectPath("dist/webapp/settings");
  const settingsMime: Record<string, string> = {
    ".css": "text/css",
    ".js": "application/javascript",
    ".html": "text/html",
    ".svg": "image/svg+xml",
    ".png": "image/png",
  };

  // theme.js invokes the transport synchronously from <head>: the polyfill
  // must come first, so no defer on this tag.
  const injectSettingsTransport = (html: string): string =>
    insertAfterHead(html, '<script src="scripts/settings-inject.js"></script>');

  const serveSettingsFile = async (
    relPath: string,
    res: import("express").Response,
  ): Promise<void> => {
    const absPath = pathResolve(settingsDir, relPath);
    if (!absPath.startsWith(`${settingsDir}/`)) {
      res.status(404).type("text/plain").send("Not found");
      return;
    }
    try {
      if (relPath === "settings.html" || relPath === "index.html") {
        const html = await readFile(absPath, "utf8");
        res.type("text/html").send(injectSettingsTransport(html));
        return;
      }
      const data = await readFile(absPath);
      const ext = relPath.slice(relPath.lastIndexOf("."));
      res.type(settingsMime[ext] ?? "application/octet-stream").send(data);
    } catch {
      res.status(404).type("text/plain").send("Not found");
    }
  };

  // Root redirect keeps the page's relative asset URLs (styles/, scripts/)
  // resolving against /lumo-bridge/settings/; Express matches /settings
  // with optional trailing slash, hence the explicit check. The wildcard
  // route does not match an empty rest path, so serve the page here.
  // Disabled while the page only exposes desktop-only affordances; flip
  // the flag to bring the routes back.
  const settingsPageEnabled = false;
  if (settingsPageEnabled) {
    router.get("/settings", (req, res) => {
      if (!req.path.endsWith("/")) {
        res.redirect(BRIDGE_SETTINGS_PATH);
        return;
      }
      void serveSettingsFile("settings.html", res);
    });
    router.get("/settings/*rel", async (req, res) => {
      const rel = (req.params as unknown as Record<string, string | string[]>)
        .rel;
      await serveSettingsFile(
        (Array.isArray(rel) ? rel.join("/") : rel) || "settings.html",
        res,
      );
    });
  }

  // The vendored bundles must exist before the web app boots so its first
  // isDesktopEnvironment() check sees the transport.
  router.get(BRIDGE_INJECT_ROUTE, async (_req, res) => {
    try {
      const bundle = await readFile(
        resolveProjectPath("dist/webapp/lumo-inject.js"),
        "utf8",
      );
      // The HTML cache-busts this via ?v=, but a stale intermediate proxy
      // or memory cache must never pin an old injector either.
      res
        .setHeader("Cache-Control", "no-store")
        .type("application/javascript")
        .send(bundle);
    } catch {
      res
        .status(503)
        .type("text/plain")
        .send("webapp injector missing — run npm run build");
    }
  });

  // The sidebar mount as an EXTERNAL script. It must not ride inside the
  // proxied page as an inline <script> (nor as script text set from the
  // injector): the app's retargeted CSP allows only 'self' (+ one upstream
  // hash) for scripts, so inline mounts are silently blocked. Serving
  // the SAME NAV_MOUNT_JS string the lumo_box pages embed inline keeps
  // nav-shell.ts the SSOT; same origin/path family as inject.js means the
  // identical policy entry that admits the injector admits the mount.
  router.get(BRIDGE_NAV_ROUTE, (_req, res) => {
    res
      .setHeader("Cache-Control", "no-store")
      .type("application/javascript")
      .send(NAV_MOUNT_JS);
  });

  // Tauri event stream: upstream event names and payload shapes only.
  router.get("/events", (req, res) => {
    setSSEHeaders(res, true);
    res.writeHead(200);
    res.flushHeaders();
    res.write(":\n\n");
    const client: SseClient = {
      send: (event, data) =>
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
    };
    bridge.addClient(client);
    for (const request of bridge.sync().pendingApprovals()) {
      client.send(EVT_APPROVAL_REQUEST, approvalRequestPayload(request));
    }
    const heartbeat = setInterval(() => res.write(":\n\n"), 25_000);
    req.on("close", () => {
      clearInterval(heartbeat);
      bridge.removeClient(client);
    });
  });

  // Browser diagnostics from the injected client-log hook.
  router.post("/client-log", (req, res) => {
    const body =
      req.body && typeof req.body === "object"
        ? (req.body as { message?: unknown })
        : {};
    const message = String(body.message ?? "").slice(0, 2000);
    if (message) {
      logger.debug({ source: "browser" }, message);
    }
    res.json({});
  });

  router.post("/invoke", (req, res) => {
    const body =
      req.body && typeof req.body === "object"
        ? (req.body as { cmd?: unknown; args?: Record<string, unknown> })
        : {};
    const handler = commands[String(body.cmd ?? "")];
    if (!handler) {
      // Upstream adds commands faster than we implement them; a silent 404
      // would hide a needed refresh behind a browser-console-only error.
      logger.warn(
        { cmd: body.cmd },
        "bridge: unknown tauri command — check for an upstream refresh",
      );
      res.status(404).type("text/plain").send(`Unknown command`);
      return;
    }
    new Promise<unknown>((resolve) =>
      resolve(handler(body.args ?? {}, { isLocal: isLocalRequest(req) })),
    ).then(
      (result) => res.json(result ?? {}),
      (error: unknown) => {
        // Rust commands return Err(String); the vendored bridges surface
        // the message to the web app as-is.
        const message = errorMessage(error);
        logger.warn({ cmd: body.cmd, error: message }, "bridge command failed");
        res.status(400).type("text/plain").send(message);
      },
    );
  });

  return router;
}
