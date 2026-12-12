/**
 * Conversation Store
 *
 * Primary conversation storage using Redux + IndexedDB for persistence.
 *
 * Architecture:
 * - Redux store holds in-memory state (conversations, messages)
 * - IndexedDB provides local persistence (via indexeddbshim -> SQLite)
 * - Sagas handle async operations (sync to server, load from IDB)
 *
 * Type mapping:
 * - lumo-box's Message -> upstream's Message (similar structure, different createdAt type)
 * - lumo-box's ConversationState -> upstream's Conversation + messages
 */

import { randomUUID } from "crypto";

import { deterministicUUID } from "../app/id-generator.js";
import { logger } from "../app/logger.js";
import { getMetrics } from "../app/metrics.js";
import type { AssistantMessageData, Turn } from "../lumo-client/types.js";

import {
  effectiveSaveTitle,
  findAppendableMessages,
  lastMessageId,
  persistableRole,
  semanticIdFor,
  serializeToolCall,
  turnsFromMessages,
} from "./append-helpers.js";
import { findOrCreateSpace } from "./spaces.js";
import type {
  ConversationId,
  ConversationState,
  Message,
  MessageId,
  MessageForStore,
  SpaceId,
} from "./types.js";

// Upstream imports
import {
  selectConversationById,
  selectMessagesByConversationId,
} from "@lumo/redux/selectors.js";
import {
  addConversation,
  changeConversationTitle,
  locallyDeleteConversationFromLocalRequest,
  pushConversationRequest,
  updateConversationStatus,
} from "@lumo/redux/slices/core/conversations.js";
import {
  addMessage,
  finishMessage,
  pushMessageRequest,
} from "@lumo/redux/slices/core/messages.js";
import type { LumoStore } from "@lumo/redux/store.js";
import type {
  Conversation as UpstreamConversation,
  Message as UpstreamMessage,
} from "@lumo/types.js";
import { ConversationStatus, Role } from "@lumo/types.js";

/**
 * Convert upstream Message to lumo-box Message
 *
 * @param semanticIdMap - Optional map of messageId -> semanticId for deduplication.
 *   If not provided or missing entry, falls back to hash of role+content.
 */
function fromUpstreamMessage(
  msg: UpstreamMessage,
  conversationId: ConversationId,
  semanticIdMap?: Map<string, string>,
): Message {
  // Use cached semanticId if available, otherwise compute from content
  const semanticId = semanticIdFor(
    msg.role,
    msg.content,
    semanticIdMap?.get(msg.id),
  );

  return {
    ...msg,
    semanticId,
  };
}

/**
 * Convert lumo-box ConversationState from upstream Conversation + messages
 *
 * @param semanticIdMap - Optional map of messageId -> semanticId for deduplication
 */
function toConversationState(
  conv: UpstreamConversation,
  messages: UpstreamMessage[],
  semanticIdMap?: Map<string, string>,
): ConversationState {
  return {
    metadata: {
      id: conv.id,
      spaceId: conv.spaceId,
      createdAt: conv.createdAt,
      updatedAt: conv.updatedAt,
      starred: conv.starred ?? false,
    },
    title: conv.title,
    status:
      conv.status === ConversationStatus.GENERATING
        ? ConversationStatus.GENERATING
        : ConversationStatus.COMPLETED,
    messages: messages.map((m) =>
      fromUpstreamMessage(m, conv.id, semanticIdMap),
    ),
    dirty: false, // Upstream uses IDB dirty flag, not in-memory
  };
}

/**
 * Upstream-backed ConversationStore
 *
 * Implements the same interface as the in-memory ConversationStore but uses
 * Redux + IndexedDB for persistence.
 */
export class ConversationStore {
  private store: LumoStore;
  private spaceId: SpaceId;
  private onDirtyCallback?: () => void;

  /**
   * Map of messageId (UUID) -> semanticId for deduplication.
   *
   * SemanticIds are used to deduplicate messages across requests:
   * - For tool messages: semanticId = call_id (provided by client)
   * - For regular messages: semanticId = hash(role + content)
   *
   * This map is needed because:
   * - Upstream Redux messages don't store semanticId (not in WebClient schema)
   * - Tool message call_ids can't be recovered from content
   * - Regular messages could be recomputed, but map is simpler and consistent
   *
   * The map is in-memory only (not persisted). After restart:
   * - Fresh requests provide fresh call_ids for tool messages
   * - Regular message hashes can be recomputed from content
   */
  private semanticIdMap: Map<string, string> = new Map();

  private projectName: string | undefined;

  constructor(store: LumoStore, spaceId: SpaceId, projectName?: string) {
    this.store = store;
    this.spaceId = spaceId;
    this.projectName = projectName;
    logger.info({ spaceId, projectName }, "ConversationStore initialized");
  }

  /**
   * Set callback to be called when a conversation becomes dirty
   */
  setOnDirtyCallback(callback: () => void): void {
    this.onDirtyCallback = callback;
    // Late registration reaches already-created project views too.
    for (const view of this.projectViews.values()) {
      view.setOnDirtyCallback(callback);
    }
  }

  /** Lazily created per-project views over the SAME Redux store: each agent
   * project (x-lumo-project header / opencode cwd) gets its own space, and
   * new conversations started under that project land in it. Conversations
   * already stored keep their original space — only new ones are placed. */
  private projectViews = new Map<string, ConversationStore>();

  forProject(projectName: string): ConversationStore {
    if (this.projectName === projectName) return this;
    const view = this.projectViews.get(projectName);
    // Cached view is only valid while its space still exists in state —
    // a reconcile pull may have deleted it (user removed it remotely).
    if (view && this.spaceExists(view.spaceId)) return view;
    const spaceId = findOrCreateSpace(this.store, projectName);
    const fresh = new ConversationStore(this.store, spaceId, projectName);
    if (this.onDirtyCallback) {
      fresh.setOnDirtyCallback(this.onDirtyCallback);
    }
    this.projectViews.set(projectName, fresh);
    return fresh;
  }

  /** Whether the space is still present (not reconciled away). */
  private spaceExists(spaceId: SpaceId): boolean {
    const state = this.store.getState() as { spaces?: Record<string, unknown> };
    return Boolean(state.spaces?.[spaceId]);
  }

  /**
   * Get or create a conversation by ID
   */
  getOrCreate(id: ConversationId): ConversationState {
    const state = this.store.getState();
    let conv = selectConversationById(id)(state);

    if (!conv) {
      // Create new conversation
      const now = new Date().toISOString();
      const newConv: UpstreamConversation = {
        id,
        spaceId: this.spaceId,
        createdAt: now,
        updatedAt: now,
        title: "New Conversation",
        status: ConversationStatus.COMPLETED,
      };

      this.store.dispatch(addConversation(newConv));
      // Request push to server/IDB
      this.store.dispatch(pushConversationRequest({ id }));
      conv = newConv;

      getMetrics()?.conversationsCreatedTotal.inc();
      logger.debug({ conversationId: id }, "Created new conversation");
    }

    // Get messages for this conversation
    const messages = Object.values(
      selectMessagesByConversationId(id)(this.store.getState()),
    );

    return toConversationState(conv, messages, this.semanticIdMap);
  }

  /**
   * Get a conversation by ID (returns undefined if not found)
   */
  get(id: ConversationId): ConversationState | undefined {
    const state = this.store.getState();
    const conv = selectConversationById(id)(state);

    if (!conv) {
      return undefined;
    }

    const messages = Object.values(selectMessagesByConversationId(id)(state));

    return toConversationState(conv, messages, this.semanticIdMap);
  }

  /**
   * Check if a conversation exists
   */
  has(id: ConversationId): boolean {
    const state = this.store.getState();
    return selectConversationById(id)(state) !== undefined;
  }

  /**
   * Append messages from API request (with deduplication)
   */
  appendMessages(id: ConversationId, incoming: MessageForStore[]): Message[] {
    const convState = this.getOrCreate(id);

    // Find new messages (validate continuation, dedupe)
    const newMessages = findAppendableMessages(
      id,
      incoming,
      convState.messages,
    );
    if (newMessages.length === 0) {
      return [];
    }

    // Convert to Message format and dispatch to Redux
    const now = new Date();
    let parentId = lastMessageId(convState.messages);

    const addedMessages: Message[] = [];

    for (const msg of newMessages) {
      const messageId = randomUUID();
      const persistRole = persistableRole(msg.role);
      const semanticId = semanticIdFor(persistRole, msg.content, msg.id);

      // Store semanticId in map for later retrieval
      this.semanticIdMap.set(messageId, semanticId);

      // Dispatch to Redux
      this.store.dispatch(
        addMessage({
          id: messageId,
          conversationId: id,
          createdAt: now.toISOString(),
          role: persistRole,
          parentId,
          status: "succeeded",
        }),
      );

      // If there's content, finish the message with it
      if (msg.content) {
        this.store.dispatch(
          finishMessage({
            messageId,
            conversationId: id,
            spaceId: this.spaceId,
            content: msg.content,
            status: "succeeded",
            role: persistRole,
          }),
        );
      }

      // Request push to server
      this.store.dispatch(pushMessageRequest({ id: messageId }));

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

      addedMessages.push(message);
      parentId = messageId;
    }

    this.notifyDirty();

    // Track metrics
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
        totalCount: convState.messages.length + addedMessages.length,
      },
      "Appended messages",
    );

    return addedMessages;
  }

  /**
   * Append an assistant response to a conversation
   */
  appendAssistantResponse(
    id: ConversationId,
    messageData: AssistantMessageData,
    status: "succeeded" | "failed" = "succeeded",
    semanticId?: string,
  ): Message {
    const convState = this.getOrCreate(id);
    const now = new Date();
    const messageId = randomUUID();
    const effectiveSemanticId = semanticIdFor(
      Role.Assistant,
      messageData.content,
      semanticId,
    );

    // Store semanticId in map for later retrieval
    this.semanticIdMap.set(messageId, effectiveSemanticId);

    const lastMessage = convState.messages[convState.messages.length - 1];
    const parentId = lastMessage?.id;

    // Dispatch to Redux
    this.store.dispatch(
      addMessage({
        id: messageId,
        conversationId: id,
        createdAt: now.toISOString(),
        role: Role.Assistant,
        parentId,
        status,
      }),
    );

    this.store.dispatch(
      finishMessage({
        messageId,
        conversationId: id,
        spaceId: this.spaceId,
        content: messageData.content,
        status,
        role: Role.Assistant,
      }),
    );

    // Request push to server
    this.store.dispatch(pushMessageRequest({ id: messageId }));

    this.notifyDirty();

    // Update conversation status
    this.store.dispatch(
      updateConversationStatus({
        id,
        status: ConversationStatus.COMPLETED,
      }),
    );

    const message: Message = {
      id: messageId,
      conversationId: id,
      createdAt: now.toISOString(),
      role: Role.Assistant,
      parentId,
      status,
      content: messageData.content,
      toolCall: messageData.toolCall,
      toolResult: messageData.toolResult,
      semanticId: effectiveSemanticId,
    };

    getMetrics()?.messagesTotal.inc({ role: Role.Assistant });

    logger.debug(
      {
        conversationId: id,
        messageId,
        contentLength: messageData.content.length,
        hasToolCall: !!messageData.toolCall,
        hasToolResult: !!messageData.toolResult,
      },
      "Appended assistant response",
    );

    return message;
  }

  /**
   * Append tool calls as assistant messages (currently unused)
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
   * Append a single user message (CLI mode)
   */
  appendUserMessage(id: ConversationId, content: string): Message {
    const convState = this.getOrCreate(id);
    const now = new Date();
    const messageId = randomUUID();
    const semanticId = semanticIdFor(Role.User, content);

    // Store semanticId in map for later retrieval
    this.semanticIdMap.set(messageId, semanticId);

    const lastMessage = convState.messages[convState.messages.length - 1];
    const parentId = lastMessage?.id;

    // Dispatch to Redux
    this.store.dispatch(
      addMessage({
        id: messageId,
        conversationId: id,
        createdAt: now.toISOString(),
        role: Role.User,
        parentId,
        status: "succeeded",
      }),
    );

    this.store.dispatch(
      finishMessage({
        messageId,
        conversationId: id,
        spaceId: this.spaceId,
        content,
        status: "succeeded",
        role: Role.User,
      }),
    );

    // Request push to server
    this.store.dispatch(pushMessageRequest({ id: messageId }));

    this.notifyDirty();

    const message: Message = {
      id: messageId,
      conversationId: id,
      createdAt: now.toISOString(),
      role: Role.User,
      parentId,
      status: "succeeded",
      content,
      semanticId,
    };

    logger.debug(
      {
        conversationId: id,
        messageId,
        contentLength: content.length,
      },
      "Appended user message",
    );

    return message;
  }

  /**
   * Create a conversation from turns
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
   * Mark conversation as generating
   */
  setGenerating(id: ConversationId): void {
    if (this.has(id)) {
      this.store.dispatch(
        updateConversationStatus({
          id,
          status: ConversationStatus.GENERATING,
        }),
      );
      this.store.dispatch(pushConversationRequest({ id }));
    }
  }

  /**
   * Update conversation title
   */
  setTitle(id: ConversationId, title: string): void {
    if (this.has(id)) {
      this.store.dispatch(
        changeConversationTitle({
          id,
          spaceId: this.spaceId,
          title,
          persist: true,
        }),
      );
      this.store.dispatch(pushConversationRequest({ id }));
      this.notifyDirty();
    }
    logger.debug({ conversationId: id }, "Set title");
  }

  /**
   * Convert conversation to Lumo Turn[] format
   */
  toTurns(id: ConversationId): Turn[] {
    return turnsFromMessages(this.getMessages(id));
  }

  /**
   * Get all messages in a conversation
   */
  getMessages(id: ConversationId): Message[] {
    const state = this.store.getState();
    const messages = selectMessagesByConversationId(id)(state);
    return Object.values(messages)
      .map((m) => fromUpstreamMessage(m, id, this.semanticIdMap))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /**
   * Get message by ID
   */
  getMessage(
    conversationId: ConversationId,
    messageId: MessageId,
  ): Message | undefined {
    const state = this.store.getState();
    const msg = state.messages[messageId];
    if (msg && msg.conversationId === conversationId) {
      return fromUpstreamMessage(msg, conversationId, this.semanticIdMap);
    }
    return undefined;
  }

  /**
   * Delete a conversation
   */
  delete(id: ConversationId): boolean {
    if (this.has(id)) {
      // Use saga action to handle Redux + IDB + remote sync
      this.store.dispatch(locallyDeleteConversationFromLocalRequest(id));
      logger.debug({ conversationId: id }, "Deleted conversation");
      return true;
    }
    return false;
  }

  /**
   * Get all conversations (for iteration)
   */
  *entries(): IterableIterator<[ConversationId, ConversationState]> {
    const state = this.store.getState();
    for (const [id, conv] of Object.entries(state.conversations)) {
      const messages = Object.values(selectMessagesByConversationId(id)(state));
      yield [id, toConversationState(conv, messages)];
    }
  }

  /**
   * Get all dirty conversations
   *
   * Note: Upstream uses IDB dirty flag, not in-memory. This returns empty
   * since sagas handle sync automatically.
   */
  getDirty(): ConversationState[] {
    // Upstream sagas handle dirty tracking via IDB
    // Return empty array since we don't track dirty in-memory
    return [];
  }

  /**
   * Mark a conversation as synced (no-op for upstream)
   */
  markSynced(_id: ConversationId): void {
    // Upstream sagas handle sync marking via IDB
  }

  /**
   * Mark a conversation as dirty
   */
  markDirtyById(_id: ConversationId): void {
    // Upstream sagas handle dirty tracking via IDB
    this.notifyDirty();
  }

  /**
   * Get store statistics
   */
  getStats(): {
    total: number;
    dirty: number;
  } {
    const state = this.store.getState();
    return {
      total: Object.keys(state.conversations).length,
      dirty: 0, // Upstream uses IDB dirty flag
    };
  }

  // Private methods

  private notifyDirty(): void {
    this.onDirtyCallback?.();
  }
}
