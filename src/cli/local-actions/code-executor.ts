/**
 * Code block executor for CLI
 *
 * Executes bash code blocks and streams output to callback.
 *
 * Execution goes through bash__run in the connector registry, so approval
 * gate and policy apply here too. The executor config still maps language
 * -> interpreter command.
 */

import type { CodeBlock, BlockHandler } from './types.js';
import { getLocalActionsConfig } from '../../app/config.js';
import type { ConnectorRegistry } from '../../connectors/registry.js';
import { runCodeViaRegistry } from './registry-backend.js';

export interface ExecutionResult {
  type: 'execution';
  success: boolean;
  output: string; // stdout + stderr combined
  exitCode: number | null;
}

/**
 * One-line summary of an executable block for streaming display.
 * e.g. "[bash: echo hello\n... (10 lines)]"
 */
export function summarizeExecutableBlock(language: string | null, content: string): string {
  const lines = content.split('\n');
  const preview = lines.length <= 3
    ? content
    : lines.slice(0, 3).join('\n') + `\n... (${lines.length} lines)`;
  return `[${language || 'code'}: ${preview}]\n`;
}

/**
 * Check if a code block language is executable (has a shell mapping in config)
 */
export function isExecutable(language: string | null): boolean {
  if (!language) return false;
  const { executors } = getLocalActionsConfig();
  return language in executors;
}

/**
 * Execute a code block through the connector registry (bash__run).
 * Streaming is not available on the gated path (one envelope per call),
 * so output arrives once; the CLI prints it as a batch.
 */
export async function executeBlock(
  registry: ConnectorRegistry,
  block: CodeBlock,
): Promise<ExecutionResult> {
  return runCodeViaRegistry(registry, block);
}

export function createExecuteHandler(registry: ConnectorRegistry): BlockHandler {
  return {
    matches: (block) => isExecutable(block.language),
    summarize: (block) => summarizeExecutableBlock(block.language, block.content),
    requiresConfirmation: true,
    confirmOptions: (block) => ({
      label: `Code block detected: ${block.language || 'code'}`,
      prompt: 'Execute this code?',
      verb: 'Executing',
      errorLabel: 'Execution error',
    }),
    apply: (block) => executeBlock(registry, block),
    formatApplyOutput: (result) => `[Exit code: ${(result as ExecutionResult).exitCode}]`,
    formatResult: (block, result) => {
      const r = result as ExecutionResult;
      const lang = block.language || 'code';
      const status = r.success
        ? `${lang} executed successfully (exit code 0)`
        : `${lang} failed (exit code ${r.exitCode})`;
      return `${status}:\n\`\`\`\n${r.output}\`\`\``;
    },
  };
}
