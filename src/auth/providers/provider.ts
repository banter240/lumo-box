/**
 * AuthProvider - Unified auth provider for all methods
 *
 * Provides:
 * - Static factory: create() - Load tokens, return appropriate provider
 * - getStatus() - Status reporting
 * - isValid() - Token validity checking
 * - supportsPersistence() - Data-driven persistence capability
 * - Token getters (uid, accessToken, keyPassword, cached keys)
 * - API creation
 * - Token vault I/O (AES-256-GCM encrypted)
 * - Token refresh (BrowserAuthProvider overrides for cookie-based refresh)
 */

import { existsSync } from "fs";
import { logger } from "../../app/logger.js";
import { getConversationsConfig } from "../../app/config.js";
import { createProtonApi } from "../api-factory.js";
import { refreshStoredTokens, canRefreshWithToken } from "../token-refresh.js";
import { readVault, writeVault, configuredVault } from "../vault/index.js";
import type { VaultKeyConfig } from "../vault/index.js";
import { hasProtonSyncKeys } from "../sync-capability.js";
import { identityOf, sanitizeUserKeys } from "../user-key-health.js";
import type {
  IAuthProvider,
  AuthProviderStatus,
  AuthMethod,
  StoredTokens,
  ProtonApi,
  CachedUserKey,
  CachedMasterKey,
} from "../types.js";

export interface ProviderConfig {
  vaultPath: string;
  keyConfig: VaultKeyConfig;
}

export interface CreateProviderOptions {
  /** Explicit vault path (multi-account: the active account's slot). */
  vaultPath?: string;
  /** Pre-loaded tokens; skips reading the vault file. */
  tokens?: StoredTokens;
}

/**
 * Get provider config from authConfig.
 */
export function getProviderConfig(): ProviderConfig {
  return configuredVault();
}

export class AuthProvider implements IAuthProvider {
  readonly method: AuthMethod;
  protected tokens: StoredTokens;
  protected config: ProviderConfig;

  /**
   * Create an auth provider by loading tokens from vault.
   * Single implementation: tokens come from the vault regardless of how.
   * With options, the vault path (and optionally pre-loaded tokens) are
   * caller-supplied — multi-account boot constructs the provider from
   * the active account's slot. Without options, behavior is identical
   * to the legacy single vault.
   */
  static async create(options?: CreateProviderOptions): Promise<AuthProvider> {
    const config = options?.vaultPath
      ? {
          vaultPath: options.vaultPath,
          keyConfig: getProviderConfig().keyConfig,
        }
      : getProviderConfig();

    let tokens = options?.tokens;
    if (!tokens) {
      if (!existsSync(config.vaultPath)) {
        throw new Error(
          `Vault not found: ${config.vaultPath}\n` + "Run: lumo_box auth",
        );
      }

      tokens = await readVault(config.vaultPath, config.keyConfig);
    }

    if (!tokens.uid || !tokens.accessToken) {
      throw new Error(
        "Token file missing uid or accessToken.\n" + "Run: lumo_box auth",
      );
    }

    await AuthProvider.sanitizeVault(tokens, config);

    const provider = new AuthProvider(tokens, config);

    await provider.refreshIfNeeded();

    logger.debug(
      {
        method: provider.method,
        uid: tokens.uid.slice(0, 8) + "...",
        extractedAt: tokens.extractedAt,
        expiresAt: tokens.expiresAt || "unavailable",
        hasKeyPassword: !!tokens.keyPassword,
        hasUserKeys: tokens.userKeys?.length ?? 0,
        hasMasterKeys: tokens.masterKeys?.length ?? 0,
      },
      "Auth tokens loaded",
    );

    return provider;
  }

  static async createFromTokens(
    tokens: StoredTokens,
    vaultPath: string,
  ): Promise<AuthProvider> {
    const config = {
      vaultPath,
      keyConfig: getProviderConfig().keyConfig,
    };
    await AuthProvider.sanitizeVault(tokens, config);
    const provider = new AuthProvider(tokens, config);
    await provider.refreshIfNeeded();
    return provider;
  }

  /** Persist the pin + key cleanup once so later boots skip decrypt
   * attempts on keys that can never work. */
  private static async sanitizeVault(
    tokens: StoredTokens,
    config: ProviderConfig,
  ): Promise<void> {
    const sanitized = await sanitizeUserKeys(tokens);
    if (!sanitized.changed) return;
    await writeVault(config.vaultPath, tokens, config.keyConfig);
    logger.info(
      { dropped: sanitized.dropped, identityId: tokens.identityId },
      "Vault user keys sanitized",
    );
  }

  constructor(tokens: StoredTokens, config: ProviderConfig) {
    this.tokens = tokens;
    this.method = tokens.method || "login"; // Legacy vaults pre-date rclone
    this.config = config;
  }

  getStatus(): AuthProviderStatus {
    const status: AuthProviderStatus = {
      method: this.method,
      source: this.config.vaultPath,
      valid: false,
      details: {},
      warnings: [],
    };

    status.details.uid = this.tokens.uid.slice(0, 12) + "...";
    status.details.extractedAt = this.tokens.extractedAt;
    status.details.hasKeyPassword = !!this.tokens.keyPassword;

    if (this.tokens.expiresAt) {
      const expiresAt = new Date(this.tokens.expiresAt);
      const now = new Date();
      const hoursRemaining =
        (expiresAt.getTime() - now.getTime()) / (1000 * 60 * 60);

      if (hoursRemaining <= 0) {
        status.warnings.push("Tokens have expired");
        status.warnings.push("Run: lumo_box auth");
      } else if (hoursRemaining < 1) {
        status.warnings.push(
          `Tokens expire in ${Math.round(hoursRemaining * 60)} minutes`,
        );
        status.valid = true;
      } else {
        status.details.expiresIn = `${hoursRemaining.toFixed(1)} hours`;
        status.valid = true;
      }
    } else {
      status.details.expiresAt = "unknown";
      status.valid = true;
    }

    const syncEnabled = getConversationsConfig().enableSync;
    if (!this.tokens.keyPassword && syncEnabled) {
      status.warnings.push(
        "keyPassword missing - conversation persistence disabled",
      );
    }

    const userKey = this.tokens.userKeys?.[0];
    if (userKey) {
      status.details.encryptionKeys = userKey.isLocalOnly
        ? "local-only"
        : "proton";
      if (userKey.createdAt) {
        status.details.keysCreatedAt = userKey.createdAt;
      }
    }

    return status;
  }

  isValid(): boolean {
    if (!this.tokens.uid || !this.tokens.accessToken) return false;
    return !this.isExpired();
  }

  protected isExpired(): boolean {
    if (!this.tokens.expiresAt) return false;
    return new Date(this.tokens.expiresAt) <= new Date();
  }

  protected async refreshIfNeeded(): Promise<void> {
    if (!this.tokens.expiresAt) return;

    if (new Date(this.tokens.expiresAt) <= new Date()) {
      logger.info(
        { method: this.method },
        "Access token expired, refreshing...",
      );
      await this.refresh();
    }
  }

  async refresh(): Promise<void> {
    // Another rotation (inactive-account refresh, pooled session, re-login)
    // may have replaced the pair in the vault since this provider was
    // constructed. Refreshing with our superseded refresh token is what
    // Proton answers with 10013; adopt the vault's pair instead.
    const onDisk = await readVault(
      this.config.vaultPath,
      this.config.keyConfig,
    ).catch(() => null);
    if (onDisk?.accessToken && onDisk.accessToken !== this.tokens.accessToken) {
      this.tokens = onDisk;
      logger.info(
        { method: this.method },
        "Token refresh: adopted the vault's newer tokens",
      );
      return;
    }

    if (!canRefreshWithToken(this.tokens)) {
      throw new Error("No refresh token available");
    }

    // Refresh + merge (keeps the newest refresh token) — the shared
    // refreshStoredTokens helper owns the merge policy for every
    // stored-token refresh site (vault, roster, 401 self-heal).
    this.tokens = await refreshStoredTokens(this.tokens);

    await this.saveTokensToVault();

    logger.info(
      {
        method: this.method,
        hasAccessToken: !!this.tokens.accessToken,
        hasRefreshToken: !!this.tokens.refreshToken,
      },
      "Token refresh successful",
    );
  }

  getUid(): string {
    return this.tokens.uid;
  }

  getAccessToken(): string {
    return this.tokens.accessToken;
  }

  getKeyPassword(): string | undefined {
    return this.tokens.keyPassword;
  }

  getCachedUserKeys(): CachedUserKey[] | undefined {
    return this.tokens.userKeys;
  }

  getCachedMasterKeys(): CachedMasterKey[] | undefined {
    return this.tokens.masterKeys;
  }

  createApi(): ProtonApi {
    return createProtonApi({
      uid: this.tokens.uid,
      accessToken: this.tokens.accessToken,
    });
  }

  protected async saveTokensToVault(): Promise<void> {
    const { vaultPath, keyConfig } = this.config;
    await writeVault(vaultPath, this.tokens, keyConfig);
  }

  getVaultPath(): string {
    return this.config.vaultPath;
  }

  supportsPersistence(): boolean {
    return !!(this.tokens.userKeys?.length && this.tokens.masterKeys?.length);
  }

  /**
   * Check if full API access is supported. (lumo/v1/ endpoints)
   * Browser sessions always have lumo scope. Login does too when we
   * obtained real Proton keys (Lumo-scoped SRP succeeded).
   */
  supportsFullApi(): boolean {
    return hasProtonSyncKeys(this.tokens);
  }

  getUserId(): string | undefined {
    return identityOf(this.tokens);
  }

  getConversationStoreWarning(): string | null {
    const config = getConversationsConfig();
    if (config.useFallbackStore) {
      return null; // Fallback explicitly configured
    }

    if (!this.supportsPersistence()) {
      return "ConversationStore disabled: no encryption keys. Using FallbackStore. Conversations will not be persisted.  Re-authenticate to enable.";
    }

    if (!this.tokens.keyPassword) {
      return "ConversationStore disabled: no keyPassword. Using FallbackStore. Conversations will not be persisted. Re-authenticate to enable.";
    }

    return null;
  }

  getSyncWarning(): string | null {
    const config = getConversationsConfig();
    if (!config.enableSync) {
      return null; // Sync not configured
    }

    if (!this.supportsFullApi()) {
      return "Conversation sync disabled: this session has no Lumo API scope. Log in again at /auth or with lumo_box auth.";
    }

    if (!this.tokens.keyPassword) {
      return 'Conversation sync disabled: no keyPassword. Conversations will NOT sync to Proton. Re-run "lumo_box auth" to enable.';
    }

    return null;
  }
}
