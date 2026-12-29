/**
 * Auth types - Unified authentication provider interface
 */

import type { ProtonApi, CachedUserKey, CachedMasterKey } from '../lumo-client/types.js';

export type AuthMethod = 'login' | 'rclone';

/**
 * Unified token storage format
 * All auth methods read/write this format to the encrypted vault.
 */
export interface StoredTokens {
    method: AuthMethod;
    uid: string;
    /** Proton UserID (User.ID) when known: the webapp's session identity.
     * Distinct from userKeys[0].ID (a PGP key id). */
    protonUserId?: string;
    accessToken: string;
    refreshToken?: string;
    keyPassword?: string;
    expiresAt?: string;
    extractedAt: string;
    /** Stable account identity (slot id, conversation db name). Pinned
     * once from the primary key id and kept when that key is dropped. */
    identityId?: string;
    userKeys?: CachedUserKey[];
    masterKeys?: CachedMasterKey[];
}

/**
 * Status information returned by getStatus()
 */
export interface AuthProviderStatus {
    method: AuthMethod;
    source: string;
    valid: boolean;
    details: Record<string, string | number | boolean>;
    warnings: string[];
}

/**
 * Auth provider interface
 * Use AuthProvider.create() to instantiate.
 */
export interface IAuthProvider {
    readonly method: AuthMethod;

    getUid(): string;

    getAccessToken(): string;

    getKeyPassword(): string | undefined;

    createApi(): ProtonApi;

    isValid(): boolean;

    getStatus(): AuthProviderStatus;

    refresh?(): Promise<void>;

    getCachedUserKeys?(): CachedUserKey[] | undefined;

    getCachedMasterKeys?(): CachedMasterKey[] | undefined;

    /**
     * Whether encryption is supported (has cached userKeys and masterKeys).
     * Required for upstream storage to encrypt/decrypt conversations locally.
     */
    supportsPersistence(): boolean;

    /**
     * Whether sync to Proton servers is supported.
     * True for browser sessions and for login that got real Proton keys.
     */
    supportsFullApi(): boolean;

    /**
     * Get stable user ID for database naming.
     * Uses userKeys[0].ID which is stable across sessions.
     * Returns undefined if no userKeys are cached.
     */
    getUserId(): string | undefined;
}

// Re-export types that providers need
export type { ProtonApi, CachedUserKey, CachedMasterKey };
