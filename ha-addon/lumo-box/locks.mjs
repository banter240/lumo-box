/**
 * Reads deployment-locks.json (the SSOT shared with the box) for the app
 * glue: config-gen, ingress and the entrypoint all go through here so the
 * file's shape is understood in one place.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const DEPLOYMENT = "ha-addon";

function findFile() {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const base of [here, join(here, ".."), join(here, "..", "..")]) {
    const file = join(base, "deployment-locks.json");
    if (existsSync(file)) return file;
  }
  throw new Error("deployment-locks.json not found");
}

/** Lock map of a deployment: its flags merged into { "a.b": value }. */
export function loadLocks(deployment = DEPLOYMENT) {
  const all = JSON.parse(readFileSync(findFile(), "utf8"));
  const names = all.deployments?.[deployment];
  if (!names) throw new Error(`unknown deployment: ${deployment}`);
  const locks = {};
  for (const name of names) {
    const flag = all.flags?.[name];
    if (!flag) {
      throw new Error(
        `deployment "${deployment}" names missing flag "${name}"`,
      );
    }
    Object.assign(locks, flag.lock ?? {});
  }
  return locks;
}

/** Locked leaves as a nested object (the config shape). */
export function expandLocks(locks) {
  const out = {};
  for (const [path, value] of Object.entries(locks)) {
    const parts = path.split(".");
    let cur = out;
    for (const part of parts.slice(0, -1)) {
      cur[part] = cur[part] ?? {};
      cur = cur[part];
    }
    cur[parts[parts.length - 1]] = value;
  }
  return out;
}

/** One locked leaf; undefined when the deployment does not lock it. */
export function lockedValue(path, deployment = DEPLOYMENT) {
  return loadLocks(deployment)[path];
}

// `node locks.mjs server.port` prints a locked value for shell callers.
if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === process.argv[1] &&
  process.argv[2]
) {
  const value = lockedValue(process.argv[2]);
  if (value === undefined) {
    process.stderr.write(`not locked: ${process.argv[2]}\n`);
    process.exit(1);
  }
  process.stdout.write(`${value}\n`);
}
