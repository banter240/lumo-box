/**
 * Encrypted Vault for Auth Tokens
 *
 * Stores authentication tokens encrypted with AES-256-GCM.
 * Key is retrieved from secure sources via key-provider.
 *
 * File format: [12-byte nonce][ciphertext][16-byte auth tag]
 *
 * Inspired by proton-bridge vault implementation.
 */

import {
  existsSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  mkdirSync,
  renameSync,
  realpathSync,
} from "fs";
import { createCipheriv, createDecipheriv, randomBytes } from "crypto";
import { dirname } from "path";
import { logger } from "../../app/logger.js";
import { authConfig } from "../../app/config.js";
import { resolveDataPath } from "../../app/paths.js";
import {
  getVaultKey,
  setVaultKey,
  generateVaultKey,
  writeNewKeyFile,
  isKeychainAvailable,
  isKeyFileAvailable,
  defaultKeyConfig,
  assertRegularFile,
  type VaultKeyConfig,
} from "./key-provider.js";
import type { StoredTokens } from "../types.js";
import { errorMessage } from "../../app/errors.js";

const ALGORITHM = "aes-256-gcm";
const NONCE_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

export interface VaultConfig {
  path: string;
  keyConfig: VaultKeyConfig;
}

export function configuredVault(): {
  vaultPath: string;
  keyConfig: VaultKeyConfig;
} {
  return {
    vaultPath: resolveDataPath(authConfig.vault.path),
    keyConfig: defaultKeyConfig(),
  };
}

function encrypt(plaintext: Buffer, key: Buffer): Buffer {
  const nonce = randomBytes(NONCE_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, nonce);

  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return Buffer.concat([nonce, encrypted, authTag]);
}

function decrypt(ciphertext: Buffer, key: Buffer): Buffer {
  if (ciphertext.length < NONCE_LENGTH + AUTH_TAG_LENGTH) {
    throw new Error("Invalid vault file: too short");
  }

  const nonce = ciphertext.subarray(0, NONCE_LENGTH);
  const authTag = ciphertext.subarray(-AUTH_TAG_LENGTH);
  const encrypted = ciphertext.subarray(NONCE_LENGTH, -AUTH_TAG_LENGTH);

  const decipher = createDecipheriv(ALGORITHM, key, nonce);
  decipher.setAuthTag(authTag);

  return Buffer.concat([decipher.update(encrypted), decipher.final()]);
}

export async function readVault(
  vaultPath: string,
  keyConfig?: VaultKeyConfig,
): Promise<StoredTokens> {
  if (!existsSync(vaultPath)) {
    throw new Error(`Vault not found: ${vaultPath}`);
  }

  assertRegularFile(vaultPath, "Vault");

  const key = await getVaultKey(keyConfig);
  const ciphertext = readFileSync(vaultPath);

  try {
    const plaintext = decrypt(ciphertext, key);
    const tokens = JSON.parse(plaintext.toString("utf8")) as StoredTokens;
    logger.debug({ vaultPath }, "Tokens loaded from vault");
    return tokens;
  } catch (err) {
    if (err instanceof Error && err.message.includes("Unsupported state")) {
      throw new Error("Failed to decrypt vault: wrong key or corrupted file");
    }
    throw err;
  }
}

export async function writeVault(
  vaultPath: string,
  tokens: StoredTokens,
  keyConfig?: VaultKeyConfig,
): Promise<void> {
  let key: Buffer;
  try {
    key = await getVaultKey(keyConfig);
  } catch {
    key = await ensureVaultKey(keyConfig);
  }

  const plaintext = Buffer.from(JSON.stringify(tokens, null, 2), "utf8");
  const ciphertext = encrypt(plaintext, key);

  const dir = dirname(vaultPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  if (existsSync(vaultPath)) {
    assertRegularFile(vaultPath, "Vault");
  }

  // Atomic write: write to temp file, then rename. This block is NOT
  // shared with app/json-file.ts writeJsonFileAtomic: the vault is
  // binary (encrypted), needs symlink resolution (see below) and a
  // 0600 mode, so folding it into the JSON helper would cost more
  // parameters than the duplication it removes.
  //
  // Resolve symlinks first — renaming over a symlink would replace the
  // link with a real file, silently breaking shared-vault setups
  // (slots linking to one master vault).
  let targetPath = vaultPath;
  try {
    if (existsSync(vaultPath)) targetPath = realpathSync(vaultPath);
  } catch {
    // Broken link or unreadable target: write over the link itself, same as before.
  }

  const tempPath = `${targetPath}.tmp`;
  writeFileSync(tempPath, ciphertext, { mode: 0o600 });

  renameSync(tempPath, targetPath);

  logger.debug({ vaultPath: targetPath }, "Tokens written to vault");
}

export async function deleteVault(vaultPath: string): Promise<void> {
  if (existsSync(vaultPath)) {
    unlinkSync(vaultPath);
    logger.info({ vaultPath }, "Vault deleted");
  }
}

export async function ensureVaultKey(
  keyConfig?: VaultKeyConfig,
): Promise<Buffer> {
  try {
    return await getVaultKey(keyConfig);
  } catch (err) {
    // Key file exists but is unreadable or malformed: pass the real
    // error through — masking it as "invalid" hides permission and
    // mount problems behind a misleading regenerate hint.
    if (isKeyFileAvailable(keyConfig)) {
      const reason = errorMessage(err);
      throw new Error(`Vault key file could not be used: ${reason}`);
    }
    // No key material anywhere yet — fall through to generation below.
  }

  if (await isKeychainAvailable()) {
    const key = generateVaultKey();
    await setVaultKey(key, keyConfig);
    logger.info("Generated new vault key and stored in keychain");
    return key;
  }

  try {
    return writeNewKeyFile(keyConfig);
  } catch (err) {
    const reason = errorMessage(err);
    throw new Error(
      `Cannot generate vault key: no keychain, and could not write ${keyConfig?.keyFilePath ?? "key file"} (${reason}).\n` +
        "- Desktop: Install system keychain (gnome-keyring, macOS Keychain, Windows Credential Manager)\n" +
        "- Docker: Mount a 32-byte secret at auth.vault.keyFilePath (see docker-compose.yml)",
    );
  }
}

export async function decryptVaultToJson(
  vaultPath: string,
  keyConfig?: VaultKeyConfig,
): Promise<string> {
  const tokens = await readVault(vaultPath, keyConfig);
  return JSON.stringify(tokens, null, 2);
}

export function isEncryptedVault(filePath: string): boolean {
  if (!existsSync(filePath)) return false;

  const content = readFileSync(filePath);

  return content.length > 0 && content[0] !== 0x7b;
}
