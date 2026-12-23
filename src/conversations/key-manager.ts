/**
 * Key Manager for conversation persistence
 *
 * Handles:
 * - Master key decryption using PGP private keys
 * - Space key management (wrapping/unwrapping)
 * - Data encryption key derivation
 *
 * Key hierarchy:
 * User PGP Key -> Master Key -> Space Key -> Data Encryption Key -> Content
 */

import { CryptoProxy, type PrivateKey } from "@proton/crypto";
import {
  importKey,
  importWrappingKey,
  unwrapKey,
  generateKey,
  exportKey,
} from "@proton/crypto/lib/subtle/aesGcm";
import { logger } from "../app/logger.js";
import {
  base64ToBytes,
  bytesToBase64,
} from "../shims/uint8array-base64-polyfill.js";
import type { SpaceId } from "./types.js";
import type { ProtonApi } from "../lumo-client/types.js";
import { errorMessage } from "../app/errors.js";

// Unused legacy key-derivation constants removed: the divergent
// salt/info pair ('lumo-space'/'data-enc') below never matched upstream
// (upstream uses the SPACE_KEY_DERIVATION_SALT salt + 'dek.space.lumo'
// context, see src/proton/kdf-domains.ts), and getDataEncryptionKey() had
// no callers. Real DEK derivation lives in space-manager.ts and the
// vendored @lumo/crypto deriveDataEncryptionKey.
function bestMasterKey<K extends { IsLatest: boolean; Version: number }>(
  keys: K[],
): K {
  return keys.reduce((best, current) => {
    if (!best) return current;
    if (current.IsLatest && !best.IsLatest) return current;
    if (current.Version > best.Version) return current;
    return best;
  });
}
interface MasterKeyResponse {
  Eligibility: number;
  MasterKeys: Array<{
    ID: string;
    IsLatest: boolean;
    Version: number;
    CreateTime: number;
    MasterKey: string;
  }>;
}
interface UserResponse {
  User: {
    ID: string;
    Name: string;
    Keys: Array<{
      ID: string;
      PrivateKey: string;
      Primary: 1 | 0;
      Active: 1 | 0;
      Fingerprint: string;
      Version: number;
    }>;
  };
}

// Cached user key structure (from token extraction)
export interface CachedUserKey {
  ID: string;
  PrivateKey: string;
  Primary: number;
  Active: number;
}

// Cached master key structure (from token extraction)
export interface CachedMasterKey {
  ID: string;
  MasterKey: string;
  IsLatest: boolean;
  Version: number;
}

export interface KeyManagerConfig {
  protonApi: ProtonApi;
  // Cached user keys from token extraction (bypasses core/v4/users scope issue)
  cachedUserKeys?: CachedUserKey[];
  // Cached master keys from token extraction (bypasses lumo/v1/masterkeys scope issue)
  cachedMasterKeys?: CachedMasterKey[];
}
export class KeyManager {
  private protonApi: ProtonApi;
  private cachedUserKeys?: CachedUserKey[];
  private cachedMasterKeys?: CachedMasterKey[];
  private masterKey?: CryptoKey;
  private masterKeyBytes?: Uint8Array;
  private spaceKeys = new Map<SpaceId, CryptoKey>();
  private initialized = false;

  constructor(config: KeyManagerConfig) {
    this.protonApi = config.protonApi;
    this.cachedUserKeys = config.cachedUserKeys;
    this.cachedMasterKeys = config.cachedMasterKeys;
  }
  async initialize(keyPassword: string): Promise<void> {
    if (this.initialized) {
      logger.warn("KeyManager already initialized");
      return;
    }

    try {
      let userKeys: Array<{
        ID: string;
        PrivateKey: string;
        Primary: number;
        Active: number;
      }>;

      if (this.cachedUserKeys && this.cachedUserKeys.length > 0) {
        logger.info(
          { count: this.cachedUserKeys.length },
          "Using cached user keys",
        );
        userKeys = this.cachedUserKeys;
      } else {
        logger.info("Fetching user info from API...");
        const userResponse = (await this.protonApi({
          url: "core/v4/users",
          method: "get",
        })) as UserResponse;

        userKeys = userResponse.User?.Keys ?? [];
        if (userKeys.length === 0) {
          throw new Error("No user keys found");
        }
        logger.info({ count: userKeys.length }, "Found user keys from API");
      }

      const decryptedKeys: PrivateKey[] = [];
      for (const key of userKeys) {
        if (!key.Active) continue;

        try {
          const privateKey = await CryptoProxy.importPrivateKey({
            armoredKey: key.PrivateKey,
            passphrase: keyPassword,
          });
          decryptedKeys.push(privateKey);
          logger.debug(
            { keyId: key.ID, primary: key.Primary },
            "Decrypted user key",
          );
        } catch (error) {
          logger.warn({ keyId: key.ID, error }, "Failed to decrypt user key");
        }
      }

      if (decryptedKeys.length === 0) {
        throw new Error("Failed to decrypt any user keys");
      }

      logger.info({ count: decryptedKeys.length }, "Decrypted user keys");

      let masterKeyEntry: {
        ID: string;
        MasterKey: string;
        IsLatest: boolean;
        Version: number;
      };

      if (this.cachedMasterKeys && this.cachedMasterKeys.length > 0) {
        logger.info(
          { count: this.cachedMasterKeys.length },
          "Using cached master keys",
        );
        masterKeyEntry = bestMasterKey(this.cachedMasterKeys);
      } else {
        logger.info("Fetching master key from API...");
        const masterKeyResponse = (await this.protonApi({
          url: "lumo/v1/masterkeys",
          method: "get",
        })) as MasterKeyResponse;

        if (!masterKeyResponse.MasterKeys?.length) {
          throw new Error("No master keys found");
        }

        masterKeyEntry = bestMasterKey(masterKeyResponse.MasterKeys);
      }

      logger.info(
        {
          keyId: masterKeyEntry.ID,
          version: masterKeyEntry.Version,
          isLatest: masterKeyEntry.IsLatest,
        },
        "Found master key",
      );

      const decryptedMasterKeyBytes = await this.decryptMasterKey(
        masterKeyEntry.MasterKey,
        decryptedKeys,
      );

      this.masterKeyBytes = decryptedMasterKeyBytes;

      this.masterKey = await importWrappingKey(decryptedMasterKeyBytes);
      this.initialized = true;

      logger.info("KeyManager initialized successfully");
    } catch (error) {
      const message = errorMessage(error);
      const errorStack = error instanceof Error ? error.stack : undefined;
      logger.error(
        { errorMessage: message, errorStack },
        "Failed to initialize KeyManager",
      );
      throw error;
    }
  }
  isInitialized(): boolean {
    return this.initialized;
  }
  getMasterKeyBase64(): string {
    if (!this.masterKeyBytes) {
      throw new Error("KeyManager not initialized");
    }
    return bytesToBase64(this.masterKeyBytes);
  }
  async getSpaceKey(spaceId: SpaceId, wrappedKey?: string): Promise<CryptoKey> {
    if (!this.masterKey) {
      throw new Error("KeyManager not initialized");
    }

    let spaceKey = this.spaceKeys.get(spaceId);
    if (spaceKey) {
      return spaceKey;
    }

    if (wrappedKey) {
      const wrappedBytes = base64ToBytes(wrappedKey);
      spaceKey = await unwrapKey(wrappedBytes, this.masterKey, {
        extractable: true,
      });
      logger.debug({ spaceId }, "Unwrapped space key");
    } else {
      const keyBytes = generateKey();
      spaceKey = await importKey(keyBytes, { extractable: true });
      logger.debug({ spaceId }, "Generated new space key");
    }

    this.spaceKeys.set(spaceId, spaceKey);
    return spaceKey;
  }
  async wrapSpaceKey(spaceId: SpaceId): Promise<string> {
    if (!this.masterKey) {
      throw new Error("KeyManager not initialized");
    }

    const spaceKey = this.spaceKeys.get(spaceId);
    if (!spaceKey) {
      throw new Error(`Space key not found: ${spaceId}`);
    }

    const wrapped = await crypto.subtle.wrapKey(
      "raw",
      spaceKey,
      this.masterKey,
      "AES-KW",
    );

    return bytesToBase64(new Uint8Array(wrapped));
  }
  private async decryptMasterKey(
    encryptedMasterKey: string,
    decryptionKeys: PrivateKey[],
  ): Promise<Uint8Array<ArrayBuffer>> {
    // Base64-encoded binary PGP message, not armored text (lumoBootstrap.ts:39).
    const binaryMessage = base64ToBytes(encryptedMasterKey);
    logger.debug(
      {
        encryptedMasterKeyLength: encryptedMasterKey.length,
        encryptedMasterKeyStart: encryptedMasterKey.slice(0, 100),
        encryptedMasterKeyEnd: encryptedMasterKey.slice(-50),
      },
      "Decrypting master key",
    );

    const decrypted = await CryptoProxy.decryptMessage({
      binaryMessage,
      decryptionKeys,
      format: "binary",
    });

    return decrypted.data as Uint8Array<ArrayBuffer>;
  }
}

// Singleton instance
let keyManagerInstance: KeyManager | null = null;

export function getKeyManager(config?: KeyManagerConfig): KeyManager {
  if (!keyManagerInstance && config) {
    keyManagerInstance = new KeyManager(config);
  }
  if (!keyManagerInstance) {
    throw new Error("KeyManager not initialized - call with config first");
  }
  return keyManagerInstance;
}

export function resetKeyManager(): void {
  keyManagerInstance = null;
}
