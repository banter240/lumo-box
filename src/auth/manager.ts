/**
 * AuthManager - Centralized authentication token management
 *
 * Handles:
 * - Scheduled token refresh (interval-based)
 * - On-demand refresh (on 401 errors)
 * - Token refresh for all auth methods (all use /auth/refresh endpoint)
 * - Logout with session revocation
 */

import { AUTH } from '../app/const.js';
import { logger } from '../app/logger.js';
import { createProtonApi, type ProtonApiWithRefresh } from './api-factory.js';
import { logout as performLogout, deleteTokenCache } from './logout.js';
import { isPermanentRefreshFailure, SESSION_EXPIRED_NOTICE } from './token-refresh.js';
import type { IAuthProvider, ProtonApi } from './types.js';
import { errorMessage } from "../app/errors.js";

/** Transient refresh errors (5xx, network) may recover; this many in a row still drop the session. */
export const MAX_CONSECUTIVE_REFRESH_FAILURES = AUTH.MAX_REFRESH_FAILURES;

export interface AuthManagerOptions {
    provider: IAuthProvider;
    vaultPath: string;
    autoRefresh?: {
        enabled: boolean;
        /** Refresh interval in hours (YAML default; AUTH.DEFAULT_REFRESH_INTERVAL_HOURS if omitted) */
        intervalHours?: number;
        onError?: boolean;
    };
    onSessionInvalid?: (reason?: string) => void;
}

export class AuthManager {
    private provider: IAuthProvider;
    private vaultPath: string;
    private autoRefreshConfig: NonNullable<AuthManagerOptions['autoRefresh']>;
    private refreshTimer?: NodeJS.Timeout;
    private protonApi?: ProtonApiWithRefresh;
    private isRefreshing = false;
    private lastRefreshFailure: { at: string; error: string } | null = null;
    private consecutiveFailures = 0;
    private onSessionInvalid?: (reason?: string) => void;
    private invalidated = false;

    constructor(options: AuthManagerOptions) {
        this.provider = options.provider;
        this.vaultPath = options.vaultPath;
        this.autoRefreshConfig = {
            enabled: options.autoRefresh?.enabled ?? false,
            intervalHours: options.autoRefresh?.intervalHours ?? AUTH.DEFAULT_REFRESH_INTERVAL_HOURS,
            onError: options.autoRefresh?.onError ?? true,
        };
        this.onSessionInvalid = options.onSessionInvalid;
    }

    getProvider(): IAuthProvider {
        return this.provider;
    }

    createApi(): ProtonApi {
        const onAuthError = this.autoRefreshConfig.onError
            ? async () => this.handleAuthError()
            : undefined;

        this.protonApi = createProtonApi({
            uid: this.provider.getUid(),
            accessToken: this.getAccessToken(),
            onAuthError,
        }) as ProtonApiWithRefresh;

        return this.protonApi;
    }

    /**
     * Start scheduled auto-refresh
     *
     * All auth methods call provider.refresh() at interval.
     */
    startAutoRefresh(): void {
        if (!this.autoRefreshConfig.enabled) {
            logger.debug('Auto-refresh disabled');
            return;
        }

        const intervalHours = this.autoRefreshConfig.intervalHours ?? AUTH.DEFAULT_REFRESH_INTERVAL_HOURS;
        const intervalMs = intervalHours * 60 * 60 * 1000;

        logger.info(
            { method: this.provider.method, intervalHours },
            'Starting scheduled token refresh'
        );

        this.refreshTimer = setInterval(async () => {
            try {
                await this.refreshNow();
            } catch (error) {
                logger.error({ error, consecutiveFailures: this.consecutiveFailures }, 'Scheduled token refresh failed');
                await this.maybeInvalidateAfterRefreshFailure(error);
            }
        }, intervalMs);

        this.refreshTimer.unref();
    }

    stopAutoRefresh(): void {
        if (this.refreshTimer) {
            clearInterval(this.refreshTimer);
            this.refreshTimer = undefined;
            logger.info('Stopped scheduled token refresh');
        }
    }

    async refreshNow(): Promise<void> {
        if (this.isRefreshing) {
            logger.debug('Refresh already in progress, skipping');
            return;
        }

        this.isRefreshing = true;
        try {
            logger.info({ method: this.provider.method }, 'Refreshing tokens...');

            if (this.provider.refresh) {
                await this.provider.refresh();
            } else {
                throw new Error(`No refresh method available for ${this.provider.method}`);
            }

            if (this.protonApi?.updateCredentials) {
                this.protonApi.updateCredentials(
                    this.provider.getUid(),
                    this.getAccessToken()
                );
            }

            logger.info({ method: this.provider.method }, 'Token refresh complete');
            this.lastRefreshFailure = null;
            this.consecutiveFailures = 0;
        } catch (error) {
            const message = errorMessage(error);
            this.lastRefreshFailure = { at: new Date().toISOString(), error: message };
            this.consecutiveFailures++;
            await this.maybeInvalidateAfterRefreshFailure(error);
            throw error;
        } finally {
            this.isRefreshing = false;
        }
    }

    /**
     * Mark the session invalid and drop the in-memory session so /auth
     * shows the login form. The vault file is kept: the account stays in
     * the roster as a dead tombstone so a re-login of the SAME account
     * (id match) revives the slot with its label/floors intact instead of
     * deleting it. Remote revoke is skipped: the refresh token is dead.
     */
    async invalidateSession(reason = SESSION_EXPIRED_NOTICE): Promise<void> {
        if (this.invalidated) return;
        this.invalidated = true;
        this.stopAutoRefresh();
        logger.warn({ reason }, 'Session invalid; keeping the vault as a dead tombstone and waiting for /auth');
        this.onSessionInvalid?.(reason);
    }

    private async maybeInvalidateAfterRefreshFailure(error: unknown): Promise<void> {
        if (this.invalidated) return;
        if (
            isPermanentRefreshFailure(error)
            || this.consecutiveFailures >= MAX_CONSECUTIVE_REFRESH_FAILURES
        ) {
            await this.invalidateSession();
        }
    }

    private async handleAuthError(): Promise<{ uid: string; accessToken: string } | null> {
        try {
            await this.refreshNow();
            return {
                uid: this.provider.getUid(),
                accessToken: this.getAccessToken(),
            };
        } catch (error) {
            logger.error({ error, consecutiveFailures: this.consecutiveFailures }, 'Failed to refresh tokens after 401');
            await this.invalidateSession();
            return null;
        }
    }

    /**
     * Combined health info for GET /health.
     * Unauthenticated: no tokens. lastRefreshFailure.error is Error.message —
     * if Proton ever put a token fragment in that string, it would leak here.
     */
    getHealth() {
        const status = this.provider.getStatus();
        const refreshDead = Boolean(
            this.invalidated
            || (this.lastRefreshFailure && isPermanentRefreshFailure(new Error(this.lastRefreshFailure.error))),
        );
        return {
            available: true,
            method: status.method,
            valid: status.valid && !refreshDead && this.consecutiveFailures < MAX_CONSECUTIVE_REFRESH_FAILURES,
            details: status.details,
            warnings: status.warnings,
            lastRefreshFailure: this.lastRefreshFailure,
            consecutiveFailures: this.consecutiveFailures,
        };
    }

    private getAccessToken(): string {
        return this.provider.getAccessToken();
    }

    async logout(): Promise<void> {
        logger.info('AuthManager: Starting logout...');
        this.stopAutoRefresh();
        try {
            const api = this.provider.createApi();
            await performLogout({
                api,
                vaultPath: this.vaultPath,
                revokeRemote: true,
                deleteLocal: true,
            });
        } catch (error) {
            logger.warn({ error }, 'Remote revoke failed; deleting local vault anyway');
            await deleteTokenCache(this.vaultPath);
        }
        logger.info('AuthManager: Logout complete');
    }

    destroy(): void {
        this.stopAutoRefresh();
    }
}
