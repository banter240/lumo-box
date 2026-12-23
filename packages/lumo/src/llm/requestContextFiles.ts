/**
 * Local shim for upstream applications/lumo/src/app/llm/requestContextFiles.ts
 * (only the type `RequestContextFileSelection` is referenced by
 * requestContextUsage.ts; the file-picking logic is browser-side and unused in
 * the box).
 */
import type { Attachment } from '../types';

export type RequestContextFileSelection = {
    files: Attachment[];
    sentDocumentIds: Set<string>;
    droppedForBudget: Attachment[];
    excerptedForBudget: Map<string, number>;
    cardedFiles: Map<string, 'size' | 'budget'>;
};
