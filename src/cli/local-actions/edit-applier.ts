/**
 * Search/replace edit block applier for CLI
 *
 * Parses ```edit blocks with search/replace format and applies edits to a single file.
 * Uses git-conflict-style delimiters that LLMs handle reliably.
 * One file per edit block; use multiple blocks for multiple files.
 *
 * Edits run through filesystem__fs_edit, so roots, protected paths, and
 * write policy apply. The engine enforces a single match per old_string
 * (ambiguity check fails otherwise) and supports an optional replace_all.
 *
 * Format:
 *   === FILE: path/to/file.txt
 *   <<<<<<< SEARCH
 *   old text
 *   =======
 *   new text
 *   >>>>>>> REPLACE
 */

import { DIVIDER, FILE_PREFIX, REPLACE_MARKER, SEARCH_MARKER, type BlockHandler, type CodeBlock } from './types.js';
import type { ConnectorRegistry } from '../../connectors/registry.js';
import { runEditViaRegistry } from './registry-backend.js';

export interface EditResult {
  type: 'edit';
  success: boolean;
  output: string;
  files: string[];
}

export function isEditBlock(block: CodeBlock): boolean {
  return block.language === 'edit';
}

/**
 * One-line summary of an edit block for streaming display.
 * e.g. "[edit: file.txt (−3 +5)]"
 */
export function summarizeEditBlock(content: string): string {
  const fileRe = new RegExp(`^${escapeRegExp(FILE_PREFIX)}\\s*(.+)$`, 'm');
  const searchRe = new RegExp(`^${escapeRegExp(SEARCH_MARKER)}\\n([\\s\\S]*?)^${escapeRegExp(DIVIDER)}`, 'm');
  const replaceRe = new RegExp(`^${escapeRegExp(DIVIDER)}([\\s\\S]*?)^${escapeRegExp(REPLACE_MARKER)}`, 'm');
  const file = content.match(fileRe)?.[1] ?? '?';
  const search = content.match(searchRe)?.[1] ?? '';
  const replace = content.match(replaceRe)?.[1] ?? '';
  const del = search.split('\n').length - 1;
  const add = replace.split('\n').length - 1;
  return `[edit: ${file} (−${del} +${add})]\n`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface EditOperation {
  filename: string;
  search: string;
  replace: string;
}

/**
 * Parse an edit block into individual edit operations.
 */
export function parseEditBlock(content: string): EditOperation[] {
  const operations: EditOperation[] = [];
  const lines = content.split('\n');

  let currentFile: string | null = null;
  let state: 'idle' | 'search' | 'replace' = 'idle';
  let searchLines: string[] = [];
  let replaceLines: string[] = [];

  for (const line of lines) {
    if (line.startsWith(FILE_PREFIX)) {
      currentFile = line.slice(FILE_PREFIX.length).trim();
      continue;
    }

    if (line.startsWith(SEARCH_MARKER)) {
      state = 'search';
      searchLines = [];
      continue;
    }

    if (line === DIVIDER && state === 'search') {
      state = 'replace';
      replaceLines = [];
      continue;
    }

    if (line.startsWith(REPLACE_MARKER)) {
      if (currentFile) {
        operations.push({
          filename: currentFile,
          search: searchLines.join('\n'),
          replace: replaceLines.join('\n'),
        });
      }
      state = 'idle';
      continue;
    }

    if (state === 'search') {
      searchLines.push(line);
    } else if (state === 'replace') {
      replaceLines.push(line);
    }
  }

  return operations;
}

/**
 * Apply an edit block to local files via the connector registry.
 */
export async function applyEditBlock(
  registry: ConnectorRegistry,
  block: CodeBlock,
): Promise<EditResult> {
  return runEditViaRegistry(registry, block, parseEditBlock);
}

export function createEditHandler(registry: ConnectorRegistry): BlockHandler {
  return {
    matches: (block) => block.language === 'edit',
    summarize: (block) => summarizeEditBlock(block.content),
    requiresConfirmation: true,
    confirmOptions: () => ({
      label: 'Edit block detected',
      prompt: 'Apply this edit?',
      verb: 'Applying',
      errorLabel: 'Patch error',
    }),
    apply: (block) => applyEditBlock(registry, block),
    formatApplyOutput: (result) => result.output,
    formatResult: (_block, result) => {
      const r = result as EditResult;
      const status = r.success
        ? `Edit applied successfully to: ${r.files.join(', ')}`
        : 'Edit failed';
      return `${status}:\n${r.output}`;
    },
  };
}
