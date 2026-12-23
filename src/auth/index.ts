/**
 * Auth module - Unified authentication for all methods
 */

import { AuthProvider } from "./providers/index.js";

export type {
  AuthMethod,
  AuthProviderStatus,
  CachedMasterKey,
  CachedUserKey,
  IAuthProvider,
  ProtonApi,
  StoredTokens,
} from "./types.js";

export { AuthProvider } from "./providers/index.js";

export { createProtonApi } from "./api-factory.js";
export type { ApiFactoryOptions, ProtonApiWithRefresh } from "./api-factory.js";

export { AuthManager } from "./manager.js";
export type { AuthManagerOptions } from "./manager.js";

export {
  canRefreshWithToken,
  isPermanentRefreshFailure,
  isRefreshDeadMessage,
  planStoredHeal,
  refreshWithRefreshToken,
  type StoredHealPlan,
  SESSION_EXPIRED_NOTICE,
} from "./token-refresh.js";

export { deleteTokenCache, logout, revokeSession } from "./logout.js";
export type { LogoutOptions } from "./logout.js";

export { parseRcloneSection } from "./rclone/index.js";

export async function createAuthProvider(): Promise<AuthProvider> {
  return AuthProvider.create();
}
