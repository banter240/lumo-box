/**
 * Fallback in-memory conversation store with LRU eviction
 *
 * This is the legacy store used when the primary ConversationStore
 * (Redux + IndexedDB) cannot be used (e.g., missing encryption keys).
 *
 * Manages active conversations and provides methods for:
 * - Creating/retrieving conversations
 * - Appending messages with deduplication
 * - Converting to Lumo Turn format
 * - Tracking dirty state for sync
 */

import { randomUUID } from "crypto";
import { logger } from "../../app/logger.js";
import { deterministicUUID } from "../../app/id-generator.js";
import { Role, ConversationStatus } from "@lumo/types.js";
import type { Turn, AssistantMessageData } from "../../lumo-client/types.js";

import {
  effectiveSaveTitle,
  findAppendableMessages,
  lastMessageId,
  persistableRole,
  semanticIdFor,
  serializeToolCall,
  turnsFromMessages,
} from "../append-helpers.js";
import { type MessageForStore } from "../types.js";
import type {
  ConversationId,
  ConversationState,
  Message,
  MessageId,
  SpaceId,
} from "../types.js";
import { getLogConfig } from "../../app/config.js";
import { getMetrics } from "../../app/metrics.js";

/** Max conversations to keep in memory (LRU eviction) */
const MAX_CONVERSATIONS = 100;

/**
 * Fallback in-memory conversation store
 *
 * @deprecated Use ConversationStore (Redux + IndexedDB) when possible.
 * This fallback will be removed in a future version.
 */
export class FallbackStore {
  conversations = new Map<ConversationId, ConversationState>();
  accessOrder: ConversationId[] = []; // LRU tracking
  maxConversations = MAX_CONVERSATIONS;
  defaultSpaceId: SpaceId;
  onDirtyCallback?: () => void;

  constructor() {
    this.defaultSpaceId = randomUUID();
    logger.info({ spaceId: this.defaultSpaceId }, "FallbackStore initialized");
  }

  /**
   * Set callback to be called when a conversation becomes dirty
   * Used by AutoSyncService to trigger sync scheduling
   */
  setOnDirtyCallback(callback: () => void): void {
    this.onDirtyCallback = callback;
    for (const view of this.projectViews.values()) {
      view.onDirtyCallback = callback;
    }
  }

  /** Lazily created per-project views over SHARED conversation storage:
   * project routing only tags NEW conversations with the project's space
   * (x-lumo-project parity with the primary store; no upstream spaces in
   * fallback mode, the space is bookkeeping-only). */
  private projectViews = new Map<string, FallbackStore>();
  private projectName?: string;

  forProject(projectName: string): FallbackStore {
    if (this.projectName === projectName) return this;
    let view = this.projectViews.get(projectName);
    if (!view) {
      const created = Object.create(FallbackStore.prototype) as FallbackStore;
      created.conversations = this.conversations;
      created.accessOrder = this.accessOrder;
      created.maxConversations = this.maxConversations;
      created.defaultSpaceId = randomUUID();
      created.projectName = projectName;
      created.projectViews = this.projectViews;
      created.onDirtyCallback = this.onDirtyCallback;
      view = created;
      this.projectViews.set(projectName, view);
    }
    return view!
  }

  /**
   * Get or create a conversation by ID
   */
  getOrCreate(id: ConversationId): ConversationState {
    let state = this.conversations.get(id);

    if (!state) {
      state = this.createEmptyState(id);
      this.conversations.set(id, state);
      getMetrics()?.conversationsCreatedTotal.inc();
      logger.debug({ conversationId: id }, "Created new conversation");
    }

    this.touchLRU(id);
    this.evictIfNeeded();

    return state;
  }

  /**
   * Get a conversation by ID (returns undefined if not found)
   */
  get(id: ConversationId): ConversationState | undefined {
    const state = this.conversations.get(id);
    if (state) {
      this.touchLRU(id);
    }
    return state;
  }

  /**
   * Check if a conversation exists
   */
  has(id: ConversationId): boolean {
    return this.conversations.has(id);
  }

  /**
   * Append messages from API request (with deduplication)
   *
   * @param id - Conversation ID
   * @param incoming - Messages from API request
   * @returns Array of newly added messages
   */
  appendMessages(id: ConversationId, incoming: MessageForStore[]): Message[] {
    const state = this.getOrCreate(id);

    const newMessages = findAppendableMessages(id, incoming, state.messages);
    if (newMessages.length === 0) {
      return [];
    }

    // Convert to Message format and append
    const now = new Date().toISOString();

    const addedMessages: Message[] = [];
    let parentId = lastMessageId(state.messages);

    for (const msg of newMessages) {
      // Persisted role: the Lumo API only has user/assistant RoleInts;
      // tool traffic is stored as speaker-role messages carrying the tool
      // JSON as content (same mapping as the primary store / sync codec).
      const persistRole = persistableRole(msg.role);
      // Use provided ID (for tool messages) or compute hash (for regular messages)
      const semanticId = semanticIdFor(persistRole, msg.content, msg.id);

      const message: Message = {
        id: randomUUID(),
        conversationId: id,
        createdAt: now,
        role: persistRole,
        parentId,
        status: "succeeded",
        content: msg.content,
        semanticId,
      };

      state.messages.push(message);
      addedMessages.push(message);
      parentId = message.id;
    }

    // Mark as dirty
    this.markDirty(state);
    state.metadata.updatedAt = new Date().toISOString();

    // Track metrics for new messages only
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
        totalCount: state.messages.length,
      },
      "Appended messages",
    );

    return addedMessages;
  }

  /**
   * Append an assistant response to a conversation.
   *
   * @param id - Conversation ID
   * @param messageData - Assistant message data (content, optional toolCall/toolResult)
   * @param status - Message status (default: succeeded)
   * @param semanticId - Optional semantic ID for deduplication
   * @returns The created message
   */
  appendAssistantResponse(
    id: ConversationId,
    messageData: AssistantMessageData,
    status: "succeeded" | "failed" = "succeeded",
    semanticId?: string,
  ): Message {
    const state = this.getOrCreate(id);
    const now = new Date();

    const parentId = lastMessageId(state.messages);

    const message: Message = {
      id: randomUUID(),
      conversationId: id,
      createdAt: now.toISOString(),
      role: Role.Assistant,
      parentId,
      status,
      content: messageData.content,
      toolCall: messageData.toolCall,
      toolResult: messageData.toolResult,
      semanticId: semanticIdFor(
        Role.Assistant,
        messageData.content,
        semanticId,
      ),
    };

    state.messages.push(message);
    this.markDirty(state);
    state.metadata.updatedAt = now.toISOString();
    state.status = ConversationStatus.COMPLETED;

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
   * Append tool calls as assistant messages.
   * Each tool call stored as separate message with JSON content.
   * Arguments are expected to already be normalized (via streaming-processor).
   *
   * NOTE: Currently unused. persistAssistantTurn() skips persistence when tool calls
   * are present, relying on the client returning the assistant message when responding with tool output.
   * (More robust as order of tool_calls & text may change)
   * Kept for potential future use if we change the persistence strategy.
   * (streaming tool processor should then return text & tool call blocks in order)
   */
  appendAssistantToolCalls(
    id: ConversationId,
    toolCalls: Array<{ name: string; arguments: string; call_id: string }>,
  ): void {
    for (const tc of toolCalls) {
      this.appendAssistantResponse(
        id,
        { content: serializeToolCall(tc) },
        "succeeded",
        tc.call_id,
      );
    }
  }

  /**
   * Append a single user message (CLI mode - no deduplication needed)
   */
  appendUserMessage(id: ConversationId, content: string): Message {
    const state = this.getOrCreate(id);
    const now = new Date();

    const parentId = lastMessageId(state.messages);

    const message: Message = {
      id: randomUUID(),
      conversationId: id,
      createdAt: now.toISOString(),
      role: Role.User,
      parentId,
      status: "succeeded",
      content,
      semanticId: semanticIdFor(Role.User, content),
    };

    state.messages.push(message);
    this.markDirty(state);
    state.metadata.updatedAt = now.toISOString();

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
   * Create a conversation from turns (for stateless /save commands).
   *
   * Generates a deterministic conversation ID from the title to allow
   * re-saving the same conversation without creating duplicates.
   *
   * @param turns - Turns to populate the conversation
   * @param title - Optional title (auto-generated if not provided)
   * @returns The created conversation ID and title
   */
  createFromTurns(
    turns: Turn[],
    title?: string,
  ): { conversationId: ConversationId; title: string } {
    const effectiveTitle = effectiveSaveTitle(turns, title);
    const conversationId = deterministicUUID(`save:${effectiveTitle}`);

    this.getOrCreate(conversationId);
    this.appendMessages(conversationId, turns);
    this.setTitle(conversationId, effectiveTitle);

    logger.info(
      { conversationId, title: effectiveTitle, turnCount: turns.length },
      "Created conversation from turns",
    );

    return { conversationId, title: effectiveTitle };
  }

  /**
   * Mark conversation as generating (for streaming)
   */
  setGenerating(id: ConversationId): void {
    const state = this.get(id);
    if (state) {
      state.status = ConversationStatus.GENERATING;
    }
  }

  /**
   * Update conversation title
   */
  setTitle(id: ConversationId, title: string): void {
    const state = this.get(id);
    if (state) {
      state.title = title;
      this.markDirty(state);
      state.metadata.updatedAt = new Date().toISOString();
    }
    logger.debug(
      `Set title for ${id}${getLogConfig().messageContent ? `: ${title}` : ""}`,
    );
  }

  /**
   * Convert conversation to Lumo Turn[] format for API call
   */
  toTurns(id: ConversationId): Turn[] {
    return turnsFromMessages(this.getMessages(id));
  }

  /**
   * Get all messages in a conversation
   */
  getMessages(id: ConversationId): Message[] {
    const state = this.conversations.get(id);
    return state?.messages ?? [];
  }

  /**
   * Get message by ID
   */
  getMessage(
    conversationId: ConversationId,
    messageId: MessageId,
  ): Message | undefined {
    const state = this.conversations.get(conversationId);
    return state?.messages.find((m) => m.id === messageId);
  }

  /**
   * Delete a conversation
   */
  delete(id: ConversationId): boolean {
    const existed = this.conversations.delete(id);
    if (existed) {
      this.accessOrder = this.accessOrder.filter((cid) => cid !== id);
      logger.debug({ conversationId: id }, "Deleted conversation");
    }
    return existed;
  }

  /**
   * Get all conversations (for iteration)
   */
  entries(): IterableIterator<[ConversationId, ConversationState]> {
    return this.conversations.entries();
  }

  /**
   * Get all dirty conversations (need sync)
   */
  getDirty(): ConversationState[] {
    return Array.from(this.conversations.values()).filter(
      (c) => c.dirty && !c.private,
    );
  }

  markPrivate(id: ConversationId): void {
    const state = this.conversations.get(id);
    if (state) {
      state.private = true;
      state.dirty = false;
    }
  }

  /**
   * Mark a conversation as synced
   */
  markSynced(id: ConversationId): void {
    const state = this.conversations.get(id);
    if (state) {
      state.dirty = false;
      state.lastSyncedAt = Date.now();
    }
  }

  /**
   * Mark a conversation as dirty (needs sync)
   */
  markDirtyById(id: ConversationId): void {
    const state = this.conversations.get(id);
    if (state) {
      this.markDirty(state);
    }
  }

  /**
   * Get store statistics
   */
  getStats(): {
    total: number;
    dirty: number;
    maxSize: number;
  } {
    return {
      total: this.conversations.size,
      dirty: this.getDirty().length,
      maxSize: this.maxConversations,
    };
  }

  // Private methods

  /**
   * Mark a conversation as dirty and notify callback
   */
  private markDirty(state: ConversationState): void {
    if (state.private) {
      return;
    }
    state.dirty = true;
    this.onDirtyCallback?.();
  }

  private createEmptyState(id: ConversationId): ConversationState {
    const now = new Date().toISOString();
    return {
      metadata: {
        id,
        spaceId: this.defaultSpaceId,
        createdAt: now,
        updatedAt: now,
        starred: false,
      },
      title: "New Conversation",
      status: ConversationStatus.COMPLETED,
      messages: [],
      dirty: true, // New conversations need sync
    };
  }

  private touchLRU(id: ConversationId): void {
    // Remove from current position
    const index = this.accessOrder.indexOf(id);
    if (index !== -1) {
      this.accessOrder.splice(index, 1);
    }
    // Add to end (most recently used)
    this.accessOrder.push(id);
  }

  private evictIfNeeded(): void {
    while (this.conversations.size > this.maxConversations) {
      // Evict least recently used
      const toEvict = this.accessOrder.shift();
      if (toEvict) {
        const state = this.conversations.get(toEvict);
        if (state?.dirty) {
          // Don't evict dirty conversations, move to end
          this.accessOrder.push(toEvict);
          logger.warn(
            {
              conversationId: toEvict,
              size: this.conversations.size,
            },
            "Skipping eviction of dirty conversation",
          );

          // If all are dirty, we have to evict anyway
          if (
            this.accessOrder.every((id) => this.conversations.get(id)?.dirty)
          ) {
            const forced = this.accessOrder.shift();
            if (forced) {
              this.conversations.delete(forced);
              logger.warn(
                { conversationId: forced },
                "Force-evicted dirty conversation",
              );
            }
            break;
          }
        } else {
          this.conversations.delete(toEvict);
          logger.debug(
            { conversationId: toEvict },
            "Evicted conversation from cache",
          );
        }
      }
    }
  }
}

/**
 * Generate an auto-title from turns.
 *
 * Unlike other auto-title generation (which uses Lumo to summarize),
 * this uses the first user message truncated to 50 chars.
 * Used for stateless /save where we don't have a Lumo-generated title.
 */
// Singleton instance
let fallbackStoreInstance: FallbackStore | null = null;

/**
 * Get the global FallbackStore instance
 */
export function getFallbackStore(): FallbackStore {
  if (!fallbackStoreInstance) {
    fallbackStoreInstance = new FallbackStore();
  }
  return fallbackStoreInstance;
}

/**
 * Reset the store (for testing)
 */
export function resetFallbackStore(): void {
  fallbackStoreInstance = null;
}
