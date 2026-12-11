import { Router, Request, Response } from "express";
import { EndpointDependencies, OpenAIResponseRequest } from "../../types.js";
import { logger } from "../../../app/logger.js";
import { handleRequest } from "./request-handlers.js";
import { convertOpenAIResponseMessages } from "../../message-converter.js";
import { flattenAndTrackClientTools } from "../../tools/call-id.js";
import {
  sendInvalidRequest,
  respondToRouteError,
} from "../../error-handler.js";
import {
  conversationIdFromClient,
  conversationIdFromUserField,
  resolveConversationId,
  resolveProjectName,
  invalidModelOrEffort,
  isAgentInternalTitleRequest,
  isUserishMessage,
  persistInboundTurns,
  tryPrepareTools,
  augmentWithSkillTools,
} from "../../request-prep.js";

import type { ConversationId } from "../../../conversations/index.js";

function conversationIdFromResponsesRequest(
  request: OpenAIResponseRequest,
): ConversationId | undefined {
  let clientId: string | undefined;
  if (!request.conversation) return undefined;
  if (typeof request.conversation === "string") clientId = request.conversation;
  else if (
    typeof request.conversation === "object" &&
    "id" in request.conversation
  ) {
    clientId = request.conversation.id;
  }
  return clientId ? conversationIdFromClient(clientId) : undefined;
}

export function createResponsesRouter(deps: EndpointDependencies): Router {
  const router = Router();

  // NOTE: Module-level state has been moved to ConversationStore (per-conversation)
  // This fixes issues with server-global state shared across conversations

  router.post("/v1/responses", async (req: Request, res: Response) => {
    try {
      const request: OpenAIResponseRequest = req.body;

      // ===== STEP 1: Determine conversation ID =====
      // Without a deterministic ID, treat the request as stateless (no persistence/dedup).
      if (request.previous_response_id && request.conversation) {
        return sendInvalidRequest(
          res,
          "previous_response_id and conversation cannot be used together",
          "previous_response_id",
          "mutually_exclusive_fields",
        );
      }

      let conversationId =
        conversationIdFromResponsesRequest(request) ??
        (request.previous_response_id || undefined) ??
        conversationIdFromUserField(request.user);

      // ===== STEP 2: Validate input =====
      if (request.input === undefined || request.input === null) {
        return sendInvalidRequest(
          res,
          "input is required (string or message array)",
          "input",
          "missing_input",
        );
      }
      // Text-extracted tool calls use synthetic call_ids. OpenCode echoes them
      // as function_call_output; Lumo never issued those IDs (400 + retry loop).
      // Flatten before validation so a follow-up that is only tool output
      // still counts as a user message.
      if (Array.isArray(request.input)) {
        request.input = flattenAndTrackClientTools(request.input);
      }
      if (Array.isArray(request.input)) {
        const hasUserMessage = request.input.some(isUserishMessage);
        if (!hasUserMessage) {
          return sendInvalidRequest(
            res,
            "input array must include at least one user message",
            "input",
            "missing_user_message",
          );
        }
      }

      const modelError = invalidModelOrEffort(
        request.model,
        request.reasoning?.effort,
        "reasoning.effort",
      );
      if (modelError) {
        return sendInvalidRequest(
          res,
          modelError.message,
          modelError.param,
          modelError.code,
        );
      }

      // ===== STEP 3: Convert input to turns =====
      // Handles normal messages, function_call, and function_call_output items.
      let turns = await convertOpenAIResponseMessages(
        request.input,
        request.instructions,
      );

      // Web parity: a conversation-less agent session still resolves to
      // one chat, anchored on the session's opening user prompt (header
      // sources win; see resolveConversationId).
      const firstUserTurn = turns.find((t) => t.role === "user");
      if (!conversationId) {
        const headerConversation =
          typeof req.headers["x-lumo-conversation"] === "string"
            ? (req.headers["x-lumo-conversation"] as string)
            : undefined;
        conversationId = resolveConversationId(
          typeof request.user === "string" ? request.user : undefined,
          headerConversation,
          firstUserTurn?.content,
        );
      }

      // OpenCode's internal title-summarize request (small_model) carries
      // its own title prompt as the only user message. Routing it stateless
      // keeps it from becoming a second "New Conversation" chat in Proton
      // (2-chats issue); OpenCode still gets its completion for the local
      // chat title.
      if (
        conversationId &&
        isAgentInternalTitleRequest(firstUserTurn?.content)
      ) {
        conversationId = undefined;
        logger.debug(
          "Agent-internal title request detected — running stateless",
        );
      }

      // ===== Build instructions (injected in LumoClient, not persisted) =====
      const prepared = tryPrepareTools(
        request.tools,
        request.tool_choice,
        request.instructions,
        undefined,
        turns.filter((t) => t.role === "user").length > 1,
      );
      if (!prepared.ok) {
        return sendInvalidRequest(
          res,
          prepared.message,
          "tool_choice",
          "invalid_tool_choice",
        );
      }
      // Server-executed skill tools: appended AFTER the client-tool prep so
      // they also fire on client-less native requests. The schemas ride the
      // clientTools wire channel; calls come back in result.clientToolCalls
      // and are executed + looped inside handleRequest.
      const augmented = augmentWithSkillTools(
        prepared.prepared,
        deps.skillRuntime,
        request.instructions,
      );
      request.tools = augmented.tools;
      const { instructions, injectInto } = augmented;

      // Per-request project routing (x-lumo-project), mirroring the
      // chat-completions route.
      const projectName = resolveProjectName(
        typeof req.headers["x-lumo-project"] === "string"
          ? (req.headers["x-lumo-project"] as string)
          : undefined,
      );

      persistInboundTurns(deps, conversationId, turns, projectName);

      // ===== STEP 6: Add to queue and process =====
      await handleRequest(
        req,
        res,
        deps,
        request,
        turns,
        conversationId,
        request.stream ?? false,
        instructions,
        injectInto,
        augmented.clientTools,
        projectName,
      );
    } catch (error) {
      respondToRouteError(res, error);
    }
  });

  return router;
}
