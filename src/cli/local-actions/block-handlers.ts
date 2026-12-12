/**
 * Block handler registry for CLI
 *
 * Each block type (edit, read, create, execute) implements BlockHandler.
 * The registry collects them so client.ts and code-block-detector.ts
 * can dispatch generically. Order matters: first match wins.
 * Add new block types here (no changes needed in client.ts).
 *
 * Handlers execute through the shared connector registry (bash__run,
 * filesystem__fs_read / __fs_write / __fs_edit). They are built per
 * CLI-session via createBlockHandlers so the live registry (approval
 * wiring included) is injected; there is no module-global registry,
 * avoiding import cycles with client.ts.
 */

import * as readline from 'readline';
import { BlockHandler, HandledBlock, type CodeBlock } from './types.js';
import { confirmAndApply } from './confirm.js';
import { print } from '../../app/terminal.js';
import type { ConnectorRegistry } from '../../connectors/registry.js';

import { createExecuteHandler } from './code-executor.js';
import { createEditHandler } from './edit-applier.js';
import { createCreateHandler } from './file-creator.js';
import { createReadHandler } from './file-reader.js';

/** Build the ordered handler chain bound to the live connector registry. */
export function createBlockHandlers(registry: ConnectorRegistry): BlockHandler[] {
  return [
    createReadHandler(registry),
    createEditHandler(registry),
    createCreateHandler(registry),
    createExecuteHandler(registry), // last, matches dynamically via config
  ];
}

/**
 * Execute code blocks with user confirmation.
 * Returns results for blocks that were executed (not skipped).
 */
export async function executeBlocks(
  rl: readline.Interface,
  blocks: CodeBlock[],
  handlers?: readonly BlockHandler[],
): Promise<HandledBlock[]> {
  const chain = handlers ?? [];
  const results: HandledBlock[] = [];

  // Count actionable blocks for skip-all message (silent blocks don't count)
  const actionableCount = blocks.filter(b => {
    const h = chain.find(h => h.matches(b));
    return h?.requiresConfirmation;
  }).length;
  let processed = 0;

  for (const block of blocks) {
    const handler = chain.find(h => h.matches(block));
    if (!handler) continue;

    if (!handler.requiresConfirmation) {
      const result = await handler.apply(block);
      if (!result.success && handler.formatApplyOutput) {
        print(handler.formatApplyOutput(result));
      }
      results.push({ block, result });
      continue;
    }

    processed++;
    const opts = handler.confirmOptions(block);
    const outcome = await confirmAndApply(rl, {
      ...opts,
      content: block.content,
      apply: () => handler.apply(block),
      formatOutput: handler.formatApplyOutput,
    });

    if (outcome === 'skipped') results.push({ block, result: { type: 'skipped', success: false, output: 'Skipped by user' } });
    if (outcome === 'skip_all') break;
  }

  return results;
}

/**
 * Format block results as a single message to send back to Lumo.
 */
export function formatResultsMessage(
  results: HandledBlock[],
  handlers?: readonly BlockHandler[],
): string {
  return results.map(({ block, result }) => {
    const handler = handlers?.find(h => h.matches(block));
    return handler ? handler.formatResult(block, result) : result.output;
  }).join('\n\n');
}
