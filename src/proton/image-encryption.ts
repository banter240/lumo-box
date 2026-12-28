/**
 * Image input support (vision).
 *
 * Mirrors Proton's web client:
 * - WebClients packages/lumo-api-client/core/encryption.ts (encryptImage): image bytes are
 *   AES-GCM encrypted with the same per-request key and request AD as the turn text,
 *   so images get the same U2L protection as message content.
 * - WebClients applications/lumo/src/app/llm/attachments.ts: supported MIME types and
 *   the "only the most recent N images per request" rule.
 *
 * Kept local (instead of editing the vendored encryption.ts) so a future upstream
 * sync of packages/lumo can replace it without patch conflicts.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WireImage } from "@lumo/types-api.js";
import type { RequestEncryptionParams } from "@lumo/lib/lumo-api-client/index.js";
import { base64ToBytes } from "../shims/uint8array-base64-polyfill.js";
import {
  Role,
  type ToolName,
  type Turn,
  TOOL_RESULT_PREFIX,
} from "../lumo-client/types.js";
import { IMAGE_TOOLS } from "../lumo-client/native-tools.js";

/** Upstream MAX_IMAGES_PER_REQUEST: older images beyond this are dropped. */
export const MAX_IMAGES_PER_REQUEST = 10;

/** MIME types accepted by the Lumo web client for image attachments. */
export const SUPPORTED_IMAGE_MIME_TYPES = [
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/gif",
  "image/webp",
];

const DATA_URL_RE = /^data:([^;,]+)((?:;[^;,]+)*?);base64,(.*)$/s;

export type ParsedImage =
  | { ok: true; image: WireImage; mimeType: string }
  | { ok: false; reason: string };

/**
 * Parse an OpenAI image reference (`data:image/...;base64,...`) into a plaintext WireImage.
 * Remote http(s) URLs are rejected on purpose: fetching arbitrary URLs from the proxy
 * would be an SSRF vector, and OpenAI-compatible clients (OpenCode, etc.) send data URLs.
 */
export function parseImageUrl(url: unknown): ParsedImage {
  if (typeof url !== "string" || url.length === 0) {
    return { ok: false, reason: "missing image url" };
  }
  const match = DATA_URL_RE.exec(url);
  if (!match) {
    return {
      ok: false,
      reason: "only base64 data: URLs are supported for images",
    };
  }
  const mimeType = match[1].toLowerCase();
  if (!SUPPORTED_IMAGE_MIME_TYPES.includes(mimeType)) {
    return { ok: false, reason: `unsupported image type ${mimeType}` };
  }
  const data = match[3].replace(/\s+/g, "");
  if (!data) {
    return { ok: false, reason: "empty image data" };
  }
  if (!isStrictBase64(data)) {
    return { ok: false, reason: "invalid base64 image data" };
  }
  // Magic bytes win over the declared MIME type.
  const sniffed = sniffImageMimeType(data);
  if (sniffed !== mimeType) {
    return {
      ok: false,
      reason:
        sniffed === undefined
          ? `payload is not a supported image format (declared ${mimeType})`
          : `declared ${mimeType} but payload is ${sniffed}`,
    };
  }
  return {
    ok: true,
    mimeType,
    image: { encrypted: false, image_id: stableImageId(data), data },
  };
}

/** Canonical padded base64 only (Buffer.from(..., 'base64') silently skips garbage). */
export function isStrictBase64(data: string): boolean {
  return data.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(data);
}

/** Total base64 characters of image payloads (used to keep them out of token estimates). */
export function imagePayloadChars(turns: Turn[]): number {
  return turns.reduce(
    (n, t) => n + (t.images ?? []).reduce((m, im) => m + im.data.length, 0),
    0,
  );
}

/**
 * Deterministic UUID-shaped id from the image bytes. Clients resend the whole history
 * on every request, so a stable id keeps markers (and conversation dedup hashes)
 * identical across requests and lets Lumo refer back to the same image.
 */
export function stableImageId(base64: string): string {
  const h = createHash("sha256").update(base64).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/**
 * Upstream lumoImageMarker (WebClients packages/lumo-api-client/utils.ts). The backend
 * zips these markers with the image_url parts of the same turn, which is how
 * edit_image / describe_image find an earlier image.
 */
export function lumoImageMarker(
  id: string,
  source: "user" | "assistant",
  name?: string,
): string {
  const nameAttr = name ? ` name="${encodeURIComponent(name)}"` : "";
  return `<lumo-image id="${encodeURIComponent(id)}" source="${encodeURIComponent(source)}"${nameAttr} />`;
}

/** MIME type sniffed from base64 magic bytes; undefined when not a supported format. */
export function sniffImageMimeType(base64: string): string | undefined {
  if (base64.startsWith("iVBORw0KGgo")) return "image/png";
  if (base64.startsWith("/9j/")) return "image/jpeg";
  if (base64.startsWith("R0lGOD")) return "image/gif";
  if (base64.startsWith("UklGR")) return "image/webp";
  return undefined;
}

/** MIME type from the magic bytes of a base64 payload (same table as v2-body). */
export function inferImageMimeType(base64: string): string {
  return sniffImageMimeType(base64) ?? "image/png";
}

/** File extension per MIME type for persisted/served generated images. */
export const IMAGE_EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

/** MIME type of a persisted image file name (the reverse of
 * IMAGE_EXT_BY_MIME), "image/png" for an unknown extension. */
export function imageMimeForFile(name: string): string {
  const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  for (const [mime, e] of Object.entries(IMAGE_EXT_BY_MIME)) {
    if (e === ext) return mime;
  }
  return "image/png";
}

/** Strip everything but [a-zA-Z0-9-] from an image id; empty means unusable. */
export function safeImageId(id: string): string {
  return id.replace(/[^a-zA-Z0-9-]/g, "");
}

/** Markdown for a generated image sent to the client (format documented in the README). */
export function generatedImageMarkdown(
  imageId: string,
  base64: string,
): string {
  return `\n\n![lumo:${imageId}](data:${inferImageMimeType(base64)};base64,${base64})\n\n`;
}

/**
 * Reference-only markdown: a few tokens that stand in for the image, with
 * the bytes on disk; extractGeneratedImages below reloads them on replay.
 * Agent clients keep the reply as history text, so this keeps their
 * history at text size instead of inline base64 bulk. `url` points at the
 * box's /images route when one is known (clickable in a browser), else at
 * the file on disk.
 */
export function generatedImageReference(imageId: string, url: string): string {
  return `![lumo:${imageId}](${url})`;
}

const GENERATED_IMAGE_MD_RE =
  /!\[lumo:([^\]\s]+)\]\(data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)\)/g;

/** References like ![lumo:<id>](file:///...) or bare lumo:<id> markers in text. */
const GENERATED_IMAGE_REF_RE = /!\[lumo:([^\]\s]+)\]\(file:\/\/([^)\s]+)\)/g;

/** References like ![lumo:<id>](http://box/images/<id>.<ext>) (box-served). */
const GENERATED_IMAGE_URL_RE =
  /!\[lumo:([^\]\s]+)\]\(https?:\/\/[^)\s]*\/images\/([^)\s]+)\)/g;

const SERVED_IMAGE_RE = new RegExp(
  `^[a-zA-Z0-9-]+\\.(?:${Object.values(IMAGE_EXT_BY_MIME).join("|")})$`,
);

/** Image file name served by /images: <sanitized id>.<ext>. */
export function isServedImageFile(name: string): boolean {
  return SERVED_IMAGE_RE.test(name);
}

function readPersistedImageById(id: string): string | undefined {
  const safeId = safeImageId(id);
  if (!safeId) return undefined;
  try {
    for (const ext of Object.values(IMAGE_EXT_BY_MIME)) {
      try {
        const base64 = readFileSync(
          join(imagesDir(), `${safeId}.${ext}`),
        ).toString("base64");
        if (base64) return base64;
      } catch {
        // Wrong extension: try the next.
      }
    }
  } catch {
    // Unreadable or malformed: treat as no image.
  }
  return undefined;
}

/**
 * Read an image back from disk for the reference replay. The id (not the
 * path) selects the file inside the images dir — the path is only checked
 * to point there, never opened as-is: a path from client text is untrusted.
 */
function readPersistedImage(path: string, id: string): string | undefined {
  const safeId = safeImageId(id);
  if (!safeId) return undefined;
  try {
    // Only accept paths inside the images dir; decodeURI first so encoded
    // separators can't smuggle a traversal past the startsWith check.
    const decoded = decodeURI(path);
    const dir = imagesDir();
    if (!decoded.startsWith(`${dir}/`)) return undefined;
  } catch {
    // Malformed path: treat as no image.
    return undefined;
  }
  return readPersistedImageById(safeId);
}

/** Directory for generated-image temp files (shared with app/generated-images). */
export function imagesDir(): string {
  return join(tmpdir(), "lumo-box-images");
}

/**
 * Turn generated-image markdown that a client echoes back in an assistant message
 * into Lumo's own representation: a `<lumo-image source="assistant">` marker in the
 * text plus the bytes as a WireImage, exactly how the web client replays generated
 * images. Keeps megabytes of base64 out of the prompt text and enables edit_image.
 */
export function extractGeneratedImages(text: string): {
  content: string;
  images: WireImage[];
} {
  const images: WireImage[] = [];
  const content = text.replace(
    GENERATED_IMAGE_MD_RE,
    (_m, id: string, _mime: string, data: string) => {
      images.push({
        encrypted: false,
        image_id: id,
        data: data.replace(/\s+/g, ""),
      });
      return lumoImageMarker(id, "assistant");
    },
  );
  // Reference delivery: the client echoed back a path or the box's
  // /images URL instead of the bytes. Reload from disk
  // (persistGeneratedImage wrote it); the upstream contract stays the same
  // (marker + WireImage). Files outside the images dir are ignored — a
  // path is untrusted input, not proof of provenance.
  let reloaded = content.replace(
    GENERATED_IMAGE_REF_RE,
    (_m, id: string, path: string) => {
      const data = readPersistedImage(path, id);
      if (!data) return lumoImageMarker(id, "assistant");
      images.push({ encrypted: false, image_id: id, data });
      return lumoImageMarker(id, "assistant");
    },
  );
  reloaded = reloaded.replace(
    GENERATED_IMAGE_URL_RE,
    (_m, id: string, file: string) => {
      const data = isServedImageFile(file)
        ? readPersistedImageById(id)
        : undefined;
      if (!data) return lumoImageMarker(id, "assistant");
      images.push({ encrypted: false, image_id: id, data });
      return lumoImageMarker(id, "assistant");
    },
  );
  return {
    content:
      reloaded !== text ? reloaded.replace(/\n{3,}/g, "\n\n").trim() : text,
    images,
  };
}

/** Decode a base64 payload into bytes and back (normalizes / validates base64). */
export { bytesToBase64 } from "../shims/uint8array-base64-polyfill.js";

/** Upstream OMITTED_IMAGE_PLACEHOLDER (WebClients llm/attachments.ts). */
export const OMITTED_IMAGE_PLACEHOLDER =
  "[[Image omitted to save context size]]";

/** Remove the marker of one dropped image and leave the webapp's placeholder,
 * so the backend is never given a marker whose bytes are missing. */
function dropImageMarker(content: string, imageId: string): string {
  const escaped = imageId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`<lumo-image\\b[^>]*\\bid="${escaped}"[^>]*\\/>`, "g");
  return content.replace(re, OMITTED_IMAGE_PLACEHOLDER);
}

/**
 * Keep only the most recent `max` images across the conversation (upstream rule).
 * Dropped images leave a placeholder in place of their marker, matching the
 * webapp: a dangling marker would promise the backend bytes it never gets.
 */
export function limitImages<T extends Turn>(
  turns: T[],
  max = MAX_IMAGES_PER_REQUEST,
): T[] {
  let budget = max;
  const result = new Array<T>(turns.length);
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    if (!turn.images || turn.images.length === 0) {
      result[i] = turn;
      continue;
    }
    const keep = budget > 0 ? turn.images.slice(-budget) : [];
    budget -= keep.length;
    if (keep.length === turn.images.length) {
      result[i] = turn;
    } else {
      const { images: _dropped, ...rest } = turn;
      const keptIds = new Set(keep.map((im) => im.image_id));
      let content = turn.content ?? "";
      for (const im of turn.images) {
        if (!keptIds.has(im.image_id)) {
          content = dropImageMarker(content, im.image_id);
        }
      }
      const withText = { ...rest, content } as T;
      result[i] = (
        keep.length > 0 ? { ...withText, images: keep } : withText
      ) as T;
    }
  }
  return result;
}

/** Remove images from all turns (e.g. for title generation, which only needs text). */
export function stripImages(turns: Turn[]): Turn[] {
  return turns.map((turn) => {
    if (!turn.images) return turn;
    const { images: _images, ...rest } = turn;
    return rest;
  });
}

export function countImages(turns: Turn[]): number {
  return turns.reduce((n, t) => n + (t.images?.length ?? 0), 0);
}

/** Encrypt one image with the request key + request AD (upstream encryptImage). */
async function encryptImage(
  image: WireImage,
  encryption: RequestEncryptionParams,
): Promise<WireImage> {
  if (image.encrypted) return image;
  const encryptedData = await encryption.encryptUint8Array(
    base64ToBytes(image.data),
  );
  return { ...image, data: encryptedData, encrypted: true };
}

/**
 * Encrypt the images of turns whose text has already been U2L-encrypted.
 * The vendored encryptTurns() only encrypts `content`; this completes it so no
 * plaintext image ever leaves the proxy when encryption is enabled.
 */
export async function encryptTurnImages<T extends Turn>(
  turns: T[],
  encryption: RequestEncryptionParams,
): Promise<T[]> {
  return Promise.all(
    turns.map(async (turn) => {
      if (!turn.images || turn.images.length === 0) return turn;
      const images = await Promise.all(
        turn.images.map((im) => encryptImage(im, encryption)),
      );
      return { ...turn, images };
    }),
  );
}

/** Agent background requests (OpenCode title generation, compaction) must never draw. */
const HELPER_REQUEST_RE =
  /title generator|thread title|generate a (?:short )?title|summari[sz]e the conversation|structured summary|existing checkpoint/i;

const MARKER_RE = /<lumo-image\b[^>]*\/>|\[Image omitted:[^\]]*\]/g;
const MARKER_ID_RE = /<lumo-image\s+id="([^"]*)"[^>]*\/>/g;

/**
 * Replace assistant-generated-image markers whose id has no resolved image.
 * The model occasionally fabricates markers (it saw the pattern in its own
 * history); a dangling id would promise the backend an image that does not
 * exist. User-source markers are kept: their bytes ride the same turn.
 */
export function stripUnresolvedMarkers(
  content: string,
  images: WireImage[],
): string {
  const ids = new Set(images.map((im) => im.image_id));
  return content.replace(MARKER_ID_RE, (m, id: string) =>
    ids.has(id) ? m : "[image reference removed: no image for this id]",
  );
}

/** Agent-made user turns (compaction checkpoints, shell and instruction notices) are not real requests. */
const COMPACTION_HEADINGS_RE =
  /^#{2,3} (?:Objective|Requirements|Decisions|Work State|Completed|Active|Blocked|Next Move|Relevant Files|Important Context)\s*$/gm;
const SHELL_NOTICE_RE = /^\s*<shell id="[^"]*" state="/;
// OpenCode instruction notices sent as user turns (skills list, date change).
const CLIENT_NOTICE_RE =
  /^\s*(?:The available skills have changed\.|Today's date is now:|<system-reminder>|<skill_content\b)/;

function isAgentMadeUserText(text: string): boolean {
  if (SHELL_NOTICE_RE.test(text) || CLIENT_NOTICE_RE.test(text)) return true;
  return (text.match(COMPACTION_HEADINGS_RE) ?? []).length >= 3;
}

function isGenuineUserTurn(turn: Turn): boolean {
  const content = turn.content ?? "";
  return (
    turn.role === Role.User &&
    !content.startsWith(TOOL_RESULT_PREFIX) &&
    !isAgentMadeUserText(content)
  );
}

const hasImages = (t: Turn | undefined) => (t?.images?.length ?? 0) > 0;

/**
 * Which of Lumo's image tools to advertise on this request (possibly none).
 *
 * Mirrors upstream lumo-api-client getTools: image tools ride EVERY generation
 * request while the feature is on — the MODEL decides whether to call them, not
 * a keyword filter. Keyword/intent gating starves legitimate requests:
 * Germanic verb-final order ("ein avatar erstellen") matches nothing, and a
 * neutral reply to a generated image makes the model deny its own image
 * capability. Upstream has no intent matching.
 *
 * What remains are the structural boundaries the desktop never needs (human
 * clients send one request per message; agents send tool loops):
 * - helper requests (title / compaction) never see tools;
 * - a tool loop that has already produced `loopCap` images stops getting
 *   them (agents historically generated endless images nobody asked for —
 *   the original motivation for gating). Analyzing, comparing, and follow-up
 *   edits within a loop stay possible; only runaway generation is capped.
 *   loopCap 0 disables the cap entirely (unlimited).
 */
export function selectImageTools(
  turns: Turn[],
  instructions?: string,
  loopCap = 3,
): ToolName[] {
  if (instructions && HELPER_REQUEST_RE.test(instructions)) return [];

  let g = turns.length - 1;
  while (g >= 0 && !isGenuineUserTurn(turns[g])) g--;
  if (g < 0) return [];
  if (HELPER_REQUEST_RE.test(turns[g].content ?? "")) return [];

  const afterUser = turns.slice(g + 1);
  const generatedAfter = afterUser.filter(
    (t) => t.role === Role.Assistant && hasImages(t),
  ).length;
  // Cap 0 disables the guard (unlimited): only a positive cap withdraws tools.
  if (loopCap > 0 && generatedAfter >= loopCap) return [];

  return [...IMAGE_TOOLS];
}

export function hasPlaintextImages(turns: Turn[]): boolean {
  return turns.some((t) => t.images?.some((im) => !im.encrypted) ?? false);
}
