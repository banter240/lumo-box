import type { AttachmentMap } from '../redux/slices/core/attachments';
import type { MessageMap } from '../redux/slices/core/messages';
import type { Conversation, ConversationId, Space } from '../types';

/**
 * Node shim for the React guest-migration hook. Only the payload type is used
 * here (by the guestMigration slice/saga); the browser hook itself migrates
 * guest-session data out of localStorage.
 */
export interface GuestMigrationData {
    conversation: Conversation | undefined;
    messages: MessageMap;
    attachments: AttachmentMap;
    space: Space | undefined;
    activeConversationId?: ConversationId;
    timestamp: number;
}
