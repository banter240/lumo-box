/**
 * Local shim for upstream
 * applications/lumo/src/app/features/client-tools/retrievalTool/exclusions.ts
 * (compaction/engine.ts only calls collectRetrievalExclusions; the box has no
 * knowledge retrieval tools, so no exclusions exist).
 */
import type { Message } from '../../../types';

export type RetrievalExclusions = {
    attachmentIds: ReadonlySet<string>;
    documentIds: ReadonlySet<string>;
};

export function collectRetrievalExclusions(_chain: Message[], _contextFilters: unknown[]): RetrievalExclusions {
    return { attachmentIds: new Set<string>(), documentIds: new Set<string>() };
}
