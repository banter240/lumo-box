/**
 * Deployment-managed settings: paths and UI sections a deployment owns,
 * defined once in ha-addon/lumo-box/deployment-locks.json so the Home
 * Assistant app build context contains it (also read by the app glue,
 * config-gen.mjs). Images copy it to /app/deployment-locks.json.
 *
 * A flag bundles one capability worth of settings:
 *   { hide: [top-level config key], lock: { "path.to.leaf": value } }
 * A managed path belongs to the deployment without a pinned value: its value
 * comes from outside config.yaml (managed: ["path.to.leaf"], e.g. the app
 * options). Both count as locked for the settings UI and /v1/config.
 * A deployment is a named list of flags. BOX_DEPLOYMENT selects what applies:
 * a deployment name, a flag name, or a comma-separated list of either.
 *
 * Locked paths and hidden sections are removed/overridden on load, hidden in
 * the settings UI, and refused by /v1/config (PUT and import).
 *
 * Invariants (checked by tests): every locked and managed path is a leaf of
 * config.defaults.yaml, every hidden section is a top-level key with at least
 * one lock under it, deployments only name existing flags, and no two flags
 * lock the same path to different values.
 */

import { existsSync, readFileSync } from "fs";
import { resolveProjectPath } from "./paths.js";
import { partitionChanges, setAt } from "./config-path.js";

export interface DeploymentLockSet {
  hiddenSections: string[];
  locks: Record<string, unknown>;
  /** Paths the deployment owns without pinning a value; the value comes
   * from outside config.yaml (e.g. the app options). */
  managed: string[];
}

interface FlagEntry {
  hide: string[];
  lock: Record<string, unknown>;
  managed: string[];
}

interface LockFile {
  flags: Record<string, FlagEntry>;
  deployments: Record<string, string[]>;
}

const EMPTY: DeploymentLockSet = {
  hiddenSections: [],
  locks: {},
  managed: [],
};

let cache: LockFile | null = null;

function readLockFile(): string {
  const candidates = [
    "deployment-locks.json",
    "ha-addon/lumo-box/deployment-locks.json",
  ];
  for (const path of candidates) {
    const full = resolveProjectPath(path);
    if (existsSync(full)) return readFileSync(full, "utf8");
  }
  throw new Error("deployment-locks.json not found");
}

function readAll(): LockFile {
  if (cache) return cache;
  try {
    const parsed = JSON.parse(readLockFile()) as {
      flags?: Record<
        string,
        { hide?: unknown; lock?: unknown; managed?: unknown }
      >;
      deployments?: Record<string, unknown>;
    };
    const flags: Record<string, FlagEntry> = {};
    for (const [name, entry] of Object.entries(parsed.flags ?? {})) {
      flags[name] = {
        hide: Array.isArray(entry.hide)
          ? entry.hide.filter((s): s is string => typeof s === "string")
          : [],
        lock:
          entry.lock && typeof entry.lock === "object"
            ? (entry.lock as Record<string, unknown>)
            : {},
        managed: Array.isArray(entry.managed)
          ? entry.managed.filter((s): s is string => typeof s === "string")
          : [],
      };
    }
    const deployments: Record<string, string[]> = {};
    for (const [name, names] of Object.entries(parsed.deployments ?? {})) {
      deployments[name] = Array.isArray(names)
        ? names.filter((s): s is string => typeof s === "string")
        : [];
    }
    cache = { flags, deployments };
  } catch {
    cache = { flags: {}, deployments: {} };
  }
  return cache;
}

function currentDeployment(): string {
  return process.env.BOX_DEPLOYMENT?.trim() || "";
}

function resolveSelector(selector: string): DeploymentLockSet {
  const file = readAll();
  const hidden = new Set<string>();
  const locks: Record<string, unknown> = {};
  const managed = new Set<string>();
  for (const token of selector
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean)) {
    const names = Object.hasOwn(file.deployments, token)
      ? file.deployments[token]
      : Object.hasOwn(file.flags, token)
        ? [token]
        : null;
    if (!names) {
      throw new Error(
        `deployment-locks.json: unknown deployment or flag "${token}"`,
      );
    }
    for (const name of names) {
      const flag = file.flags[name];
      if (!flag) {
        throw new Error(
          `deployment-locks.json: deployment "${token}" names missing flag "${name}"`,
        );
      }
      for (const section of flag.hide) hidden.add(section);
      for (const [path, value] of Object.entries(flag.lock)) {
        if (
          path in locks &&
          JSON.stringify(locks[path]) !== JSON.stringify(value)
        ) {
          throw new Error(
            `deployment-locks.json: conflicting lock for "${path}"`,
          );
        }
        locks[path] = value;
      }
      for (const path of flag.managed) managed.add(path);
    }
  }
  return { hiddenSections: [...hidden], locks, managed: [...managed] };
}

export function activeDeploymentLocks(): DeploymentLockSet {
  const selector = currentDeployment();
  return selector ? resolveSelector(selector) : EMPTY;
}

/** A path is locked when it is a pinned leaf, a managed leaf, or lies under a
 * hidden section. */
export function isLockedPath(path: string): boolean {
  const { hiddenSections, locks, managed } = activeDeploymentLocks();
  if (path in locks || managed.includes(path)) return true;
  return hiddenSections.some(
    (section) => path === section || path.startsWith(`${section}.`),
  );
}

/** Whether a whole settings section is hidden by the deployment. */
export function isLockedSection(section: string): boolean {
  return activeDeploymentLocks().hiddenSections.includes(section);
}

/** Drop categories whose id or any ancestor id is a hidden section. */
export function filterHiddenCategories<
  T extends { id: string; parent?: string },
>(categories: readonly T[]): T[] {
  const { hiddenSections } = activeDeploymentLocks();
  if (hiddenSections.length === 0) return [...categories];
  const byId = new Map(categories.map((c) => [c.id, c]));
  const hidden = (id: string): boolean => {
    let cur: T | undefined = byId.get(id);
    while (cur) {
      if (hiddenSections.includes(cur.id)) return true;
      cur = cur.parent ? byId.get(cur.parent) : undefined;
    }
    return hiddenSections.includes(id);
  };
  return categories.filter((c) => !hidden(c.id));
}

export function lockedChanges(
  changes: Record<string, unknown> | undefined,
): string[] {
  return Object.keys(changes ?? {}).filter(isLockedPath);
}

export function withoutLockedChanges(
  changes: Record<string, unknown> | undefined,
): { changes: Record<string, unknown>; skipped: string[] } {
  return partitionChanges(changes, isLockedPath);
}

/** User config with hidden sections removed and locked leaves forced to the
 * deployment's values. Input is not mutated. */
export function sanitizeUserConfigForDeployment(
  user: Record<string, unknown>,
): Record<string, unknown> {
  const { hiddenSections, locks } = activeDeploymentLocks();
  if (hiddenSections.length === 0 && Object.keys(locks).length === 0) {
    return user;
  }
  const out = structuredClone(user);
  for (const section of hiddenSections) delete out[section];
  for (const [path, value] of Object.entries(locks)) {
    setAt(out, path, structuredClone(value));
  }
  return out;
}

export const LOCKED_MESSAGE =
  "This setting is managed by this deployment and cannot be changed here.";
