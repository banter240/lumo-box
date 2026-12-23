import { getFileExtension } from './parseArtifacts';
import type { ParsedArtifact } from './parseArtifacts';

/**
 * Node shim for the artifact source-download builder. Upstream renders
 * standalone HTML for presentations (reveal.js/vega chains); the box only
 * needs the canonical file name/mime/content mapping for asset sync.
 */
const SOURCE_DOWNLOAD_MIME_TYPES: Record<string, string> = {
    md: 'text/markdown;charset=utf-8',
    html: 'text/html;charset=utf-8',
    json: 'application/json;charset=utf-8',
};

export const getArtifactSourceDownloadMimeType = (extension: string): string => {
    const normalized = extension.replace(/^\./, '').toLowerCase();
    return SOURCE_DOWNLOAD_MIME_TYPES[normalized] ?? 'text/plain;charset=utf-8';
};

const looksLikeDeckJson = (content: string): boolean => {
    const unwrapped = content.match(/^\s*```[\w-]*\s*\n([\s\S]*?)\n\s*```\s*$/)?.[1] ?? content;
    return unwrapped.trimStart().startsWith('{');
};

export function getArtifactSourceDownloadExtension(artifact: ParsedArtifact): string {
    if (artifact.type === 'presentation' && looksLikeDeckJson(artifact.content)) {
        return 'json';
    }
    switch (artifact.type) {
        case 'document':
            return 'md';
        case 'code':
            return getFileExtension(artifact.language ?? 'txt');
        case 'webpage':
        case 'presentation':
            return 'html';
        default:
            return 'txt';
    }
}

function buildArtifactFileStem(title: string): string {
    return title
        .normalize('NFC')
        .replace(/\s+/g, ' ')
        .replace(/[\u0000-\u001f\u007f]+/g, '')
        .replace(/\s*[\\/:*?"<>|][\\/:*?"<>|\s]*/g, ' - ')
        .replace(/\s+/g, ' ')
        .slice(0, 120)
        .replace(/^(?:\s-\s|[\s.])+|(?:\s-\s|[\s.])+$/g, '');
}

export type ArtifactSourceDownloadFile = {
    data: string;
    fileName: string;
    mimeType: string;
};

export async function buildArtifactSourceDownloadFile(artifact: ParsedArtifact): Promise<ArtifactSourceDownloadFile> {
    if (!artifact.content.trim()) {
        throw new Error('Artifact has no content to save.');
    }

    const extension = getArtifactSourceDownloadExtension(artifact);
    const fileName = `${buildArtifactFileStem(artifact.title) || 'creation'}.${extension.replace(/^\./, '')}`;
    const mimeType = getArtifactSourceDownloadMimeType(extension);

    return { data: artifact.content, fileName, mimeType };
}
