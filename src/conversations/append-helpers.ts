/**
 * Pure append/dedup helpers shared by both ConversationStore backends.
 *
 * Persistence differs (Redux+IndexedDB vs in-memory LRU); the append
 * math — continuation validation, dedup, semantic ids, titles — does not.
 */

import { randomUUID } from "crypto";

import { Role } from "@lumo/types.js";
import { logger } from "../app/logger.js";
import { getMetrics } from "../app/metrics.js";
import { persistableRole } from "./role-mapping.js";
export { persistableRole };
import {
  findNewMessages,
  hashMessage,
  SEMANTIC_ID_HEX_CHARS,
  isValidContinuation,
} from "./deduplication.js";
import type { ConversationId, Message, MessageForStore } from "./types.js";
import type { Turn } from "../lumo-client/types.js";

/** Title from the first user turn, else a timestamp fallback. */
export function generateAutoTitle(turns: Turn[]): string {
  const firstUserTurn = turns.find((t) => t.role === Role.User);
  if (firstUserTurn?.content) {
    const content = firstUserTurn.content.trim();
    return content.length > 50 ? content.slice(0, 47) + "..." : content;
  }
  const timestamp = new Date().toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  return `Chat (${timestamp})`;
}

/** Trimmed save title, auto-generated from turns when absent. */
export function effectiveSaveTitle(turns: Turn[], title?: string): string {
  return title?.trim().substring(0, 100) || generateAutoTitle(turns);
}

/** semanticId from a provided id (tool messages) or a role+content hash. */
export function semanticIdFor(
  role: Role,
  content: string | undefined,
  providedId?: string,
): string {
  return (
    providedId ??
    hashMessage(role, content ?? "").slice(0, SEMANTIC_ID_HEX_CHARS)
  );
}

/** Parent of a new message: the last stored message, if any. */
export function lastMessageId(messages: Message[]): string | undefined {
  return messages[messages.length - 1]?.id;
}

/** Tool-call payloads persist as function_call JSON in assistant turns. */
export function serializeToolCall(tc: {
  call_id: string;
  name: string;
  arguments: string;
}): string {
  return JSON.stringify({
    type: "function_call",
    call_id: tc.call_id,
    name: tc.name,
    arguments: tc.arguments,
  });
}

/** Continuation validation + dedup. Returns [] when nothing is new. */
export function findAppendableMessages(
  id: ConversationId,
  incoming: MessageForStore[],
  stored: Message[],
): MessageForStore[] {
  const validation = isValidContinuation(incoming, stored);
  if (!validation.valid) {
    getMetrics()?.invalidContinuationsTotal.inc();
    logger.warn(
      {
        conversationId: id,
        reason: validation.reason,
        incomingCount: incoming.length,
        storedCount: stored.length,
        ...validation.debugInfo,
      },
      "Invalid conversation continuation",
    );
    // Continue anyway; the log keeps the mismatch visible.
  }

  const newMessages = findNewMessages(incoming, stored);
  if (newMessages.length === 0) {
    logger.debug({ conversationId: id }, "No new messages to append");
  }
  return newMessages;
}

/** Messages as Lumo turns. */
export function turnsFromMessages(messages: Message[]): Turn[] {
  return messages.map(({ role, content }) => ({
    role,
    content: content ?? "",
  }));
}

/**
 * Structural contract both store backends satisfy for the shared
 * method bodies below. Keeps the backends decoupled (no inheritance:
 * the fallback must stay usable when the primary stack is broken)
 * while the identical logic lives once.
 */
export interface AppendCapableStore {
  getOrCreate(id: string): unknown;
  appendMessages(id: string, turns: unknown[]): unknown[];
  setTitle(id: string, title: string): void;
  appendAssistantResponse(
    id: string,
    data: { content: string },
    status: "succeeded" | "failed",
    semanticId?: string,
  ): unknown;
}

/**
 * View of a conversation plus the backend-specific persistence hook.
 * Both store backends share the append math; only how a message lands
 * in storage differs (Redux dispatches vs in-memory push + markDirty),
 * so it is injected as a callback.
 */
export interface AppendContext<S> {
  store: S;
  /** Backend id for logging. */
  conversationId: ConversationId;
  /** Already-loaded conversation state (messages array). */
  messages: Message[];
  /** Persist one built message; returns the id to chain as parentId. */
  persist(message: Message): string;
}

/**
 * Shared implementation of appendMessages: continuation validation,
 * dedup, semantic ids, role collapse, metrics, logging.
 */
export function appendMessagesImpl<S>(
  ctx: AppendContext<S>,
  incoming: MessageForStore[],
): Message[] {
  const { conversationId: id, messages: stored } = ctx;
  const newMessages = findAppendableMessages(id, incoming, stored);
  if (newMessages.length === 0) {
    return [];
  }

  const now = new Date();
  let parentId = lastMessageId(stored);

  const addedMessages: Message[] = [];

  for (const msg of newMessages) {
    const messageId = randomUUID();
    const persistRole = persistableRole(msg.role);
    const semanticId = semanticIdFor(persistRole, msg.content, msg.id);

    const message: Message = {
      id: messageId,
      conversationId: id,
      createdAt: now.toISOString(),
      role: persistRole,
      parentId,
      status: "succeeded",
      content: msg.content,
      semanticId,
    };

    const persistedId = ctx.persist(message);
    if (persistedId) {
      message.id = persistedId;
    }
    addedMessages.push(message);
    parentId = message.id;
  }

  const metrics = getMetrics();
  if (metrics) {
    for (const msg of addedMessages) {
      metrics.messagesTotal.inc({ role: msg.role });
    }
  }

  logger.debug(
    {
      conversationId: id,
      addedCount: addedMessages.length,
      totalCount: stored.length + addedMessages.length,
    },
    "Appended messages",
  );

  return addedMessages;
}

/**
 * Shared implementation of appendAssistantResponse: semantic id, parent
 * chaining, metrics, logging. The backend persists the built message
 * through ctx.persist.
 */
export function appendAssistantResponseImpl<S>(
  ctx: AppendContext<S>,
  messageData: { content: string; toolCall?: string; toolResult?: string },
  status: "succeeded" | "failed",
  semanticId?: string,
): Message {
  const { conversationId: id } = ctx;
  const now = new Date();
  const effectiveSemanticId = semanticIdFor(
    Role.Assistant,
    messageData.content,
    semanticId,
  );

  const message: Message = {
    id: randomUUID(),
    conversationId: id,
    createdAt: now.toISOString(),
    role: Role.Assistant,
    parentId: lastMessageId(ctx.messages),
    status,
    content: messageData.content,
    toolCall: messageData.toolCall,
    toolResult: messageData.toolResult,
    semanticId: effectiveSemanticId,
  };

  // Backends may substitute the id (e.g. dispatch under their own UUID);
  // the returned message must report what was actually persisted.
  const persistedId = ctx.persist(message);
  if (persistedId && persistedId !== message.id) {
    message.id = persistedId;
  }

  getMetrics()?.messagesTotal.inc({ role: Role.Assistant });

  logger.debug(
    {
      conversationId: id,
      messageId: message.id,
      contentLength: messageData.content.length,
      hasToolCall: !!messageData.toolCall,
      hasToolResult: !!messageData.toolResult,
    },
    "Appended assistant response",
  );

  return message;
}

/**
 * Shared implementation of appendUserMessage (CLI mode): semantic id,
 * parent chaining, logging.
 */
export function appendUserMessageImpl<S>(
  ctx: AppendContext<S>,
  content: string,
): Message {
  const { conversationId: id } = ctx;
  const now = new Date();

  const message: Message = {
    id: randomUUID(),
    conversationId: id,
    createdAt: now.toISOString(),
    role: Role.User,
    parentId: lastMessageId(ctx.messages),
    status: "succeeded",
    content,
    semanticId: semanticIdFor(Role.User, content),
  };

  // Backends may substitute the id; mirror what was actually persisted.
  const persistedId = ctx.persist(message);
  if (persistedId && persistedId !== message.id) {
    message.id = persistedId;
  }

  logger.debug(
    {
      conversationId: id,
      messageId: message.id,
      contentLength: content.length,
    },
    "Appended user message",
  );

  return message;
}

/**
 * Shared implementation of appendAssistantToolCalls: one assistant
 * message per tool call, JSON-serialized, keyed by call_id.
 */
export function appendAssistantToolCallsImpl<S extends AppendCapableStore>(
  store: S,
  id: string,
  toolCalls: Array<{ name: string; arguments: string; call_id: string }>,
): void {
  for (const tc of toolCalls) {
    store.appendAssistantResponse(
      id,
      { content: serializeToolCall(tc) },
      "succeeded",
      tc.call_id,
    );
  }
}

/**
 * Shared implementation of createFromTurns: deterministic id from the
 * effective title, populate, set title, log.
 */
export function createFromTurnsImpl<S extends AppendCapableStore>(
  store: S,
  deterministicUUID: (input: string) => string,
  turns: Turn[],
  title?: string,
): { conversationId: string; title: string } {
  const effectiveTitle = effectiveSaveTitle(turns, title);
  const conversationId = deterministicUUID(`save:${effectiveTitle}`);

  store.getOrCreate(conversationId);
  store.appendMessages(conversationId, turns);
  store.setTitle(conversationId, effectiveTitle);

  logger.info(
    { conversationId, title: effectiveTitle, turnCount: turns.length },
    "Created conversation from turns",
  );

  return { conversationId, title: effectiveTitle };
}
