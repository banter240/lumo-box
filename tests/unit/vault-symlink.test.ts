import { describe, it, expect, afterEach } from 'vitest';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync, readdirSync, lstatSync, realpathSync,
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { writeVault } from '../../src/auth/vault/vault.js';
import { createScratchEnv } from '../helpers/scratch-dir.js';

/**
 * Shared-vault regression: shared homes commonly symlink sessions/vault.enc to
 * a master copy. The atomic write must follow the symlink instead of replacing
 * it — otherwise the login lands in the home and every restart loses the
 * session.
 */
describe('writeVault across symlinks', () => {
  const scratchEnv = createScratchEnv('lumo-vault-symlink-');
  const scratch = (): string => scratchEnv.dir();
  const keyConfigFor = (dir: string) => scratchEnv.keyConfigFor(dir);
  afterEach(() => scratchEnv.dispose());

  it('follows a symlink instead of replacing it (shared vault)', async () => {
    const dir = scratch();
    const masterSessions = join(dir, 'master', 'sessions');
    const sharedSessions = join(dir, 'shared', 'sessions');
    mkdirSync(masterSessions, { recursive: true });
    mkdirSync(sharedSessions, { recursive: true });
    const masterVault = join(masterSessions, 'vault.enc');
    writeFileSync(masterVault, Buffer.from('stale'));
    const vaultLink = join(sharedSessions, 'vault.enc');
    symlinkSync(masterVault, vaultLink);

    await writeVault(vaultLink, { accessToken: 'tok-1' } as never, keyConfigFor(dir));

    expect(lstatSync(vaultLink).isSymbolicLink()).toBe(true);
    expect(realpathSync(vaultLink)).toBe(realpathSync(masterVault));
    expect(readFileSync(masterVault).length).toBeGreaterThan(0);
    expect(readFileSync(masterVault)).not.toEqual(Buffer.from('stale'));
    expect(readdirSync(sharedSessions)).toEqual(['vault.enc']);
  });

  it('still writes a plain file when no symlink is involved', async () => {
    const dir = scratch();
    const sessionsDir = join(dir, 'sessions');
    mkdirSync(sessionsDir);
    const vaultPath = join(sessionsDir, 'vault.enc');

    await writeVault(vaultPath, { accessToken: 'tok-2' } as never, keyConfigFor(dir));

    expect(lstatSync(vaultPath).isFile()).toBe(true);
    expect(readFileSync(vaultPath).length).toBeGreaterThan(0);
    expect(readdirSync(sessionsDir)).toEqual(['vault.enc']);
  });
});
