/**
 * Reference image delivery + hallucinated-marker neutralization.
 *
 * 1. generatedImageReference: file-path markdown instead of inline base64.
 * 2. extractGeneratedImages: file references coming back are reloaded from
 *    disk; paths outside the images dir are ignored (untrusted client text).
 * 3. stripUnresolvedMarkers: markers with no resolved image are neutralized.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { writeFileSync, rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractGeneratedImages,
  generatedImageReference,
  stripUnresolvedMarkers,
} from "../../src/proton/image-encryption.js";

// Tiny valid PNG (magic bytes enough for sniffing).
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

describe("generatedImageReference", () => {
  it("produces short file-path markdown", () => {
    const md = generatedImageReference(
      "abc-123",
      "file:///tmp/lumo-box-images/abc-123.png",
    );
    expect(md).toBe("![lumo:abc-123](file:///tmp/lumo-box-images/abc-123.png)");
    expect(md.length).toBeLessThan(100);
  });

  it("is far smaller than the data URL", () => {
    const bigB64 = PNG_B64.repeat(20); // a realistic image is far larger still
    const dataUrl = `![lumo:x](data:image/png;base64,${bigB64})`;
    const ref = generatedImageReference("x", "file:///tmp/x.png");
    expect(ref.length).toBeLessThan(dataUrl.length / 10);
  });
});

describe("extractGeneratedImages with references", () => {
  // readPersistedImage only accepts paths inside the REAL images dir
  // (os.tmpdir()/lumo-box-images) — same rule the replay enforces.
  const realDir = join(tmpdir(), "lumo-box-images");

  beforeEach(() => {
    rmSync(join(realDir, "real-img.png"), { force: true });
    rmSync(join(realDir, "gone-img.png"), { force: true });
  });
  afterEach(() => {
    rmSync(join(realDir, "real-img.png"), { force: true });
    rmSync(join(realDir, "gone-img.png"), { force: true });
    rmSync(join(realDir, "url-img.png"), { force: true });
  });

  it("reloads bytes from disk for in-dir references", () => {
    writeFileSync(
      join(realDir, "real-img.png"),
      Buffer.from(PNG_B64, "base64"),
    );
    const text = `Before\n![lumo:real-img](file://${join(realDir, "real-img.png")})\nAfter`;
    const { content, images } = extractGeneratedImages(text);
    expect(images).toHaveLength(1);
    expect(images[0].image_id).toBe("real-img");
    expect(images[0].data).toBe(PNG_B64);
    expect(content).not.toContain("file://");
    expect(content).toContain('<lumo-image id="real-img"');
  });

  it("keeps the marker but adds no image for missing files", () => {
    const text = `![lumo:gone-img](file://${join(realDir, "gone-img.png")})`;
    const { content, images } = extractGeneratedImages(text);
    expect(images).toHaveLength(0);
    expect(content).toContain('<lumo-image id="gone-img"');
  });

  it("ignores paths outside the images dir (untrusted input)", () => {
    const outside = mkdtempSync(join(tmpdir(), "lumo-box-test-outside"));
    try {
      writeFileSync(join(outside, "evil.png"), Buffer.from(PNG_B64, "base64"));
      const text = `![lumo:evil](file://${join(outside, "evil.png")})`;
      const { images } = extractGeneratedImages(text);
      // Path rejected, but the id is sanitized and looked up in the images
      // dir where the file does not exist -> no image.
      expect(images).toHaveLength(0);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("reloads bytes from a box /images URL (clickable reference)", () => {
    writeFileSync(
      join(realDir, "url-img.png"),
      Buffer.from(PNG_B64, "base64"),
    );
    const text = `![lumo:url-img](http://127.0.0.1:3003/images/url-img.png)`;
    const { content, images } = extractGeneratedImages(text);
    expect(images).toHaveLength(1);
    expect(images[0].image_id).toBe("url-img");
    expect(images[0].data).toBe(PNG_B64);
    expect(content).toContain('<lumo-image id="url-img"');
    expect(content).not.toContain("/images/");
  });

  it("still parses inline data URLs (old clients, data-url mode)", () => {
    const text = `![lumo:xyz](data:image/png;base64,${PNG_B64})`;
    const { images } = extractGeneratedImages(text);
    expect(images).toHaveLength(1);
    expect(images[0].image_id).toBe("xyz");
  });
});

describe("stripUnresolvedMarkers", () => {
  it("keeps markers with a resolved image, strips fabricated ones", () => {
    const content =
      'Text A <lumo-image id="real" source="assistant" /> Text B <lumo-image id="fake" source="assistant" />';
    const out = stripUnresolvedMarkers(content, [
      { encrypted: false, image_id: "real", data: PNG_B64 },
    ]);
    expect(out).toContain('<lumo-image id="real"');
    expect(out).not.toContain('<lumo-image id="fake"');
    expect(out).toContain("[image reference removed: no image for this id]");
  });

  it("touches nothing when all ids resolve", () => {
    const content =
      '<lumo-image id="a" source="assistant" /><lumo-image id="b" source="assistant" />';
    const out = stripUnresolvedMarkers(content, [
      { encrypted: false, image_id: "a", data: PNG_B64 },
      { encrypted: false, image_id: "b", data: PNG_B64 },
    ]);
    expect(out).toBe(content);
  });
});
