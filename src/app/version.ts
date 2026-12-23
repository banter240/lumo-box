import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const here = dirname(fileURLToPath(import.meta.url));

function walkUp(maxSteps: number, probe: (dir: string) => unknown): unknown {
  let dir = here;
  for (let i = 0; i < maxSteps; i++) {
    const hit = probe(dir);
    if (hit != null) return hit;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function findVersion(): string {
  const found = walkUp(6, (dir) => {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      if (pkg.name === "lumo-box") return pkg.version as string;
    } catch {
      /* try next */
    }
    return null;
  });
  return (found as string) ?? "unknown";
}

export interface BuildInfo {
  commit: string;
  builtAt: string;
  /** True when the work tree had uncommitted changes at build time. */
  dirty?: boolean;
  /** Fingerprint over the compiled source (src/, packages/, crates/,
   * config.defaults.yaml) — survives the box→production rsync that
   * leaves .git stale. Compare across deployments to see sync drift. */
  sourceHash?: string;
}

function findBuildInfo(): BuildInfo | null {
  const found = walkUp(6, (dir) => {
    try {
      const info = JSON.parse(
        readFileSync(join(dir, "build-info.json"), "utf8"),
      );
      if (
        typeof info?.commit === "string" &&
        typeof info?.builtAt === "string"
      ) {
        return {
          commit: info.commit,
          builtAt: info.builtAt,
          ...(typeof info?.dirty === "boolean" ? { dirty: info.dirty } : {}),
          ...(typeof info?.sourceHash === "string"
            ? { sourceHash: info.sourceHash }
            : {}),
        };
      }
    } catch {
      /* try next */
    }
    return null;
  });
  return found as BuildInfo | null;
}

export const VERSION = findVersion();
const BUILD_INFO = findBuildInfo();
export const BUILD_COMMIT = BUILD_INFO?.commit ?? "unknown";
/** ISO timestamp of the last `npm run build`; null when no build-info.json exists. */
export const BUILD_AT = BUILD_INFO?.builtAt ?? null;
/** True when the work tree was dirty at build time; null when unknown. */
export const BUILD_DIRTY: boolean | null = BUILD_INFO?.dirty ?? null;
/** Source fingerprint at build time (survives the production rsync). */
export const BUILD_SOURCE_HASH: string | null = BUILD_INFO?.sourceHash ?? null;

/** True when dist was rebuilt after this process started (restart to serve it). */
export function isBuildNewerThanProcess(): boolean {
  if (!BUILD_AT) return false;
  const startedAt = Date.now() - Math.round(process.uptime() * 1000);
  return new Date(BUILD_AT).getTime() > startedAt;
}
