/**
 * Tolerant JSON file IO: readers fall back to empty state so a corrupt or
 * missing file degrades instead of crashing the server; writers are
 * atomic (tmp file + rename) so a crash mid-write never truncates a
 * store file.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname } from "path";

export function readJsonFile<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

/**
 * Atomic JSON write: tmp file + rename. Optional file mode (e.g. 0o600)
 * applied to the tmp file before the rename, so the final file keeps it.
 */
export function writeJsonFileAtomic(
  path: string,
  data: unknown,
  mode?: number,
): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), mode ? { mode } : {});
  renameSync(tmp, path);
}
