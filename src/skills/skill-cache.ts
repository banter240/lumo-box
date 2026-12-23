/**
 * Skill cache: disposable plaintext runtime copies of encrypted skill
 * bundles, executed through the bash connector's approval gate.
 *
 * Derivative of ProtonLumo/lumo-desktop src-tauri/src/skills.rs (GPL-3.0,
 * © Proton / ProtonLumo contributors), ported to TypeScript for the lumo_box
 * connector registry. Same invariants, same limits, same attack-surface
 * boundaries; upstream changes land as patches to this file.
 *
 * Differences from upstream (documented, intentional):
 * - Execution dispatches to the BashConnector with a literal argv
 *   (`bash__script` mode) instead of the Rust registry's script envelope.
 * - Account binding uses the proxied app's account identity (single user).
 */

import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  open,
  readFile as readFileFn,
  rename,
  rm,
  stat,
  realpath,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { decodeFiles, validatePath, type CacheFile } from "./skill-validate.js";

export { validatePath, type CacheFile } from "./skill-validate.js";

const MAX_ID_LEN = 128;
const MAX_ARGS = 256;
const MAX_ARG_BYTES = 128 * 1024;
/** read_skill_file content cap (lumo-box bound; upstream reads via the UI). */
const MAX_READ_FILE_BYTES = 512 * 1024;

export interface CacheEntry {
  skillId: string;
  revision: string;
}

export interface RetainedSkill {
  skillId: string;
}

export interface ScriptRequest {
  skillId: string;
  revision: string;
  skillPath: string;
  scriptPath: string;
  args: string[];
}

/** Literal argv for the bash connector's script mode. */
export interface ScriptInput {
  program: string;
  args: string[];
}

const digest = (bytes: Buffer | string): string =>
  createHash("sha256").update(bytes).digest("hex");

const INTERPRETERS: Record<string, string> = {
  py: process.platform === "win32" ? "python" : "python3",
  js: "node",
  mjs: "node",
  cjs: "node",
  sh: "sh",
  bash: "bash",
  zsh: "zsh",
  rb: "ruby",
  pl: "perl",
  ps1: "pwsh",
};

/**
 * Plaintext bundle holder. In-flight executions (including approval waits)
 * hold references; a retired bundle (replacement/GC) removes its files only
 * after the last reference drops, so running scripts never lose ground under
 * their feet. refs reaching zero alone removes nothing.
 */
class BundleLease {
  private refs = 0;
  private retired = false;

  constructor(
    readonly revision: string,
    readonly path: string,
  ) {}

  acquire(): void {
    if (this.retired) throw new Error("Skill bundle is unavailable");
    this.refs++;
  }

  release(): void {
    this.refs = Math.max(0, this.refs - 1);
    if (this.retired && this.refs === 0) {
      // Only the bundle path itself; the account dir is wiped wholesale
      // on account change (activate) and never per-bundle (upstream
      // remove_bundle semantics).
      void rm(this.path, { recursive: true, force: true }).catch(() => {});
    }
  }

  retire(): void {
    this.retired = true;
  }
}

/**
 * Per-account skill cache. `activate(null)` on sign-out clears everything
 * (upstream invariant: sign-out cannot be followed by an old request
 * recreating plaintext files).
 */
export class SkillCache {
  private account: string | null = null;
  private available = false;
  private readonly bundles = new Map<string, BundleLease>();

  constructor(private readonly root: string) {
    this.available = true;
  }

  /** Bind to an account; a change clears the cache. `available` flips back
   * once the runtime root is gone (or never existed) — synchronously when
   * there is nothing to remove, so a fresh sign-in has no async gap. */
  activate(account: string | null): void {
    if (this.account === account) return;
    this.available = false;
    for (const lease of this.bundles.values()) {
      lease.retire();
    }
    this.bundles.clear();
    if (existsSync(this.root)) {
      void rm(this.root, { recursive: true, force: true })
        .then(() => (this.available = true))
        .catch(() => (this.available = false));
    } else {
      this.available = true;
    }
    this.account = account;
  }

  private authorize(account: string): void {
    if (!this.available) {
      throw new Error("Skill runtime cache is unavailable");
    }
    if (this.account !== account) {
      throw new Error("Skill cache account does not match the active account");
    }
  }

  /**
   * Materialize a bundle from base64 files. The client-supplied content
   * revision decides idempotency — local files are not a sync input.
   */
  async materialize(
    account: string,
    entry: CacheEntry,
    files: CacheFile[],
  ): Promise<void> {
    if (
      entry.skillId.length === 0 ||
      entry.skillId.length > MAX_ID_LEN ||
      entry.revision.length > MAX_ID_LEN
    ) {
      throw new Error("Invalid skill cache entry");
    }
    this.authorize(account);
    if (this.bundles.get(entry.skillId)?.revision === entry.revision) {
      return;
    }
    const decoded = decodeFiles(files);
    const accountDir = path.join(this.root, digest(account));
    await mkdir(accountDir, { recursive: true, mode: 0o700 });
    const staging = path.join(accountDir, `staging-${randomUUID()}`);
    await mkdir(staging, { mode: 0o700 });
    try {
      for (const [name, data] of decoded) {
        const file = path.join(staging, name);
        await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        // create_new also catches filesystem aliases (Unicode normalization)
        // not detectable by comparing path strings.
        const handle = await open(file, "wx", 0o600);
        try {
          await handle.writeFile(data);
        } finally {
          await handle.close();
        }
      }
      const bundlePath = path.join(
        accountDir,
        `${digest(entry.skillId)}-${randomUUID()}`,
      );
      await rename(staging, bundlePath);
      // Replace any prior revision; its files are removed once in-flight
      // executions release their leases.
      const old = this.bundles.get(entry.skillId);
      if (old && old.revision !== entry.revision) old.retire();
      this.bundles.set(
        entry.skillId,
        new BundleLease(entry.revision, bundlePath),
      );
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  /**
   * Validate the request and produce the literal argv. Throws unless the
   * bundle exists, the revision matches, and the script resolves inside
   * the bundle root.
   */
  async scriptInput(
    account: string,
    request: ScriptRequest,
  ): Promise<{ input: ScriptInput; release: () => void }> {
    this.authorize(account);
    const lease = this.bundles.get(request.skillId);
    if (!lease) throw new Error("Skill bundle is not synced");
    if (lease.revision !== request.revision) {
      throw new Error("Skill revision changed; retry execution");
    }
    validatePath(request.scriptPath);
    if (request.skillPath.length > 0) {
      validatePath(request.skillPath);
    }
    if (
      request.args.length > MAX_ARGS ||
      request.args.some(
        (arg) => arg.length > MAX_ARG_BYTES || arg.includes("\0"),
      )
    ) {
      throw new Error("Invalid script arguments");
    }
    lease.acquire();
    try {
      const root = await realpath(lease.path);
      const script = await realpath(path.join(lease.path, request.scriptPath));
      if (!script.startsWith(root + path.sep) && script !== root) {
        throw new Error("Invalid bundled script");
      }
      const st = await stat(script);
      if (!st.isFile()) throw new Error("Invalid bundled script");
      const ext = path.extname(script).slice(1).toLowerCase();
      const program = INTERPRETERS[ext];
      if (!program) throw new Error("Unsupported script interpreter");
      const skillRoot = path.join(root, request.skillPath);
      const replace = (value: string): string =>
        value
          .replaceAll("${CLAUDE_PLUGIN_ROOT}", root)
          .replaceAll("${CLAUDE_SKILL_DIR}", skillRoot);
      const args = [script, ...request.args.map(replace)];
      return { input: { program, args }, release: () => lease.release() };
    } catch (error) {
      lease.release();
      throw error;
    }
  }

  /**
   * Read one bundled file (read_skill_file path). Same validation and
   * lease discipline as scriptInput, minus the interpreter check;
   * content is size-capped so a pathological bundle cannot flood the
   * model context.
   */
  async readFile(
    account: string,
    request: { skillId: string; revision: string; path: string },
  ): Promise<string> {
    this.authorize(account);
    const lease = this.bundles.get(request.skillId);
    if (!lease) throw new Error("Skill bundle is not synced");
    if (lease.revision !== request.revision) {
      throw new Error("Skill revision changed; retry execution");
    }
    validatePath(request.path);
    lease.acquire();
    try {
      const root = await realpath(lease.path);
      const file = await realpath(path.join(lease.path, request.path));
      if (!file.startsWith(root + path.sep)) {
        throw new Error("Invalid bundled file");
      }
      const st = await stat(file);
      if (!st.isFile()) throw new Error("Invalid bundled file");
      const data = await readFileFn(file);
      if (data.byteLength > MAX_READ_FILE_BYTES) {
        return data.subarray(0, MAX_READ_FILE_BYTES).toString("utf8") + "\n[truncated]";
      }
      return data.toString("utf8");
    } finally {
      lease.release();
    }
  }

  /** GC: drop every bundle not in the retained set. */
  retain(account: string, entries: RetainedSkill[]): void {
    this.authorize(account);
    const live = new Set(entries.map((entry) => entry.skillId));
    for (const [id, lease] of this.bundles) {
      if (!live.has(id)) {
        this.bundles.delete(id);
        lease.retire();
        lease.release();
      }
    }
  }
}
