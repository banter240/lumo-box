/**
 * Builds CLI instructions for LumoClient.
 *
 * Instructions are injected by LumoClient at the last moment,
 * not persisted in the conversation store.
 */

import {
  getCliInstructionsConfig,
  getLocalActionsConfig,
  getTerseConfig,
} from "../app/config.js";
import { interpolateTemplate } from "../app/template.js";

/**
 * Build effective instructions for CLI using template system.
 *
 * Terse mode (shared config): appended to the template result. The CLI
 * sends no client system prompt of its own, so appliesTo "no-system"
 * (the default) applies here unconditionally.
 */
export function buildCliInstructions(): string | undefined {
  const instructionsConfig = getCliInstructionsConfig();
  const localActionsConfig = getLocalActionsConfig();
  const terseConfig = getTerseConfig();

  // Build executor list (comma-separated language tags)
  const executorKeys = Object.keys(localActionsConfig.executors || {});
  const executors = executorKeys.join(", ");

  // Pre-interpolate forLocalActions with executors
  const forLocalActions = interpolateTemplate(
    instructionsConfig.forLocalActions,
    { executors },
  );

  // Interpolate main template
  const result = interpolateTemplate(instructionsConfig.template, {
    localActions: localActionsConfig.enabled ? "true" : undefined,
    forLocalActions,
    executors,
  });

  // Terse: a no-op when disabled or the prompt is blank.
  if (terseConfig.enabled && terseConfig.prompt.trim()) {
    return `${result}\n\n${terseConfig.prompt.trim()}`;
  }

  return result;
}
