/**
 * File creator block handler for CLI
 *
 * Creates new files from ```create blocks.
 * Requires user confirmation before writing.
 * One file per block.
 *
 * Writes run through filesystem__fs_write, so roots, protected paths, and
 * write policy apply. The engine requires the parent directory to exist
 * (desktop semantics); the model is instructed to mkdir first when that
 * fails.
 *
 * Format:
 *   === FILE: path/to/new-file.txt
 *   file contents here
 *   line 2
 *   ...
 */

import { FILE_PREFIX, type BlockHandler, type CodeBlock } from './types.js';
import type { ConnectorRegistry } from '../../connectors/registry.js';
import { runCreateViaRegistry } from './registry-backend.js';

export interface CreateResult {
  type: 'create';
  success: boolean;
  output: string;
  files: string[];
}

export function isCreateBlock(block: CodeBlock): boolean {
  return block.language === 'create';
}

/**
 * One-line summary of a create block for streaming display.
 * e.g. "[create: path/to/file.txt (25 lines)]"
 */
export function summarizeCreateBlock(content: string): string {
  const firstLine = content.split('\n')[0] ?? '';
  const filename = firstLine.startsWith(FILE_PREFIX)
    ? firstLine.slice(FILE_PREFIX.length).trim()
    : '?';
  const lines = content.split('\n').length - 1; // subtract header line
  return `[create: ${filename} (${lines} lines)]\n`;
}

/**
 * Parse and apply a create block: write a new file via the registry.
 */
export async function applyCreateBlock(
  registry: ConnectorRegistry,
  block: CodeBlock,
): Promise<CreateResult> {
  return runCreateViaRegistry(registry, block);
}

export function createCreateHandler(registry: ConnectorRegistry): BlockHandler {
  return {
    matches: (block) => block.language === 'create',
    summarize: (block) => summarizeCreateBlock(block.content),
    requiresConfirmation: true,
    confirmOptions: () => ({
      label: 'Create block detected',
      prompt: 'Create this file?',
      verb: 'Creating',
      errorLabel: 'Create error',
    }),
    apply: (block) => applyCreateBlock(registry, block),
    formatApplyOutput: (result) => result.output,
    formatResult: (_block, result) => {
      const r = result as CreateResult;
      const status = r.success
        ? `File created: ${r.files.join(', ')}`
        : 'File creation failed';
      return `${status}:\n${r.output}`;
    },
  };
}
