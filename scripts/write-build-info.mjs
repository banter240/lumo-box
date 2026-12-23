/* Writes build-info.json (git commit + timestamp) next to package.json.
 * Read at runtime by src/app/version.ts; surfaces in /health and the UI
 * so you can see WHICH build a process runs — a process older than this
 * file predates the deployed dist and needs a restart.
 *
 * Fields:
 *   commit    git HEAD (short) at build time
 *   builtAt   ISO timestamp of this build
 *   dirty     true when the working tree had uncommitted changes
 *   sourceHash  fingerprint of the COMPILED INPUT (src/ + packages/ +
 *              crates/ + configs), independent of git state. Deploy
 *              rsyncs of the source tree ship WITHOUT the .git dir, so
 *              a deployed HEAD goes stale while the code is current —
 *              comparing source hashes shows sync drift that commit
 *              ids alone hide. */
import { execSync } from "child_process";
import fsMod from "fs";
import { writeFileSync } from "fs";
import { createHash } from "crypto";

function shortCommit() {
  try {
    return execSync("git rev-parse --short HEAD", {
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
  } catch {
    return "unknown"; // no git in the build context (tarball, some CI)
  }
}

function isDirty() {
  try {
    // Empty output = clean; anything else = uncommitted changes.
    const out = execSync("git status --porcelain", {
      stdio: ["ignore", "pipe", "ignore"],
    }).toString();
    return out.trim().length > 0;
  } catch {
    return null; // unknown (no git) — omitted downstream
  }
}

/** Deterministic fingerprint over the compiled source: sorted relative
 * paths + sizes + mtimes hashed together. Content-hash over every file
 * would be exact but slow (packages/ webapp); path+size+mtime catches
 * the sync case (rsync copies newer files with fresh mtimes) reliably. */
function sourceHash() {
  const roots = ["src", "packages", "crates", "config.defaults.yaml"];
  const hash = createHash("sha256");
  const { readdirSync, statSync } = fsMod;

  function walk(dir) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const files = [];
    for (const e of entries) {
      if (e.name === "node_modules" || e.name === "dist" || e.name === ".git")
        continue;
      const p = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(p);
      else files.push(p);
    }
    files.sort();
    for (const p of files) {
      try {
        const s = statSync(p);
        hash.update(`${p}:${s.size}:${s.mtimeMs}\n`);
      } catch {
        /* raced a deletion — skip */
      }
    }
  }

  for (const r of roots) {
    try {
      const s = statSync(r);
      hash.update(`${r}:${s.size}:${s.mtimeMs}\n`);
      if (s.isDirectory()) walk(r);
    } catch {
      /* root absent — skip */
    }
  }
  return hash.digest("hex").slice(0, 16);
}

const dirty = isDirty();
const info = {
  commit: shortCommit(),
  builtAt: new Date().toISOString(),
  ...(dirty === null ? {} : { dirty }),
  sourceHash: sourceHash(),
};
writeFileSync(
  new URL("../build-info.json", import.meta.url),
  JSON.stringify(info, null, 2) + "\n",
);
console.log(
  `build-info: ${info.commit}${dirty ? " (dirty)" : ""} @ ${info.builtAt} source=${info.sourceHash}`,
);
