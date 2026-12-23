/**
 * Skill bundle path/content validation, shared by runtime materialization
 * and read/script execution.
 */

import path from "node:path";

/** Up to 200 assets plus the root SKILL.md. */
export const MAX_FILES = 201;
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 30 * 1024 * 1024;
export const MAX_PATH_LEN = 1024;

export interface CacheFile {
  path: string;
  /** base64-encoded file content (the wire format from the vendored bridge). */
  data: string;
}

/** Windows device names must not select a different file on any platform. */
function isWindowsDeviceName(stem: string): boolean {
  const upper = stem.split(".")[0]?.toUpperCase() ?? "";
  if (["CON", "PRN", "AUX", "NUL"].includes(upper)) return true;
  if (!/^COM|^LPT/.test(upper)) return false;
  return ["1", "2", "3", "4", "5", "6", "7", "8", "9", "¹", "²", "³"].includes(
    upper.slice(3),
  );
}

/**
 * Reject traversal and cross-platform aliases. A bundle written on one OS
 * must stay safe everywhere: case collisions and DOS device names must not
 * select a different file.
 */
export function validatePath(filePath: string): void {
  if (filePath.length === 0 || filePath.length > MAX_PATH_LEN) {
    throw new Error("Invalid skill file path");
  }
  for (const part of filePath.split("/")) {
    if (
      part.length === 0 ||
      part === "." ||
      part === ".." ||
      /[. ]$/.test(part) ||
      /[\u0000-\u001f]/.test(part) ||
      /[\\:<>\"|?*]/.test(part) ||
      isWindowsDeviceName(part)
    ) {
      throw new Error("Invalid skill file path");
    }
  }
}

export function decodeFiles(files: CacheFile[]): Map<string, Buffer> {
  if (files.length === 0 || files.length > MAX_FILES) {
    throw new Error("Invalid skill file count");
  }
  const decoded = new Map<string, Buffer>();
  const names = new Set<string>();
  let total = 0;
  for (const file of files) {
    validatePath(file.path);
    const lower = file.path.toLowerCase();
    if (names.has(lower)) {
      throw new Error("Duplicate skill file path");
    }
    names.add(lower);
    if (file.data.length > Math.ceil(MAX_FILE_BYTES / 3) * 4) {
      throw new Error("Skill file exceeds runtime size limit");
    }
    let data: Buffer;
    try {
      data = Buffer.from(file.data, "base64");
    } catch {
      throw new Error("Invalid skill file data");
    }
    if (
      data.length > MAX_FILE_BYTES ||
      (total += data.length) > MAX_TOTAL_BYTES
    ) {
      throw new Error("Skill bundle exceeds runtime size limit");
    }
    decoded.set(file.path, data);
  }
  // Reject both file/directory aliases (a and a/b) and differently-cased dirs.
  const directories = new Map<string, string>();
  for (const filePath of decoded.keys()) {
    let parent = path.posix.dirname(filePath);
    while (parent && parent !== "." && parent !== "/") {
      const folded = parent.toLowerCase();
      if (names.has(folded) || directories.get(folded)) {
        if (directories.get(folded) !== parent && names.has(folded)) {
          throw new Error("Conflicting skill paths");
        }
      }
      if (!directories.has(folded)) directories.set(folded, parent);
      else if (directories.get(folded) !== parent) {
        throw new Error("Conflicting skill paths");
      }
      parent = path.posix.dirname(parent);
    }
  }
  return decoded;
}
