/**
 * File reader block handler for CLI
 *
 * Reads files from ```read blocks and returns contents to Lumo.
 * No user confirmation needed
 * No output to user, avoids cluttering the terminal.
 *
 * Reads run through filesystem__fs_read (roots, protected paths, and size
 * limits as every other consumer). Binary detection rides on the engine's
 * `binary` flag; max-file-size keeps the local config cap
 * (config.localActions.fileReads.maxFileSize) on top of the engine's
 * 5 MiB raw-read ceiling.
 *
 * Format:
 *   path/to/file1.txt
 *   path/to/file2.txt
 */

import bytes from 'bytes';
import { getLocalActionsConfig } from '../../app/config.js';
import { FILE_PREFIX, type BlockHandler, type CodeBlock } from './types.js';
import type { ConnectorRegistry } from '../../connectors/registry.js';
import { runReadViaRegistry } from './registry-backend.js';

export interface ReadResult {
  type: 'read';
  success: boolean;
  output: string;
  files: string[];
}

export function isReadBlock(block: CodeBlock): boolean {
  return block.language === 'read';
}

/**
 * One-line summary of a read block for streaming display.
 * e.g. "[read: file1.txt, file2.txt]"
 */
export function summarizeReadBlock(content: string): string {
  const paths = content.split('\n').map(l => l.trim()).filter(Boolean);
  return `[read: ${paths.join(', ')}]\n`;
}

/**
 * Read files listed in a read block and return their contents.
 * Size and binary handling live inside the registry backend.
 */
export async function applyReadBlock(
  registry: ConnectorRegistry,
  block: CodeBlock,
): Promise<ReadResult> {
  return runReadViaRegistry(registry, block);
}

export function createReadHandler(registry: ConnectorRegistry): BlockHandler {
  return {
    matches: (block) => block.language === 'read',
    summarize: (block) => summarizeReadBlock(block.content),
    requiresConfirmation: false,
    confirmOptions: () => ({ label: '', prompt: '', verb: '', errorLabel: '' }),
    apply: (block) => {
      if (!getLocalActionsConfig().fileReads.enabled) {
        return Promise.resolve({
          type: 'read',
          success: false,
          output: 'File reads are disabled in configuration (localActions.fileReads.enabled)',
          files: [],
        } as ReadResult);
      }
      return applyReadBlock(registry, block);
    },
    formatApplyOutput: (result) => result.output,
    formatResult: (_block, result) =>
      result.success
        ? `File contents:\n${result.output}`
        : `File read failed:\n${result.output}`,
  };
}
