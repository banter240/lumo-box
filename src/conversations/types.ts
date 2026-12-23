/**
 * Persistence types for conversation storage
 * Compatible with Proton Lumo webclient format
 */

// Import types from upstream @lumo
import type { ConversationId, MessageId, SpaceId, ProjectSpacePriv, ConversationPriv, MessagePub, ConversationPub, Role } from '@lumo/types.js';
import { ConversationStatus } from '@lumo/types.js';
import type { RemoteId } from '@lumo/remote/types.ts';
import type { WireImage } from '@lumo/types-api.js';

// Re-export types for consumers
export type { ConversationId, MessageId, SpaceId, RemoteId, ProjectSpacePriv, ConversationPriv, MessagePub, ConversationPub };

/** Default title stamped on a freshly created conversation, matching the
 * upstream webapp's initial conversation title. Request-prep compares
 * against it to decide whether a (synced) conversation still deserves a
 * server-generated title, so the setter and the checker must share this
 * constant — a drifted literal would silently break title generation. */
export const NEW_CONVERSATION_TITLE = "New Conversation";

/**
 * Full conversation record
 */
export interface Conversation extends ConversationPub {
    title: string;              // Decrypted
    status: ConversationStatus;
}

/**
 * Message private data (encrypted)
 *
 * Content is optional to match Proton's model where tool_call/tool_result
 * messages may have no content (just toolCall/toolResult fields).
 * Currently we serialize everything to content, but this allows future
 * upstream native tool storage.
 *
 * WebClient also has: attachments?: ShallowAttachment[], contextFiles?: AttachmentId[]
 * We don't handle attachments yet.
 *
 * Tool calls (native tools like web_search, weather):
 * - Legacy: Single tool call stored in `toolCall` (JSON string) and `toolResult` (JSON string),
 *   with the synthesized response in `content`. All in the same assistant message.
 * - v2: Multiple/interleaved tool calls use `blocks?: ContentBlock[]` where ContentBlock is
 *   TextBlock | ToolCallBlock | ToolResultBlock. We don't support this yet - would need to
 *   check if the API returns this format or if it requires a different endpoint.
 */
export interface MessagePrivate {
    content?: string;
    context?: string;
    toolCall?: string;          // JSON string of tool call (legacy, single tool)
    toolResult?: string;        // JSON string of tool result (legacy, single tool)
    // blocks?: ContentBlock[]; // v2: interleaved text/tool_call/tool_result blocks (not yet supported)
    semanticId?: string;        // For deduplication (call_id for tools, hash for regular). Not synced.
}

/**
 * Full message record
 */
export interface Message extends MessagePub, MessagePrivate { }

/**
 * In-memory conversation state
 */
export interface ConversationState {
    metadata: ConversationPub;
    title: string;
    status: ConversationStatus;
    messages: Message[];
    // Sync tracking
    dirty: boolean;             // Needs sync to server
    private?: boolean;          // /private: keep local, do not sync
    remoteId?: RemoteId;        // Server-assigned ID (if synced)
    lastSyncedAt?: number;      // Last successful sync timestamp
}

/**
 * ID mapping between local and remote
 */
export interface IdMapEntry {
    localId: string;
    remoteId: RemoteId;
    type: 'space' | 'conversation' | 'message';
}
/**
 * Incoming message format from API
 */

export interface MessageForStore {
    role: Role;
    content?: string;
    id?: string; // Semantic ID for deduplication (call_id for tools)
    images?: WireImage[]; // Image input (sent to Lumo, not persisted)
}
