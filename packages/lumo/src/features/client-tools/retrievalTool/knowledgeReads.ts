/**
 * Local shim for upstream
 * applications/lumo/src/app/features/client-tools/retrievalTool/knowledgeReads.ts
 * (only the two exported helpers referenced by compaction/engine.ts and
 * exclusions.ts matter; the box has no knowledge tools).
 */
import type { ContentBlock } from '../../../types';

export type KnowledgeFileRead = { fileId: string; fileName: string };

export function getKnowledgeFileReads(_message: unknown): KnowledgeFileRead[] {
    return [];
}

export function redactExcludedKnowledge(blocks: ContentBlock[], _excludedFileIds: ReadonlySet<string>): ContentBlock[] {
    return blocks;
}
