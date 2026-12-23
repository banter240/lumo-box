/**
 * Tests for message deduplication logic
 */

import { describe, it, expect } from 'vitest';
import {
    hashMessage,
    findNewMessages,
    isValidContinuation,
    detectBranching,
    type MessageForStore,
} from '../../src/conversations/deduplication.js';
import type { Message } from '../../src/conversations/types.js';

function createStoredMessage(
    role: string,
    content: string,
    index: number,
    semanticId?: string,
): Message {
    return {
        id: `msg-${index}`,
        conversationId: 'conv-1',
        createdAt: Date.now(),
        role: role as Message['role'],
        status: 'completed',
        content,
        // Use provided semanticId or compute hash substring (matching store.ts behavior)
        semanticId: semanticId ?? hashMessage(role, content).slice(0, 16),
    };
}

describe('hashMessage', () => {
    it('should produce consistent hashes', () => {
        const hash1 = hashMessage('user', 'Hello');
        const hash2 = hashMessage('user', 'Hello');
        expect(hash1).toBe(hash2);
    });

    it('should produce different hashes for different content', () => {
        const hash1 = hashMessage('user', 'Hello');
        const hash2 = hashMessage('user', 'Hello!');
        expect(hash1).not.toBe(hash2);
    });

    it('should produce different hashes for different roles', () => {
        const hash1 = hashMessage('user', 'Hello');
        const hash2 = hashMessage('assistant', 'Hello');
        expect(hash1).not.toBe(hash2);
    });
});

describe('findNewMessages', () => {
    it('should return all messages when stored is empty', () => {
        const incoming: MessageForStore[] = [
            { role: 'user', content: 'Hello' },
            { role: 'assistant', content: 'Hi there!' },
        ];

        const result = findNewMessages(incoming, []);
        expect(result).toHaveLength(2);
        expect(result[0].content).toBe('Hello');
    });

    it('should return empty array when no new messages', () => {
        const incoming: MessageForStore[] = [
            { role: 'user', content: 'Hello' },
        ];
        const stored: Message[] = [
            createStoredMessage('user', 'Hello', 0),
        ];

        const result = findNewMessages(incoming, stored);
        expect(result).toHaveLength(0);
    });

    it('should append a repeated user message instead of swallowing it', () => {
        const stored: Message[] = [
            createStoredMessage('user', 'Hello', 0),
            createStoredMessage('assistant', 'Hi!', 1),
            createStoredMessage('user', '.', 2),
            createStoredMessage('assistant', 'Weiter.', 3),
        ];
        const incoming: MessageForStore[] = [
            { role: 'user', content: 'Hello' },
            { role: 'assistant', content: 'Hi!' },
            { role: 'user', content: '.' },
            { role: 'assistant', content: 'Weiter.' },
            { role: 'user', content: '.' },
        ];

        const result = findNewMessages(incoming, stored);
        expect(result).toHaveLength(1);
        expect(result[0].content).toBe('.');
    });

    it('should return only new messages at the end', () => {
        const incoming: MessageForStore[] = [
            { role: 'user', content: 'Hello' },
            { role: 'assistant', content: 'Hi there!' },
            { role: 'user', content: 'How are you?' },
        ];
        const stored: Message[] = [
            createStoredMessage('user', 'Hello', 0),
            createStoredMessage('assistant', 'Hi there!', 1),
        ];

        const result = findNewMessages(incoming, stored);
        expect(result).toHaveLength(1);
        expect(result[0].content).toBe('How are you?');
    });

    it('should handle multiple new messages', () => {
        const incoming: MessageForStore[] = [
            { role: 'user', content: 'Hello' },
            { role: 'assistant', content: 'Hi!' },
            { role: 'user', content: 'Question 1' },
            { role: 'assistant', content: 'Answer 1' },
        ];
        const stored: Message[] = [
            createStoredMessage('user', 'Hello', 0),
            createStoredMessage('assistant', 'Hi!', 1),
        ];

        const result = findNewMessages(incoming, stored);
        expect(result).toHaveLength(2);
        expect(result[0].content).toBe('Question 1');
        expect(result[1].content).toBe('Answer 1');
    });
});

describe('isValidContinuation', () => {
    it('should be valid when stored is empty', () => {
        const incoming: MessageForStore[] = [
            { role: 'user', content: 'Hello' },
        ];

        const result = isValidContinuation(incoming, []);
        expect(result.valid).toBe(true);
    });

    it('should be valid when incoming continues stored', () => {
        const incoming: MessageForStore[] = [
            { role: 'user', content: 'Hello' },
            { role: 'assistant', content: 'Hi!' },
            { role: 'user', content: 'New message' },
        ];
        const stored: Message[] = [
            createStoredMessage('user', 'Hello', 0),
            createStoredMessage('assistant', 'Hi!', 1),
        ];

        const result = isValidContinuation(incoming, stored);
        expect(result.valid).toBe(true);
    });

    it('should be invalid when incoming has fewer messages', () => {
        const incoming: MessageForStore[] = [
            { role: 'user', content: 'Hello' },
        ];
        const stored: Message[] = [
            createStoredMessage('user', 'Hello', 0),
            createStoredMessage('assistant', 'Hi!', 1),
        ];

        const result = isValidContinuation(incoming, stored);
        expect(result.valid).toBe(false);
        expect(result.reason).toContain('fewer messages');
    });

    it('should be invalid when history is modified', () => {
        const incoming: MessageForStore[] = [
            { role: 'user', content: 'Hello MODIFIED' },
            { role: 'assistant', content: 'Hi!' },
        ];
        const stored: Message[] = [
            createStoredMessage('user', 'Hello', 0),
            createStoredMessage('assistant', 'Hi!', 1),
        ];

        const result = isValidContinuation(incoming, stored);
        expect(result.valid).toBe(false);
        expect(result.reason).toContain('mismatch');
    });
});

describe('ID-based deduplication', () => {
    it('should deduplicate tool messages by call_id even when content changes', () => {
        // This is the core fix for issue #52 - Home Assistant modifies tool output content
        const callId = 'tool-call-123';

        // Stored message has original content
        const stored: Message[] = [
            createStoredMessage('user', 'Turn on the light', 0),
            createStoredMessage('user', '```json\n{"type":"function_call_output","call_id":"tool-call-123","output":{"speech":{}}}\n```', 1, callId),
        ];

        // Incoming message has modified content (Home Assistant added speech.plain)
        const incoming: MessageForStore[] = [
            { role: 'user', content: 'Turn on the light' },
            {
                role: 'user',
                content: '```json\n{"type":"function_call_output","call_id":"tool-call-123","output":{"speech":{"plain":{"speech":"Light turned on"}}}}\n```',
                id: callId,  // Same call_id - should match
            },
            { role: 'user', content: 'Thanks!' },
        ];

        const result = findNewMessages(incoming, stored);
        expect(result).toHaveLength(1);
        expect(result[0].content).toBe('Thanks!');
    });

    it('should deduplicate function_call messages by call_id', () => {
        const callId = 'fc-456';

        const stored: Message[] = [
            createStoredMessage('user', 'What time is it?', 0),
            createStoredMessage('assistant', '{"type":"function_call","call_id":"fc-456","name":"get_time","arguments":"{}"}', 1, callId),
        ];

        const incoming: MessageForStore[] = [
            { role: 'user', content: 'What time is it?' },
            { role: 'assistant', content: '{"type":"function_call","call_id":"fc-456","name":"get_time","arguments":"{}"}', id: callId },
            { role: 'user', content: '{"type":"function_call_output","call_id":"fc-456","output":"10:30 AM"}', id: callId },
        ];

        const result = findNewMessages(incoming, stored);
        expect(result).toHaveLength(1);
        expect(result[0].content).toContain('10:30 AM');
    });

    it('should fall back to hash for messages without id', () => {
        const stored: Message[] = [
            createStoredMessage('user', 'Hello', 0),
            createStoredMessage('assistant', 'Hi there!', 1),
        ];

        const incoming: MessageForStore[] = [
            { role: 'user', content: 'Hello' },  // No id, uses hash
            { role: 'assistant', content: 'Hi there!' },  // No id, uses hash
            { role: 'user', content: 'New message' },
        ];

        const result = findNewMessages(incoming, stored);
        expect(result).toHaveLength(1);
        expect(result[0].content).toBe('New message');
    });

    it('should validate continuation with ID-based matching', () => {
        const callId = 'tool-call-789';

        const stored: Message[] = [
            createStoredMessage('user', 'Original content', 0, callId),
        ];

        // Different content but same ID - should be valid
        const incoming: MessageForStore[] = [
            { role: 'user', content: 'Modified content', id: callId },
            { role: 'user', content: 'New message' },
        ];

        const result = isValidContinuation(incoming, stored);
        expect(result.valid).toBe(true);
    });
});

describe('agent compaction reset (OpenCode /compact)', () => {
    it('recognizes [summary, retained tail, new] and avoids appending duplicates', () => {
        // OpenCode compacts: old history replaced by a summary message,
        // the recent tail is resent verbatim, then new messages follow.
        const stored: Message[] = [
            createStoredMessage('user', 'Question 1', 0),
            createStoredMessage('assistant', 'Answer 1', 1),
            createStoredMessage('user', 'Question 2', 2),
            createStoredMessage('assistant', 'Answer 2', 3),
        ];
        const incoming: MessageForStore[] = [
            { role: 'user', content: 'Summary: we discussed Q1 and Q2.' }, // new summary
            { role: 'user', content: 'Question 2' },                      // retained tail (verbatim)
            { role: 'assistant', content: 'Answer 2' },
            { role: 'user', content: 'Question 3' },                      // new
        ];

        const result = findNewMessages(incoming, stored);
        expect(result).toHaveLength(2);
        expect(result[0].content).toBe('Summary: we discussed Q1 and Q2.');
        expect(result[1].content).toBe('Question 3');
    });

    it('persists only the summary when the retained tail IS the whole incoming end', () => {
        const stored: Message[] = [
            createStoredMessage('user', 'Question 1', 0),
            createStoredMessage('assistant', 'Answer 1', 1),
        ];
        const incoming: MessageForStore[] = [
            { role: 'user', content: 'Summary: older stuff condensed.' },
            { role: 'user', content: 'Question 1' },
            { role: 'assistant', content: 'Answer 1' },
        ];

        const result = findNewMessages(incoming, stored);
        expect(result).toHaveLength(1);
        expect(result[0].content).toBe('Summary: older stuff condensed.');
    });

    it('falls back to appending everything when nothing aligns (plain branch)', () => {
        const stored: Message[] = [
            createStoredMessage('user', 'Hello', 0),
            createStoredMessage('assistant', 'Hi!', 1),
        ];
        const incoming: MessageForStore[] = [
            { role: 'user', content: 'Completely different conversation' },
            { role: 'assistant', content: 'Right?' },
        ];

        const result = findNewMessages(incoming, stored);
        expect(result).toHaveLength(2);
    });

    it('does not misfire on a partial overlap that does not reach stored end', () => {
        // Retained chunk matches MIDDLE of stored but not its end —
        // not a compaction reset signature; append everything (branch).
        const stored: Message[] = [
            createStoredMessage('user', 'A', 0),
            createStoredMessage('assistant', 'B', 1),
            createStoredMessage('user', 'C', 2),
        ];
        const incoming: MessageForStore[] = [
            { role: 'user', content: 'Summary' },
            { role: 'user', content: 'A' },
            { role: 'assistant', content: 'NEW-STUFF' },
        ];

        const result = findNewMessages(incoming, stored);
        // No suffix alignment (incoming end != stored end), so no re-anchor.
        expect(result).toHaveLength(3);
    });
});

describe('detectBranching', () => {
    it('should not detect branching when empty', () => {
        const result = detectBranching([], []);
        expect(result.isBranching).toBe(false);
    });

    it('should not detect branching for simple continuation', () => {
        const incoming: MessageForStore[] = [
            { role: 'user', content: 'Hello' },
            { role: 'assistant', content: 'Hi!' },
            { role: 'user', content: 'New' },
        ];
        const stored: Message[] = [
            createStoredMessage('user', 'Hello', 0),
            createStoredMessage('assistant', 'Hi!', 1),
        ];

        const result = detectBranching(incoming, stored);
        expect(result.isBranching).toBe(false);
    });

    it('should detect branching when history diverges', () => {
        const incoming: MessageForStore[] = [
            { role: 'user', content: 'Hello' },
            { role: 'assistant', content: 'Different response' },
        ];
        const stored: Message[] = [
            createStoredMessage('user', 'Hello', 0),
            createStoredMessage('assistant', 'Original response', 1),
            createStoredMessage('user', 'Follow up', 2),
        ];

        const result = detectBranching(incoming, stored);
        expect(result.isBranching).toBe(true);
        expect(result.branchPoint).toBe(1);
    });
});
