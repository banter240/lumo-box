/**
 * Scratch data-dir helper for tests (SSOT).
 *
 * Eight suites hand-rolled the same mkdtemp → push → setDataDir →
 * afterEach clearKeyCache + rmSync block plus a keyConfigFor() builder.
 * This module owns that lifecycle:
 *
 *   const scratch = createScratchEnv("lumo-accounts-");
 *   afterEach(() => scratch.dispose());
 *
 * dispose() clears the key cache BEFORE removing the dirs (the order
 * matters: a cached key file handle would otherwise outlive the tmpdir).
 */
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { clearKeyCache } from "../../src/auth/vault/key-provider.js";
import { setDataDir } from "../../src/app/paths.js";

export interface ScratchKeyConfig {
  keychain: { service: string; account: string };
  keyFilePath: string;
}

export interface ScratchEnv {
  /** Create a fresh data dir (mkdtemp + setDataDir) and return its path. */
  dir(prefix?: string): string;
  /** Last created dir (for path helpers like sessionsDir()). */
  last(): string;
  /** keyConfigFor(dir): a scratch vault key config (no real keychain). */
  keyConfigFor(dir: string): ScratchKeyConfig;
  /** clearKeyCache() then remove every dir created by this env. */
  dispose(): void;
}

export function createScratchEnv(prefix: string): ScratchEnv {
  const dirs: string[] = [];
  const env: ScratchEnv = {
    dir(p = prefix): string {
      const d = mkdtempSync(join(tmpdir(), p));
      dirs.push(d);
      setDataDir(d);
      return d;
    },
    last(): string {
      return dirs[dirs.length - 1];
    },
    keyConfigFor(dir: string): ScratchKeyConfig {
      const keyFile = join(dir, "vault-key");
      mkdirSync(dir, { recursive: true });
      writeFileSync(keyFile, Buffer.alloc(32, 1), { mode: 0o600 });
      return {
        keychain: { service: "lumo-box-test-no-such-service", account: "vault-key" },
        keyFilePath: keyFile,
      };
    },
    dispose(): void {
      clearKeyCache();
      for (const d of dirs.splice(0)) {
        rmSync(d, { recursive: true, force: true });
      }
    },
  };
  return env;
}
