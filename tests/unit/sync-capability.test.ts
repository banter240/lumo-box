import { describe, it, expect } from 'vitest';
import { hasProtonSyncKeys, isCaptchaAuthError, isAbuseAuthError } from '../../src/auth/sync-capability.js';
import { AuthProvider } from '../../src/auth/providers/provider.js';
import type { StoredTokens } from '../../src/auth/types.js';

const protonUserKey = {
  ID: 'user-1',
  PrivateKey: '-----BEGIN PGP PRIVATE KEY BLOCK-----',
  Primary: 1,
  Active: 1,
};

const protonMasterKey = {
  ID: 'master-1',
  MasterKey: 'abc',
  IsLatest: true,
  Version: 1,
};

const localUserKey = { ...protonUserKey, isLocalOnly: true };
const localMasterKey = { ...protonMasterKey, isLocalOnly: true };

describe('hasProtonSyncKeys', () => {
  it('is true only when both key sets are real Proton keys', () => {
    expect(hasProtonSyncKeys({ userKeys: [protonUserKey], masterKeys: [protonMasterKey] })).toBe(true);
    expect(hasProtonSyncKeys({ userKeys: [localUserKey], masterKeys: [localMasterKey] })).toBe(false);
    expect(hasProtonSyncKeys({ userKeys: [protonUserKey], masterKeys: [] })).toBe(false);
  });
});

describe('isCaptchaAuthError', () => {
  it('detects human verification errors', () => {
    expect(isCaptchaAuthError(new Error('CAPTCHA required'))).toBe(true);
    expect(isCaptchaAuthError(new Error('HUMAN_VERIFICATION_REQUIRED'))).toBe(true);
    expect(isCaptchaAuthError(new Error('Invalid username or password'))).toBe(false);
  });
});

describe('isAbuseAuthError', () => {
  it('detects Proton 2028 password lock', () => {
    expect(isAbuseAuthError(new Error(
      'Authentication failed: unusual activity targeting your account. https://proton.me/support/appeal-abuse (Code=2028, Status=422)'
    ))).toBe(true);
    expect(isAbuseAuthError(new Error('Invalid username or password'))).toBe(false);
    expect(isCaptchaAuthError(new Error('Code=2028, Status=422'))).toBe(false);
  });
});

describe('AuthProvider.supportsFullApi', () => {
  const config = {
    vaultPath: '/tmp/vault.enc',
    keyConfig: { keychain: { service: 't', account: 't' }, keyFilePath: '' },
  };

  function provider(partial: Partial<StoredTokens>): AuthProvider {
    const tokens: StoredTokens = {
      method: 'login',
      uid: 'uid',
      accessToken: 'at',
      extractedAt: new Date().toISOString(),
      ...partial,
    };
    return new AuthProvider(tokens, config);
  }

  it('is true for login with Proton keys', () => {
    expect(provider({
      userKeys: [protonUserKey],
      masterKeys: [protonMasterKey],
    }).supportsFullApi()).toBe(true);
  });

  it('is false for login with local-only keys', () => {
    expect(provider({
      userKeys: [localUserKey],
      masterKeys: [localMasterKey],
    }).supportsFullApi()).toBe(false);
  });
});
