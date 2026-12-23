/**
 * Message deduplication utilities
 *
 * OpenAI API sends full conversation history with each request.
 * We need to deduplicate to avoid storing duplicate messages.
 */

import { createHash } from 'crypto';
import { Role } from '@lumo/types.js';
import type { Message, MessageForStore } from './types.js';
import { persistableRole } from './role-mapping.js';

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
 * message records small. Must match semanticIdFor() in append-helpers.ts. */
export const SEMANTIC_ID_HEX_CHARS = 16;

/** Semantic id computed the same way every dedup call site does: caller
 * supplied id wins, else the truncated role+content hash. Single source of
 * truth for findNewMessages / isValidContinuation / findCompactionAlignment /
 * detectBranching so the truncation width can never drift between them. */
export function semanticIdOf(msg: { id?: string; role: Role; content?: string }): string {
    return msg.id ?? hashMessage(msg.role, msg.content ?? '').slice(0, SEMANTIC_ID_HEX_CHARS);
}

interface MessageFingerprint {
    hash: string;               // SHA-256 of role + content
    role: Role;
    index: number;              // Position in conversation
}

/**
 * Create fingerprint for a message
 */
export function createFingerprint(
    role: Role,
    content: string,
    index: number
): MessageFingerprint {
    return {
        hash: hashMessage(role, content),
        role,
        index,
    };
}

/**
 * Create fingerprints for stored messages
 */
export function fingerprintMessages(messages: Message[]): MessageFingerprint[] {
    return messages.map((msg, index) => createFingerprint(
        msg.role,
        msg.content ?? '',
        index
    ));
}

/**
 * Find new messages that aren't already stored
 *
 * Strategy:
 * 1. Build set of stored semantic IDs (cached on messages)
 * 2. Match by sequence using semantic IDs
 * 3. Return incoming messages after the matching prefix
 */
export function findNewMessages(
    incoming: MessageForStore[],
    stored: Message[]
): MessageForStore[] {
    if (stored.length === 0) {
        return incoming;
    }

    if (incoming.length === 0) {
        return [];
    }

    // Build set of stored semantic IDs (already cached on messages), keyed
    // the same rollenpräfixierte way as the incoming loop below.
    const storedIds = new Set<string>();
    for (const msg of stored) {
        if (msg.semanticId) {
            storedIds.add(`${persistableRole(msg.role)}:${msg.semanticId}`);
        }
    }

    // Find where incoming messages diverge from stored (same rollenpräfixierte
    // key format the storedIds set uses)
    let matchedCount = 0;
    for (let i = 0; i < Math.min(stored.length, incoming.length); i++) {
        const incomingMsg = incoming[i];

        // Compute semantic ID for incoming message
        const incomingKey = `${persistableRole(incomingMsg.role)}:${semanticIdOf(incomingMsg)}`;

        if (storedIds.has(incomingKey)) {
            matchedCount++;
        } else {
            // Divergence found - stop matching
            break;
        }
    }

    // Sequence match broke at index 0: could be an agent compaction
    // reset ([summary, retained tail, new]) rather than a plain branch.
    // Re-anchor onto the retained tail so only summary + truly-new
    // messages persist; without this every compaction appends the whole
    // compacted history on top of the stored one (duplicates).
    if (matchedCount === 0) {
        const alignment = findCompactionAlignment(incoming, stored);
        if (alignment) {
            const afterTail = incoming.slice(alignment.summaryEnd + alignment.tailLength);
            return [...incoming.slice(0, alignment.summaryEnd), ...afterTail];
        }
    }

    // Everything after the positional match is filtered by SET membership,
    // not position: once a single mid-history mismatch exists (e.g. the store
    // kept a malformed tool fence while the client replay carries the
    // "[System] …" stub the box actually emitted), the positional walk stops
    // there and would re-append the entire post-divergence span every round,
    // growing the store faster than the client view. The set filter keeps genuinely-new messages (whose ids
    // are absent from the store) in order and drops client replays of
    // messages the store already has elsewhere.
    //
    // Guard rails:
    //  - Only active when a shared prefix exists (matchedCount > 0): a
    //    zero-prefix incoming list is a branch/restart — positional context
    //    is all we have, set-filtering would wrongly swallow legitimate
    //    repeats of same-hash messages.
    //  - Keys carry the ROLE: tool result and tool call may legitimately
    //    share a call_id (MessageForStore.id) with opposite roles; a plain
    //    id key would drop the result.
    if (matchedCount === 0) {
        return incoming.slice(matchedCount);
    }
    const appendable: MessageForStore[] = [];
    const batchSeen = new Set<string>();
    for (let i = matchedCount; i < incoming.length; i++) {
        const msg = incoming[i];
        const key = `${persistableRole(msg.role)}:${semanticIdOf(msg)}`;
        if (storedIds.has(key) || batchSeen.has(key)) continue;
        batchSeen.add(key);
        appendable.push(msg);
    }
    return appendable;
}

/**
 * Check if incoming messages are a valid continuation of stored conversation
 *
 * Valid if:
 * - Incoming starts with the same messages as stored (prefix match by semantic ID)
 * - Or incoming is entirely new (stored is empty)
 */
export function isValidContinuation(
    incoming: MessageForStore[],
    stored: Message[]
): { valid: boolean; reason?: string; debugInfo?: { storedMsg?: string; incomingMsg?: string } } {
    if (stored.length === 0) {
        return { valid: true };
    }

    if (incoming.length < stored.length) {
        return {
            valid: false,
            reason: 'Incoming has fewer messages than stored - possible history truncation'
        };
    }

    // Check if incoming starts with the same messages (using semantic IDs)
    for (let i = 0; i < stored.length; i++) {
        const storedSemanticId = stored[i].semanticId;
        const incomingSemanticId = semanticIdOf(incoming[i]);

        if (storedSemanticId !== incomingSemanticId) {
            return {
                valid: false,
                reason: `Message mismatch at index ${i} - history may have been modified`,
                debugInfo: {
                    storedMsg: `${stored[i].role}: ${stored[i].content ?? ''}`,
                    incomingMsg: `${incoming[i].role}: ${incoming[i].content ?? ''}`,
                }
            };
        }
    }

    return { valid: true };
}

/**
 * Detect an agent-side compaction reset (e.g. OpenCode's /compact):
 * the agent replaces the old history with [summary, retained recent tail,
 * new messages]. The retained tail is byte-identical to a contiguous
 * SUFFIX of the stored messages, so we can re-anchor the new chain onto
 * the stored one and only persist what is genuinely new.
 *
 * Signature checked:
 * - incoming[0] does not match stored[0] (sequence match already broke)
 * - there is an alignment incoming[k..] == stored[m..] that runs to the
 *   END of stored (the tail was the conversation's last turns), with
 *   k >= 1 (something new in front: the summary block).
 *
 * Returns the best alignment, or undefined when none runs to stored's end.
 */
export function findCompactionAlignment(
    incoming: MessageForStore[],
    stored: Message[],
): { summaryEnd: number; tailStart: number; tailLength: number } | undefined {
    if (stored.length === 0 || incoming.length === 0) return undefined;

    const semanticIdOfIncoming = (i: number): string => semanticIdOf(incoming[i]);

    // Align the LAST stored message against incoming, then extend backwards:
    // compaction retains a suffix, so the alignment must include stored's end.
    for (let k = incoming.length - 1; k >= 1; k--) {
        if (semanticIdOfIncoming(k) !== stored[stored.length - 1].semanticId) continue;
        // Extend the run backwards while incoming/stored keep matching.
        let run = 1;
        while (
            k - run >= 0 &&
            stored.length - 1 - run >= 0 &&
            semanticIdOfIncoming(k - run) === stored[stored.length - 1 - run].semanticId
        ) {
            run++;
        }
        return {
            summaryEnd: k - run + 1,          // incoming[0, summaryEnd) = summary block
            tailStart: stored.length - run,    // stored[tailStart..] = retained tail
            tailLength: run,
        };
    }
    return undefined;
}

/**
 * Detect if this is a branching request (user is continuing from a different point)
 *
 * Branching is detected when:
 * - Incoming has some matching prefix with stored
 * - But then diverges (different message at some index)
 */
export function detectBranching(
    incoming: MessageForStore[],
    stored: Message[]
): { isBranching: boolean; branchPoint?: number } {
    if (stored.length === 0 || incoming.length === 0) {
        return { isBranching: false };
    }

    // Find the point where they diverge
    let divergePoint = -1;
    const minLength = Math.min(stored.length, incoming.length);

    for (let i = 0; i < minLength; i++) {
        const storedSemanticId = stored[i].semanticId;
        const incomingSemanticId = semanticIdOf(incoming[i]);

        if (storedSemanticId !== incomingSemanticId) {
            divergePoint = i;
            break;
        }
    }

    // If they diverge before the end of stored messages, it's a branch
    if (divergePoint >= 0 && divergePoint < stored.length) {
        return {
            isBranching: true,
            branchPoint: divergePoint
        };
    }

    return { isBranching: false };
}
