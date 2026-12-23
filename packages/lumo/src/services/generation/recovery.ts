import type { GenerationRecoveryState } from '../../lib/lumo-api-client/core/recovery';
import type { AssistantCallOptions, LumoApiClientConfig } from '../../lib/lumo-api-client/core/types';
import type { Conversation, Message, Space } from '../../types';

/**
 * Node shim for the generation-recovery service. Upstream also persists LLM
 * generation checkpoints for client tools/RAG; the box runs no client-side
 * tool loop, so only the read/remove calls made from the message push saga
 * remain (the recovery store itself is still the IndexedDB-backed one on
 * `dbApi.recovery`).
 */
export interface RecoveryRecord {
    checkpoint: GenerationRecoveryState;
    requestId?: string;
    requestKey?: string;
    options: AssistantCallOptions;
    config?: Partial<LumoApiClientConfig>;
    message: Message;
    conversation: Conversation;
    space: Space;
    ancestors: Message[];
    attachments: unknown[];
}

export async function getGenerationRecovery(conversationId: string): Promise<RecoveryRecord | undefined> {
    const { extraThunkArguments } = await import('../../redux/thunk');
    try {
        return await extraThunkArguments.dbApi?.recovery.get<RecoveryRecord>(conversationId);
    } catch {
        return undefined;
    }
}

export async function removeGenerationRecovery(conversationId: string, jobId: string): Promise<true | undefined> {
    const { extraThunkArguments } = await import('../../redux/thunk');
    try {
        await extraThunkArguments.dbApi?.recovery.remove(conversationId, jobId);
        return true;
    } catch {
        return undefined;
    }
}
