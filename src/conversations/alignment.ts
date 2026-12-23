/**
 * Conversation alignment: prefix matching of an incoming message list
 * against the stored history (dedup append, continuation check,
 * compaction alignment, branch detection).
 *
 * Extracted from deduplication.ts: hashing + semantic ids stay there,
 * the sequence-matching walk lives here.
 */

import type { Message, MessageForStore } from "./types.js";
import { semanticIdOf } from "./deduplication.js";
import { persistableRole } from "./role-mapping.js";

/**
 * Find new messages that aren't already stored
 *
 * Strategy:
 * 1. Count stored semantic IDs (cached on messages)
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

    const keyOf = (msg: MessageForStore): string =>
        `${persistableRole(msg.role)}:${semanticIdOf(msg)}`;

    // Counts, not a set: a repeated message (the user typing "." twice) has
    // the same semantic id both times, and a set would treat the second
    // occurrence as already stored and drop the turn — the store then lags
    // the client by one message for the rest of the conversation.
    const storedKeyCounts = new Map<string, number>();
    for (const msg of stored) {
        if (msg.semanticId) {
            const key = `${persistableRole(msg.role)}:${msg.semanticId}`;
            storedKeyCounts.set(key, (storedKeyCounts.get(key) ?? 0) + 1);
        }
    }

    // Find where incoming messages diverge from stored (same rollenpräfixierte
    // key format the map uses), consuming one stored occurrence per matched
    // incoming message.
    const remaining = new Map(storedKeyCounts);
    let matchedCount = 0;
    for (let i = 0; i < Math.min(stored.length, incoming.length); i++) {
        const key = keyOf(incoming[i]);
        const left = remaining.get(key) ?? 0;
        if (left > 0) {
            remaining.set(key, left - 1);
        // Compute semantic ID for incoming message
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

    // Everything after the positional match is filtered by occurrence count,
    // not position: once a single mid-history mismatch exists (e.g. the store
    // kept a malformed tool fence while the client replay carries the
    // "[System] …" stub the box actually emitted), the positional walk stops
    // there and would re-append the entire post-divergence span every round,
    // growing the store faster than the client view. Consuming stored
    // occurrences keeps genuinely-new messages in order and drops client
    // replays of messages the store already has elsewhere — while still
    // appending a repeat the store has no spare occurrence for.
    //
    // Guard rails:
    //  - Only active when a shared prefix exists (matchedCount > 0): a
    //    zero-prefix incoming list is a branch/restart — positional context
    //    is all we have, filtering would wrongly swallow legitimate
    //    repeats of same-hash messages.
    //  - Keys carry the ROLE: tool result and tool call may legitimately
    //    share a call_id (MessageForStore.id) with opposite roles; a plain
    //    id key would drop the result.
    if (matchedCount === 0) {
        return incoming.slice(matchedCount);
    }
    const appendable: MessageForStore[] = [];
    for (let i = matchedCount; i < incoming.length; i++) {
        const msg = incoming[i];
        const key = keyOf(msg);
        const left = remaining.get(key) ?? 0;
        if (left > 0) {
            remaining.set(key, left - 1);
            continue;
        }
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
