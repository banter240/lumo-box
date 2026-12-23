/**
 * Token Refresh - Shared token refresh logic for SRP and rclone auth methods
 *
 * Both SRP and rclone have refresh tokens that can be used with Proton's
 * /auth/refresh endpoint to obtain new access tokens without re-authentication.
 *
 * Browser auth uses a different cookie-based approach (see BrowserAuthProvider.refresh()).
 */

import { APP_VERSION_HEADER } from "@lumo/config.js";
import { AUTH } from "../app/const.js";
import { PROTON_URLS } from "../app/urls.js";
import { logger } from "../app/logger.js";
import type { StoredTokens } from "./types.js";
import { errorMessage } from "../app/errors.js";

interface RefreshResponse {
  AccessToken: string;
  RefreshToken: string;
  UID: string;
  ExpiresIn?: number;
}

/**
 * Refresh tokens using Proton's /auth/refresh endpoint (JSON body approach).
 *
 * Works with SRP and rclone auth methods since both store a refreshToken.
 * Browser auth should NOT use this - it has its own cookie-based refresh.
 *
 * @param tokens - Current stored tokens (must include refreshToken)
 * @returns Partial token update with new accessToken, refreshToken, uid, and expiresAt
 * @throws Error if no refresh token or refresh fails
 */
export async function refreshWithRefreshToken(
  tokens: StoredTokens,
): Promise<Partial<StoredTokens>> {
  if (!tokens.refreshToken) {
    throw new Error("No refresh token available");
  }

  logger.info(
    { uid: tokens.uid.slice(0, 8) + "..." },
    "Refreshing tokens via /auth/refresh",
  );

  const response = await fetch(`${PROTON_URLS.ACCOUNT_API}/auth/refresh`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-pm-uid": tokens.uid,
      "x-pm-appversion": APP_VERSION_HEADER,
    },
    body: JSON.stringify({
      UID: tokens.uid,
      RefreshToken: tokens.refreshToken,
      ResponseType: "token",
      GrantType: "refresh_token",
      RedirectURI: "https://protonmail.com",
    }),
  });

  if (!response.ok) {
    const errorBody = await response.text().catch(() => "");
    logger.error(
      { status: response.status, body: errorBody.slice(0, 200) },
      "Token refresh failed",
    );
    throw new Error(`Token refresh failed: ${response.status}`);
  }

  const data = (await response.json()) as RefreshResponse;

  const expiresIn = data.ExpiresIn || AUTH.DEFAULT_ACCESS_TOKEN_TTL_SEC;
  const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();

  logger.info(
    {
      uid: data.UID.slice(0, 8) + "...",
      expiresIn: `${Math.round(expiresIn / 3600)}h`,
    },
    "Token refresh successful",
  );

  return {
    accessToken: data.AccessToken,
    refreshToken: data.RefreshToken,
    uid: data.UID,
    expiresAt,
  };
}

/**
 * Check if tokens can be refreshed (have a refresh token)
 */
export function canRefreshWithToken(tokens: StoredTokens): boolean {
  return !!tokens.refreshToken;
}

/**
 * Refresh stored tokens and merge them back into one StoredTokens shape.
 *
 * The ONE "refresh + persist-ready merge" (used by AuthProvider.refresh,
 * the inactive-roster refresher and the 401 self-heal probe): calls
 * refreshWithRefreshToken, then merges the response over the old tokens,
 * keeping the NEWEST refresh token — rotating refresh tokens die
 * otherwise — falling back to the old one when the response omits it.
 *
 * Persisting the result (vault write / saveAccount) stays the caller's
 * job: single-account writes go through the vault, multi-account
 * through AccountStore.saveAccount.
 */
export async function refreshStoredTokens(
  tokens: StoredTokens,
): Promise<StoredTokens> {
  const refreshed = await refreshWithRefreshToken(tokens);
  return {
    ...tokens,
    ...refreshed,
    refreshToken: refreshed.refreshToken ?? tokens.refreshToken,
  };
}

/** Shown on /auth after the vault is dropped because refresh can no longer work. */
export const SESSION_EXPIRED_NOTICE =
  "Proton session expired. Tokens could not be refreshed. Log in again.";

export type StoredHealPlan =
  | { kind: "adopt"; uid: string; accessToken: string }
  | { kind: "refresh"; tokens: StoredTokens }
  | { kind: "none" };

/**
 * How a stored-token 401 heals, given the credentials the rejected
 * request carried and the vault's current pair. A vault pair with a
 * different access token was written by another rotation (probe,
 * background refresh, re-login): adopt it instead of refreshing with
 * the superseded refresh token, which Proton answers with 10013.
 */
export function planStoredHeal(
  used: { uid: string; accessToken: string },
  fallback: StoredTokens,
  current: StoredTokens | null,
): StoredHealPlan {
  if (current?.accessToken && current.accessToken !== used.accessToken) {
    return {
      kind: "adopt",
      uid: current.uid ?? used.uid,
      accessToken: current.accessToken,
    };
  }
  const source = current ?? fallback;
  if (!source.refreshToken) return { kind: "none" };
  return { kind: "refresh", tokens: source };
}

const PERMANENT_REFRESH_STATUS = new Set([400, 401, 403, 422]);

/**
 * The refresh flow itself declared the token unusable — no refresh
 * token, no access token in the response, or the refresh call failed
 * (ANY "Token refresh failed" spelling). The ONE owner of these
 * phrases; auth-error classifiers compose this predicate instead of
 * re-spelling them.
 */
export function isRefreshDeadMessage(message: string): boolean {
  return /Token refresh failed|No refresh token available|No access token in refresh/i.test(
    message,
  );
}

/**
 * Refresh token is gone or Proton rejected it. Retrying will not help; drop the session.
 * Network / 5xx stay transient.
 */
export function isPermanentRefreshFailure(error: unknown): boolean {
  const message = errorMessage(error);
  if (isRefreshDeadMessage(message)) {
    // "Token refresh failed: <status>" is permanent only on rejection
    // statuses; 5xx stay transient.
    const statusMatch = message.match(/Token refresh failed:\s*(\d{3})/i);
    return !statusMatch || PERMANENT_REFRESH_STATUS.has(Number(statusMatch[1]));
  }
  return false;
}
