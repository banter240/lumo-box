/**
 * Process-lifecycle utilities for the API server (config hot reload,
 * restart, graceful shutdown, self-respawn). Extracted from server.ts:
 * these are free-standing (no `this`) and only depend on fs/child_process
 * plus config/env/logging.
 */

import { spawn } from "child_process";
import type { Server } from "http";
import { readFileSync, utimesSync, watch } from "fs";
import { parseDocument } from "yaml";
import {
  getServerConfig,
  reloadConfig,
  parseServerUserConfig,
} from "../app/config.js";
import { isContainerEnv } from "../app/env.js";
import { PROJECT_ROOT } from "../app/paths.js";
import { isInstallStale, isBuildStale } from "../app/staleness.js";
import { getConfigPath } from "../app/config-file.js";
import { logger } from "../app/logger.js";
import { resetSkillRuntime as stopSkillRuntime } from "../skills/runtime.js";

/**
 * Hot-reload config.yaml on disk changes (editor, another instance writing
 * through a symlink). Invalid content keeps the running config; port/apiKey
 * only apply after restart.
 */
export function watchConfigForReload(onReloaded?: () => void): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    watch(getConfigPath(), () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        try {
          const before = getServerConfig();
          const doc = parseDocument(readFileSync(getConfigPath(), "utf8"));
          if (doc.errors.length > 0) throw new Error(doc.errors[0].message);
          parseServerUserConfig((doc.toJS() ?? {}) as Record<string, unknown>);
          reloadConfig();
          const after = getServerConfig();
          logger.info("config.yaml changed — hot-reloaded");
          if (before.port !== after.port)
            logger.warn("server.port changed — needs restart");
          if (before.apiKey !== after.apiKey)
            logger.warn("server.apiKey changed — needs restart");
          onReloaded?.();
        } catch (err) {
          logger.warn(
            { err },
            "config.yaml changed but invalid — keeping current config",
          );
        }
      }, 250);
    });
  } catch (err) {
    logger.debug({ err }, "config.yaml not watchable");
  }
}

/** Docker/k8s restart the PID. Local `tsx watch` only restarts on file changes. */
export function restartAfterConfigSave(
  httpServer?: Server,
  plainApiServer?: Server,
): void {
  logger.info("Restart triggered — shutting down...");
  try {
    plainApiServer?.closeAllConnections();
  } catch {
    /* pre-18.2 Node */
  }
  plainApiServer?.close();
  if (isContainerEnv()) {
    process.exit(0);
  }
  if (parentIsTsxWatch()) {
    try {
      const entry = process.argv[1];
      if (entry) utimesSync(entry, new Date(), new Date());
      logger.info("Poked tsx watch — waiting for restart");
    } catch (err) {
      logger.warn({ err }, "Could not poke tsx watch, respawning");
      respawnSelf();
    }
    process.exit(0);
  }
  logger.info("Not in Docker/tsx-watch — respawning self");
  if (!httpServer) {
    respawnSelf();
    process.exit(0);
  }
  let respawned = false;
  const respawn = (): void => {
    if (respawned) return;
    respawned = true;
    respawnSelf();
    process.exit(0);
  };
  try {
    httpServer.closeAllConnections();
  } catch {
    /* pre-18.2 Node */
  }
  httpServer.close(respawn);
  setTimeout(respawn, 2000).unref();
}

/** Stop the server for good: unlike restartAfterConfigSave this never
 * respawns. A supervisor (Docker restart policy) may still recreate the
 * container; a hand-started process simply ends — no orphaned workers. */
export function gracefulShutdown(httpServer?: Server, plainApiServer?: Server): void {
  logger.info("Shutting down for good — no respawn");
  stopSkillRuntime();
  try {
    plainApiServer?.closeAllConnections();
  } catch {
    /* pre-18.2 Node */
  }
  plainApiServer?.close();
  let exited = false;
  const exit = (): void => {
    if (exited) return;
    exited = true;
    process.exit(0);
  };
  try {
    httpServer?.closeAllConnections();
  } catch {
    /* pre-18.2 Node */
  }
  httpServer?.close(exit);
  setTimeout(exit, 2000).unref();
}

function parentIsTsxWatch(): boolean {
  try {
    const cmd = readFileSync(`/proc/${process.ppid}/cmdline`, "utf8");
    return cmd.includes("tsx") && cmd.includes("watch");
  } catch {
    return false;
  }
}

function respawnSelf(): void {
  const args = [
    ...process.execArgv,
    ...process.argv.slice(1).filter((arg) => arg !== "watch"),
  ];
  const spawnDirect = (): void => {
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: "inherit",
      env: process.env,
    });
    child.unref();
  };

  // tsx dev runs from src/ — nothing to rebuild, respawn as-is.
  const runFromDist = /(?:^|[\\/])dist[\\/]/.test(process.argv[1] ?? "");
  if (!runFromDist) {
    spawnDirect();
    return;
  }

  // rsync-style deploys sync src/ but not dist/: without this chain the
  // restart button keeps serving the previous build.
  const pre: string[] = [];
  if (isInstallStale(PROJECT_ROOT))
    pre.push("npm install --no-audit --no-fund");
  if (isBuildStale(PROJECT_ROOT)) pre.push("npm run build");
  if (pre.length === 0) {
    spawnDirect();
    return;
  }

  logger.info(
    { steps: pre },
    "Source changed since the last build — rebuilding before respawn",
  );
  const command = [
    ...pre,
    `exec ${[process.execPath, ...args].map(shellQuote).join(" ")}`,
  ].join(" && ");
  try {
    const child = spawn("/bin/sh", ["-c", command], {
      detached: true,
      stdio: "inherit",
      cwd: PROJECT_ROOT,
      env: process.env,
    });
    child.unref();
  } catch (err) {
    logger.warn({ err }, "Chained respawn failed — starting without rebuild");
    spawnDirect();
  }
}

function shellQuote(arg: string): string {
  return /^[\w./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}
