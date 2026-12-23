/**
 * BOX-LOCAL SHIM (not upstream) for applications/lumo/src/app/llm/index.ts.
 *
 * The real upstream index.ts is the webapp's full request pipeline (Redux,
 * IndexedDB attachments, image encryption, personalization, RAG cards). The
 * box is headless and stateless, so only the pure turn-building subset is
 * provided here — enough for the vendored upstream budget test
 * (tests/upstream/llm/requestBudget.test.ts) to run against the synced
 * packages/lumo/src/llm engine.
 *
 * If upstream llm/index.ts ever gets vendored, delete this file and add
 * `llm/index.ts` to LUMO_FILES in scripts/upstream/sync.sh.
 */

import { type Message, Role, type Turn } from '../types';
import { getMessageBlocks } from '../messageHelpers';
import { collapseCompactedChain } from './compaction/collapse';
import { type RequestBudget, getRequestBudget } from './requestBudget';
import {
    type ContextTurn,
    type EffectiveContextUsage,
    estimateRequestContextUsage,
} from './requestContextUsage';

export type PrepareRequestOptions = {
    messageChain: Message[];
    budget?: RequestBudget;
    retryInstructions?: string;
};

export type PreparedRequest = { turns: Turn[]; usage: EffectiveContextUsage };

/** Blocks of one message -> wire turns (same mapping as upstream index.ts). */
function blockToTurn(role: Role, block: ReturnType<typeof getMessageBlocks>[number]): ContextTurn {
    if (block.type === 'tool_call') return { role: Role.ToolCall, content: block.content };
    if (block.type === 'tool_result') return { role: Role.ToolResult, content: block.content };
    return { role, content: block.content };
}

export function prepareRequest({
    messageChain,
    retryInstructions,
}: PrepareRequestOptions): PreparedRequest {
    const collapsed = collapseCompactedChain(messageChain);
    const turns: ContextTurn[] = [];
    if (collapsed.summaryTurn) {
        turns.push({ ...collapsed.summaryTurn, contextCategory: 'conversation' as const });
    }
    for (const message of collapsed.chain) {
        for (const block of getMessageBlocks(message)) {
            turns.push(blockToTurn(message.role, block));
        }
    }
    const nonempty = turns.filter((turn) => !(turn.role === Role.Assistant && turn.content === ''));
    if (retryInstructions) {
        nonempty.splice(-1, 0, { role: Role.System, content: retryInstructions });
    }
    const usage = estimateRequestContextUsage(nonempty);
    return {
        turns: nonempty.map(({ contextCategory, fileContent, ...turn }) => turn),
        usage: {
            ...usage,
            hasCompaction: collapsed.summaryTurn !== null,
            activeFiles: [],
            droppedForBudget: [],
            excerptedForBudget: new Map(),
            cardedFiles: new Map(),
        },
    };
}

// Re-export so callers that only need a default budget do not reach into requestBudget directly.
export { getRequestBudget };
