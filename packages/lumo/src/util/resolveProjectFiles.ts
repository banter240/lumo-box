/**
 * Local shim for upstream applications/lumo/src/app/util/resolveProjectFiles.ts
 * (only `getAttachmentDocumentKey` is referenced by llm/compaction/tokens.ts).
 */
import type { Attachment } from '../types';

export function getAttachmentDocumentKey(att: Pick<Attachment, 'filename' | 'driveNodeId'>): string {
    return (att.driveNodeId || att.filename).toLowerCase();
}
