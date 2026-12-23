/**
 * Settings that can only be changed in config.yaml on the host, never through
 * the web UI or /v1/config (PUT or import).
 *
 * Each one could turn access to the web UI or the API key into control of the
 * host or of the Proton session:
 * - where updates come from (a foreign image runs with the Docker socket = root);
 * - which executable is spawned, or which browser receives the Proton session;
 * - where secrets and logs are written (arbitrary file writes);
 * - network exposure and whether conversation content is logged.
 *
 * Resetting one of them to its default is still allowed: defaults are trusted.
 */

export const HOST_ONLY_PATHS: ReadonlySet<string> = new Set([
  "updates.repository",
  "updates.dockerSocket",
  "auth.browser.cdpEndpoint",
  "auth.browser.userDataDir",
  "auth.vault.path",
  "auth.vault.keyFilePath",
  "log.target",
  "log.filePath",
  "log.dumpApiPath",
  "log.messageContent",
  "log.streamDebug",
  "cli.log.target",
  "cli.log.filePath",
  "conversations.databasePath",
  "server.host",
  "server.behindProxy",
  "webapp.upstream",
  "connectors.filesystem.roots",
  // Connector arming decides what code runs on the host (audit F3): these
  // were never meant to be set from a web session — /v1/config used to let
  // them through while the bridge gate refused the same values, leaving a
  // side door around the save_app_settings gate.
  "connectors.filesystem.read",
  "connectors.filesystem.write",
  "connectors.bash.enabled",
  "connectors.bash.policy",
]);

export function isHostOnlyPath(path: string): boolean {
  return HOST_ONLY_PATHS.has(path);
}

/**
 * save_app_settings (bridge) speaks flat client setting keys, not config
 * dot-paths. This map is the SSOT binding between the two vocabularies:
 * every key listed here writes a HOST_ONLY config path, so the bridge's
 * host-only gate (audit F3) and /v1/config's gate stay in lockstep by
 * construction instead of by coincidence. Values are the canonical
 * top-level paths the write eventually lands on (the bridge writes the
 * legacy webapp.connectors.* spellings, which loadMergedConfig lifts into
 * these canonical ones).
 */
export const SETTING_KEY_TO_HOST_ONLY_PATH: Readonly<Record<string, string>> = {
  filesystem_allowed_roots: "connectors.filesystem.roots",
  filesystem_write_enabled: "connectors.filesystem.write",
  bash_enabled: "connectors.bash.enabled",
};

/** Flat client setting keys that write host-only config paths. */
export function isHostOnlySettingKey(key: string): boolean {
  return key in SETTING_KEY_TO_HOST_ONLY_PATH;
}

/** Host-only paths among requested changes. */
export function hostOnlyChanges(
  changes: Record<string, unknown> | undefined,
): string[] {
  return Object.keys(changes ?? {}).filter(isHostOnlyPath);
}

/** Changes without the host-only paths, plus the paths that were removed. */
export function withoutHostOnlyChanges(
  changes: Record<string, unknown> | undefined,
): {
  changes: Record<string, unknown>;
  skipped: string[];
} {
  const kept: Record<string, unknown> = {};
  const skipped: string[] = [];
  for (const [path, value] of Object.entries(changes ?? {})) {
    if (isHostOnlyPath(path)) skipped.push(path);
    else kept[path] = value;
  }
  return { changes: kept, skipped };
}

export const HOST_ONLY_MESSAGE =
  "This setting can only be changed in config.yaml on the host (security).";
