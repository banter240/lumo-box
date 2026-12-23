/**
 * Message deduplication utilities
 *
 * OpenAI API sends full conversation history with each request.
 * We need to deduplicate to avoid storing duplicate messages.
 */

import { createHash } from 'crypto';
import { Role } from '@lumo/types.js';
import type { Message, MessageForStore } from './types.js';

/**
 * Compute hash for a message (role + content)
 */
export function hashMessage(role: Role, content: string): string {
    const data = `${role}:${content}`;
    return createHash('sha256').update(data, 'utf8').digest('hex');
}

/** Truncated-digest width of a semantic id. Semantic ids only ever compare
 * against each other, never serve as keys — 64 bits of sha256 is far beyond
 * collision-irrelevant for per-conversation dedup. Truncation keeps stored
 * message records small. */
export const SEMANTIC_ID_HEX_CHARS = 16;

/** THE semantic-id formula: a caller-supplied id wins, else the truncated
 * role+content hash. Everything (dedup walk, store append, history heal)
 * derives from this one function. */
export function semanticIdFor(
    role: Role,
    content: string | undefined,
    providedId?: string,
): string {
    return (
        providedId ??
        hashMessage(role, content ?? '').slice(0, SEMANTIC_ID_HEX_CHARS)
    );
}

/** Object-shaped wrapper around semanticIdFor for dedup call sites. */
export function semanticIdOf(msg: { id?: string; role: Role; content?: string }): string {
    return semanticIdFor(msg.role, msg.content, msg.id);
}

export {
  findNewMessages,
  isValidContinuation,
  findCompactionAlignment,
  detectBranching,
} from "./alignment.js";
