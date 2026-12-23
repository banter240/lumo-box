import { describe, it, expect } from 'vitest';
import {
  isPermanentRefreshFailure,
  planStoredHeal,
  SESSION_EXPIRED_NOTICE,
} from '../../src/auth/token-refresh.js';
import { isRecoverableAuthError } from '../../src/app/index.js';
import type { StoredTokens } from '../../src/auth/types.js';

const stored = (over: Partial<StoredTokens> = {}): StoredTokens =>
  ({
    method: 'login',
    uid: 'uid-1',
    accessToken: 'at-old',
    refreshToken: 'rt-old',
    extractedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  }) as StoredTokens;

describe('planStoredHeal', () => {
  it('adopts the vault pair when another rotation already replaced the rejected access token', () => {
    const used = { uid: 'uid-1', accessToken: 'at-old' };
    const fallback = stored();
    const current = stored({ accessToken: 'at-new', refreshToken: 'rt-new' });
    expect(planStoredHeal(used, fallback, current)).toEqual({
      kind: 'adopt',
      uid: 'uid-1',
      accessToken: 'at-new',
    });
  });

  it('refreshes with the vault pair when the vault still holds the rejected token', () => {
    const used = { uid: 'uid-1', accessToken: 'at-old' };
    const fallback = stored();
    const current = stored();
    expect(planStoredHeal(used, fallback, current)).toEqual({
      kind: 'refresh',
      tokens: current,
    });
  });

  it('refreshes with the caller snapshot when the vault is unreadable', () => {
    const used = { uid: 'uid-1', accessToken: 'at-old' };
    const fallback = stored();
    expect(planStoredHeal(used, fallback, null)).toEqual({
      kind: 'refresh',
      tokens: fallback,
    });
  });

  it('reports nothing to do without any refresh token', () => {
    const used = { uid: 'uid-1', accessToken: 'at-old' };
    const fallback = stored({ refreshToken: undefined });
    expect(planStoredHeal(used, fallback, null)).toEqual({ kind: 'none' });
  });
});

describe('isPermanentRefreshFailure', () => {
  it('treats Proton auth rejections as permanent', () => {
    expect(isPermanentRefreshFailure(new Error('Token refresh failed: 401'))).toBe(true);
    expect(isPermanentRefreshFailure(new Error('Token refresh failed: 422'))).toBe(true);
    expect(isPermanentRefreshFailure(new Error('Token refresh failed: 403'))).toBe(true);
    expect(isPermanentRefreshFailure(new Error('Token refresh failed: 400'))).toBe(true);
    expect(isPermanentRefreshFailure(new Error('No refresh token available'))).toBe(true);
    expect(isPermanentRefreshFailure(new Error('No access token in refresh response'))).toBe(true);
  });

  it('treats network and 5xx as transient', () => {
    expect(isPermanentRefreshFailure(new Error('Token refresh failed: 503'))).toBe(false);
    expect(isPermanentRefreshFailure(new Error('Token refresh failed: 500'))).toBe(false);
    expect(isPermanentRefreshFailure(new Error('fetch failed'))).toBe(false);
  });
});

describe('isRecoverableAuthError', () => {
  it('lets the server stay up when refresh is dead so /auth can re-login', () => {
    expect(isRecoverableAuthError(new Error('Token refresh failed: 401'))).toBe(true);
    expect(isRecoverableAuthError(new Error('No refresh token available'))).toBe(true);
    expect(isRecoverableAuthError(new Error('Vault not found: /x'))).toBe(true);
    expect(isRecoverableAuthError(new Error('ECONNREFUSED'))).toBe(false);
  });
});

describe('SESSION_EXPIRED_NOTICE', () => {
  it('tells the operator to log in again', () => {
    expect(SESSION_EXPIRED_NOTICE).toMatch(/session expired/i);
    expect(SESSION_EXPIRED_NOTICE).toMatch(/Log in again/);
  });
});
