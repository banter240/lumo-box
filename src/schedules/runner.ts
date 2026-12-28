/**
 * Task-field resolution for server-executed schedule runs: prompt lookup,
 * the chat options derived from the stored task fields, and the scoped
 * connector tool loop for schedules that attach connectors.
 */

import type { ClientToolExecutor } from "@lumo/lib/lumo-api-client/core/client-tools.js";
import { restrictScheduleTools } from "@lumo/services/schedules/restrictedTools.js";
import type { DesktopConnector } from "@lumo/lib/lumo-api-client/core/desktop-tools.js";
import type { ChatResult, LumoClientOptions } from "../lumo-client/types.js";
import { Role } from "@lumo/types-api.js";
import type { Turn } from "../lumo-client/types.js";
import type { ConnectorRegistry } from "../connectors/registry.js";
import type { FunctionTool } from "../proton/chat-completions-body.js";
import {
  ConnectorError,
  splitNamespacedTool,
  upstreamConnectorManifest,
} from "../connectors/types.js";
import {
  emptyToolResultContent,
  generateCallId,
} from "../api/tools/call-id.js";
import { registryClientTools } from "../connectors/openai-tools.js";
import { skillResultTurns } from "../skills/skill-tools.js";
import { logger } from "../app/logger.js";
import { errorMessage } from "../app/errors.js";
import type { StoredSchedule } from "./types.js";

/** Maximum number of connector tool rounds in one scheduled run. */
export const MAX_SCHEDULE_TOOL_ROUNDS = 8;

/** Prompt text of a scheduled task; fails loudly when the task has none. */
export function resolveSchedulePrompt(schedule: StoredSchedule): string {
  const prompt = schedule.prompt?.trim();
  if (!prompt) {
    throw new Error("Schedule has no prompt text");
  }
  return prompt;
}

/** Plain completion options for a scheduled run, with the task's model tier
 *  and reasoning choice applied when present. */
export function scheduleChatOptions(
  schedule: StoredSchedule,
): LumoClientOptions {
  return {
    useNativeTools: false,
    requestTitle: false,
    ...(schedule.modelTier !== undefined
      ? { modelTier: schedule.modelTier }
      : {}),
    ...(schedule.enableReasoning !== undefined
      ? { enableReasoning: schedule.enableReasoning }
      : {}),
  };
}

/** Connector bridge executor over the box ConnectorRegistry: advertises the
 *  registry's namespaced tools and dispatches calls through invoke. */
function createConnectorToolExecutor(
  registry: ConnectorRegistry,
  autoApprove: boolean | undefined,
): ClientToolExecutor {
  const context = autoApprove === true ? { autoApprove: true } : undefined;
  return {
    getClientTools: async () => registryClientTools(registry),
    canExecute: (name) => {
      const { connectorId, toolName } = splitNamespacedTool(name);
      return connectorId !== "" && toolName !== "";
    },
    execute: async (calls) => {
      const results = [];
      for (const call of calls) {
        const { connectorId, toolName } = splitNamespacedTool(call.name);
        if (!connectorId || !toolName) {
          results.push({
            content: JSON.stringify({
              error: `Invalid tool name "${call.name}"`,
            }),
            is_error: true,
          });
          continue;
        }
        let args: unknown;
        try {
          args = JSON.parse(call.arguments || "{}");
        } catch {
          results.push({
            content: JSON.stringify({ error: "Invalid JSON arguments" }),
            is_error: true,
          });
          continue;
        }
        try {
          const value = await registry.invoke(
            connectorId,
            toolName,
            args,
            context,
          );
          results.push({
            content:
              typeof value === "string" ? value : JSON.stringify(value ?? null),
          });
        } catch (error) {
          const message =
            error instanceof ConnectorError
              ? `${error.code}: ${error.message}`
              : errorMessage(error);
          results.push({
            content: JSON.stringify({ error: message }),
            is_error: true,
          });
        }
      }
      return results;
    },
  };
}

function manifestsToDesktopConnectors(
  registry: ConnectorRegistry,
): DesktopConnector[] {
  return registry.manifests().map(upstreamConnectorManifest);
}

/** Scoped executor for a schedule: only its attached connectors' exact tools. */
function createScopedScheduleExecutor(
  registry: ConnectorRegistry,
  schedule: StoredSchedule,
): ClientToolExecutor {
  const base = createConnectorToolExecutor(registry, schedule.autoApprove);
  return restrictScheduleTools(
    base,
    schedule.connectorIds ?? [],
    async () => manifestsToDesktopConnectors(registry),
    () => {},
    schedule.readOnlyConnectorIds ?? [],
  );
}

/** Run a scheduled task. Without attached connectors (or a registry) this is
 *  the plain single-shot completion; with connectors, the model's tool calls
 *  execute against the scoped executor and their results feed back as native
 *  ToolCall/ToolResult turns until no calls remain or the round cap hits. */
export async function runScheduleChat(
  client: {
    chat: (
      message: string,
      onChunk: undefined,
      options: LumoClientOptions,
    ) => Promise<ChatResult>;
    chatWithHistory: (
      turns: Turn[],
      onChunk?: (content: string) => void,
      options?: LumoClientOptions,
    ) => Promise<ChatResult>;
  },
  schedule: StoredSchedule,
  registry?: ConnectorRegistry,
): Promise<string> {
  const prompt = resolveSchedulePrompt(schedule);
  const options = scheduleChatOptions(schedule);
  const connectorIds = schedule.connectorIds ?? [];
  if (connectorIds.length === 0 || !registry) {
    const result = await client.chat(prompt, undefined, options);
    return result.message.content;
  }

  const executor = createScopedScheduleExecutor(registry, schedule);
  const tools: FunctionTool[] = ((await executor.getClientTools?.()) ?? []).map(
    (tool) => ({
      type: "function" as const,
      function: {
        name: tool.function.name,
        description: tool.function.description ?? "",
        parameters: tool.function.parameters,
      },
    }),
  );
  const chatOptions: LumoClientOptions = {
    ...options,
    clientTools: tools,
    useNativeTools: false,
  };
  let turns: Turn[] = [{ role: Role.User, content: prompt }];
  let result = await client.chatWithHistory(turns, undefined, chatOptions);
  for (let round = 0; ; round++) {
    const calls = result.clientToolCalls ?? [];
    if (calls.length === 0) return result.message.content;
    if (round >= MAX_SCHEDULE_TOOL_ROUNDS) {
      logger.warn(
        { rounds: MAX_SCHEDULE_TOOL_ROUNDS, pending: calls.length },
        "schedule runner: tool round cap reached; returning last message",
      );
      return result.message.content;
    }
    const pending = calls.map((call) => ({
      id: generateCallId(call.name, true),
      name: call.name,
      arguments:
        typeof call.arguments === "string"
          ? call.arguments
          : JSON.stringify(call.arguments ?? {}),
    }));
    const results = await executor.execute(pending);
    const nextTurns: Turn[] = [];
    pending.forEach((call, index) => {
      const outcome = results[index];
      const content = outcome?.content ?? emptyToolResultContent(call.name);
      nextTurns.push(
        ...skillResultTurns(call.name, call.arguments, content, call.id),
      );
    });
    turns = [...turns, ...nextTurns];
    result = await client.chatWithHistory(turns, undefined, chatOptions);
  }
}
