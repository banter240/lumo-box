import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { persistGeneratedImage } from "../../src/app/generated-images.js";

// Minimal PNG header so inferImageMimeType sniffs image/png.
const PNG_B64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4,
]).toString("base64");
const JPEG_B64 = "/9j/4AAQSkZJRgABAQ";

describe("persistGeneratedImage", () => {
  let sandbox: string;
  const realTmp = tmpdir();

  beforeEach(() => {
    sandbox = mkdtempSync(join(realTmp, "lumo-img-tests-"));
    process.env.TMPDIR = sandbox;
  });

  afterEach(() => {
    process.env.TMPDIR = realTmp;
    rmSync(sandbox, { recursive: true, force: true });
  });

  it("writes the decoded bytes under tmpdir/lumo-box-images", () => {
    const path = persistGeneratedImage("abc123", PNG_B64);
    expect(path).toBe(join(sandbox, "lumo-box-images", "abc123.png"));
    expect(existsSync(path!)).toBe(true);
    expect(readFileSync(path!)).toEqual(Buffer.from(PNG_B64, "base64"));
  });

  it("derives the extension from the magic bytes", () => {
    expect(persistGeneratedImage("pic-jpg", JPEG_B64)).toBe(
      join(sandbox, "lumo-box-images", "pic-jpg.jpg"),
    );
  });

  it("is idempotent and never rewrites an existing file", () => {
    const first = persistGeneratedImage("stable", PNG_B64)!;
    const firstMtime = statSync(first).mtimeMs;
    const second = persistGeneratedImage("stable", PNG_B64);
    expect(second).toBe(first);
    expect(statSync(first).mtimeMs).toBe(firstMtime);
  });

  it("sanitizes ids so they can never traverse out of the images dir", () => {
    const path = persistGeneratedImage("../../etc/evil", PNG_B64)!;
    expect(path).toBe(join(sandbox, "lumo-box-images", "etcevil.png"));
    expect(existsSync(join(sandbox, "..", "..", "evil.png"))).toBe(false);
  });

  it("returns undefined on empty input without touching the fs", () => {
    expect(persistGeneratedImage("", PNG_B64)).toBeUndefined();
    expect(persistGeneratedImage("ok", "")).toBeUndefined();
  });
});
