import { describe, it, expect, afterEach } from "vitest";
import { writeFileSync, existsSync, readFileSync } from "fs";
import { join } from "path";
import {
  writeNewKeyFile,
  getVaultKey,
  clearKeyCache,
  fallbackKeyFilePath,
} from "../../src/auth/vault/key-provider.js";
import { createScratchEnv } from "../helpers/scratch-dir.js";

describe("writeNewKeyFile", () => {
  const scratchEnv = createScratchEnv("lumo-vault-key-");

  afterEach(() => scratchEnv.dispose());

  it("creates a 32-byte key file and getVaultKey can read it", async () => {
    const dir = scratchEnv.dir();
    const keyFilePath = join(dir, "nested", "vault-key");
    const config = {
      keychain: {
        service: "lumo-box-test-no-such-service",
        account: "vault-key",
      },
      keyFilePath,
    };

    const created = writeNewKeyFile(config);
    expect(created).toHaveLength(32);
    expect(readFileSync(keyFilePath)).toHaveLength(32);

    clearKeyCache();
    const loaded = await getVaultKey(config);
    expect(loaded.equals(created)).toBe(true);
  });

  it("falls back to the data dir when the configured path is unwritable", async () => {
    const dir = scratchEnv.dir();
    // A regular file where a parent directory would go makes mkdir fail with
    // ENOTDIR on every platform, mirroring an unwritable Docker secret path.
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "x");
    const config = {
      keychain: {
        service: "lumo-box-test-no-such-service",
        account: "vault-key",
      },
      keyFilePath: join(blocker, "sub", "vault-key"),
    };

    const created = writeNewKeyFile(config);
    expect(created).toHaveLength(32);
    expect(existsSync(fallbackKeyFilePath())).toBe(true);
    expect(readFileSync(fallbackKeyFilePath())).toHaveLength(32);

    clearKeyCache();
    const loaded = await getVaultKey(config);
    expect(loaded.equals(created)).toBe(true);
  });
});
