/**
 * Persist generated images to a TEMP dir so agent clients get a real file.
 *
 * The web/desktop clients render generated images as data-URL markdown in the
 * chat and never write files (they live in the conversation store). Agent
 * clients (OpenCode, CLI) work with files: the model is told where the bytes
 * landed via the onDisk note next to the markdown, so it can copy/inspect the
 * artifact instead of explaining it cannot save anything.
 *
 * Temp on purpose: os.tmpdir() is ephemeral by nature — wiped on reboot
 * (often tmpfs), wiped when a Docker container is recreated. Generated
 * images are transient artifacts; anyone who wants to keep one copies it
 * elsewhere (the agent gets the path in the reply and can do that on
 * request). Nothing accumulates, no retention logic needed.
 *
 * Thin glue only — the bytes are already decrypted U2L payloads in
 * src/lumo-client/client.ts (image_data case).
 */
import { existsSync, mkdirSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { tmpdir } from "os";
import { logger } from "./logger.js";
import { inferImageMimeType } from "../proton/image-encryption.js";

const EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

/** Sanitize the id so it can never traverse out of the images dir. */
function safeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9-]/g, "");
}

/**
 * Write a generated image's bytes into os.tmpdir()/lumo-box-images/.
 * Returns the absolute path, or undefined when the id/payload is unusable.
 */
export function persistGeneratedImage(
  imageId: string,
  base64: string,
): string | undefined {
  const id = safeId(imageId);
  if (!id || !base64) return undefined;

  const ext = EXT_BY_MIME[inferImageMimeType(base64)] ?? "png";
  const path = join(tmpdir(), "lumo-box-images", `${id}.${ext}`);

  try {
    if (!existsSync(path)) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, Buffer.from(base64, "base64"), { mode: 0o600 });
      logger.info({ imageId: id, path }, "Generated image persisted to tmp");
    }
    return path;
  } catch (error) {
    logger.warn({ error, path }, "Could not persist generated image to tmp");
    return undefined;
  }
}
