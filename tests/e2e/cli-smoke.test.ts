/**
 * CLI smoke test - verifies single-query mode runs and returns output.
 *
 * Constructs CLIClient with mock AppContext (no auth, no config.yaml).
 * Mocks process.argv to trigger single-query mode and captures stdout.
 */

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { LumoClient } from '../../src/lumo-client/index.js';
import { createMockProtonApi } from '../../src/mock/mock-api.js';
import { FallbackStore } from '../../src/conversations/fallback/store.js';
import type { AppContext } from '../../src/app/types.js';

describe('CLI single-query mode', () => {
  let stdoutChunks: string[];
  let originalWrite: typeof process.stdout.write;
  let originalArgv: string[];
  let originalExit: typeof process.exit;

  beforeAll(() => {
    stdoutChunks = [];
    originalWrite = process.stdout.write;
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdoutChunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;

    originalArgv = process.argv;
    process.argv = ['node', 'cli.ts', 'Say hello'];

    originalExit = process.exit;
    process.exit = vi.fn() as unknown as typeof process.exit;
  });

  afterAll(() => {
    process.stdout.write = originalWrite;
    process.argv = originalArgv;
    process.exit = originalExit;
  });

  it('runs single query and produces output', async () => {
    const mockApi = createMockProtonApi('success');
    const lumoClient = new LumoClient(mockApi, { enableEncryption: false });
    const store = new FallbackStore();

    const mockApp: AppContext = {
      getLumoClient: () => lumoClient,
      getConversationStore: () => store,
      getAuthProvider: () => undefined,
      getAuthManager: () => undefined,
      isSyncInitialized: () => false,
      destroy: () => {},
    };

    const { CLIClient } = await import('../../src/cli/client.js');
    const client = new CLIClient(mockApp);
    await client.run();

    const output = stdoutChunks.join('');

    expect(output).toContain('Mocked');
    expect(output.length).toBeGreaterThan(10);
  });
});
