/**
 * Vault Key Provider
 *
 * Resolves the vault encryption key from secure sources only:
 * 1. OS Keychain (via keytar) - Desktop/interactive use
 * 2. Docker Secret file - Containerized/headless use
 *
 * Environment variables and plain key files are NOT supported
 * to avoid the "key taped to the door" anti-pattern.
 */

import {
  existsSync,
  readFileSync,
  statSync,
  writeFileSync,
  mkdirSync,
} from "fs";
import { dirname } from "path";
import { randomBytes } from "crypto";
import { logger } from "../../app/logger.js";
import { authConfig } from "../../app/config.js";
import { errorMessage } from "../../app/errors.js";

let keytar: typeof import("keytar") | null = null;
async function loadKeytar(): Promise<typeof import("keytar") | null> {
  if (keytar !== null) return keytar;
  try {
    const mod = await import("keytar");
    keytar = (mod as any).default ?? mod;
    return keytar;
  } catch {
    return null;
  }
}

export type KeySource = "keychain" | "file";

/**
 * Assert a candidate vault key is exactly 32 bytes (AES-256). Shared by
 * every key load/store site — keychain reads, key-file decode and the
 * write path all funnel through here.
 */
export function assertKey32(key: Buffer, what = "vault key"): void {
  if (key.length !== 32) {
    throw new Error(
      `Invalid ${what} length: expected 32 bytes, got ${key.length}`,
    );
  }
}

/**
 * Assert a path exists AND is a regular file. `what` names the file in
 * the error ("Vault", "Key file"); `remedy` is the remediation line and
 * defaults to the vault wording. Shared by readVault/writeVault
 * (vault.ts) and the key-file read here.
 */
export function assertRegularFile(
  path: string,
  what: string,
  remedy = `Remove ${path} and try again.`,
): void {
  if (!statSync(path).isFile()) {
    throw new Error(`${what} ${path} is a directory, not a file.\n` + remedy);
  }
}

export interface VaultKeyConfig {
  keychain: {
    service: string;
    account: string;
  };
  keyFilePath: string;
}

function getDefaultKeyConfig(): VaultKeyConfig {
  return {
    keychain: authConfig.vault.keychain,
    keyFilePath: authConfig.vault.keyFilePath,
  };
}

let cachedKey: Buffer | null = null;
let cachedSource: KeySource | null = null;

export async function getVaultKey(
  config: VaultKeyConfig = getDefaultKeyConfig(),
): Promise<Buffer> {
  if (cachedKey) return cachedKey;

  const kt = await loadKeytar();
  if (kt) {
    const legacyService =
      config.keychain.service === "lumo-box" ? "lumo-tamer" : undefined;
    try {
      const password = await kt.getPassword(
        config.keychain.service,
        config.keychain.account,
      );
      if (password) {
        cachedKey = Buffer.from(password, "base64");
        assertKey32(cachedKey);
        cachedSource = "keychain";
        logger.debug({ source: "keychain" }, "Vault key loaded from keychain");
        return cachedKey;
      }
      if (legacyService) {
        const legacy = await kt.getPassword(
          legacyService,
          config.keychain.account,
        );
        if (legacy) {
          cachedKey = Buffer.from(legacy, "base64");
          assertKey32(cachedKey);
          cachedSource = "keychain";
          await kt.setPassword(
            config.keychain.service,
            config.keychain.account,
            cachedKey.toString("base64"),
          );
          await kt
            .deletePassword(legacyService, config.keychain.account)
            .catch(() => {});
          logger.info(
            { from: legacyService, to: config.keychain.service },
            "Vault key migrated to new keychain service name",
          );
          return cachedKey;
        }
      }
    } catch (err) {
      logger.debug({ err }, "Failed to get key from keychain");
    }
  }

  if (existsSync(config.keyFilePath)) {
    assertRegularFile(
      config.keyFilePath,
      "Key file",
      "This usually happens when Docker creates it automatically.\n" +
        "Remove and recreate " +
        config.keyFilePath +
        " to continue (see README.md).",
    );
    try {
      const content = readFileSync(config.keyFilePath);
      // Support both raw binary (32 bytes) and base64 (44 chars)
      if (content.length === 32) {
        cachedKey = content;
      } else {
        cachedKey = Buffer.from(content.toString("utf8").trim(), "base64");
      }
      assertKey32(cachedKey, "key file");
      cachedSource = "file";
      logger.debug(
        { source: "file", path: config.keyFilePath },
        "Vault key loaded from file",
      );
      return cachedKey;
    } catch (err) {
      const reason = errorMessage(err);
      logger.debug({ err }, `Failed to read key file ${config.keyFilePath}`);
      throw new Error(
        `Vault key file ${config.keyFilePath} could not be used: ${reason}`,
      );
    }
  }

  throw new Error(
    "No secure key storage available.\n" +
      "- Desktop: Install system keychain (gnome-keyring, macOS Keychain, Windows Credential Manager)\n" +
      `- Docker: Mount a secret at ${config.keyFilePath}\n` +
      `- Missing key file: Docker automatically created a directory instead. Remove and recreate ${config.keyFilePath}\n` +
      `Solution: rm -rf ${config.keyFilePath}, mkdir -p $(dirname ${config.keyFilePath}), then mount secret or run again`,
  );
}

export async function setVaultKey(
  key: Buffer,
  config: VaultKeyConfig = getDefaultKeyConfig(),
): Promise<void> {
  assertKey32(key);

  const kt = await loadKeytar();
  if (!kt) {
    throw new Error("Keytar not available - cannot store key in keychain");
  }

  await kt.setPassword(
    config.keychain.service,
    config.keychain.account,
    key.toString("base64"),
  );
  cachedKey = key;
  cachedSource = "keychain";
  logger.info(
    { service: config.keychain.service },
    "Vault key stored in keychain",
  );
}

export function generateVaultKey(): Buffer {
  return randomBytes(32);
}

/**
 * Write a new 32-byte key to keyFilePath (0600). Used when there is no
 * keychain and the file is missing — first login / vault reset.
 */
export function writeNewKeyFile(
  config: VaultKeyConfig = getDefaultKeyConfig(),
): Buffer {
  const key = generateVaultKey();
  const dir = dirname(config.keyFilePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(config.keyFilePath, key, { mode: 0o600 });
  cachedKey = key;
  cachedSource = "file";
  logger.warn({ path: config.keyFilePath }, "Created a new vault key file");
  return key;
}

export async function deleteVaultKey(
  config: VaultKeyConfig = getDefaultKeyConfig(),
): Promise<boolean> {
  const kt = await loadKeytar();
  if (!kt) return false;

  try {
    const deleted = await kt.deletePassword(
      config.keychain.service,
      config.keychain.account,
    );
    if (deleted) {
      cachedKey = null;
      cachedSource = null;
      logger.info(
        { service: config.keychain.service },
        "Vault key deleted from keychain",
      );
    }
    return deleted;
  } catch {
    return false;
  }
}

export function getKeySource(): KeySource | null {
  return cachedSource;
}

export async function isKeychainAvailable(): Promise<boolean> {
  const kt = await loadKeytar();
  if (!kt) return false;

  try {
    await kt.getPassword("lumo-box-test", "connectivity-check");
    return true;
  } catch {
    return false;
  }
}

export function isKeyFileAvailable(
  config: VaultKeyConfig = getDefaultKeyConfig(),
): boolean {
  return existsSync(config.keyFilePath);
}

export function clearKeyCache(): void {
  cachedKey = null;
  cachedSource = null;
}

export { getDefaultKeyConfig as defaultKeyConfig };
