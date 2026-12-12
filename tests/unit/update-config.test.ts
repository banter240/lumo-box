import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { parse } from 'yaml';
import { setDataDir } from '../../src/app/paths.js';
import { updateAuthConfig } from '../../src/auth/update-config.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'update-config-test-'));
  setDataDir(tmpDir);
});

afterEach(() => {
  setDataDir(undefined);
  rmSync(tmpDir, { recursive: true, force: true });
});

function readYaml(): Record<string, unknown> {
  return parse(readFileSync(join(tmpDir, 'config.yaml'), 'utf8')) as Record<string, unknown>;
}

describe('updateAuthConfig', () => {
  it('writes only method for password login', () => {
    writeFileSync(join(tmpDir, 'config.yaml'), 'server:\n  apiKey: "secret"\n');
    updateAuthConfig({ method: 'login' });

    expect(readYaml()).toEqual({
      server: { apiKey: 'secret' },
      auth: { method: 'login' },
    });
  });
});
