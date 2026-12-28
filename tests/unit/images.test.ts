import { describe, it, expect } from "vitest";
import {
  parseImageUrl,
  limitImages,
  stripImages,
  encryptTurnImages,
  hasPlaintextImages,
  MAX_IMAGES_PER_REQUEST,
  extractGeneratedImages,
  generatedImageMarkdown,
  stableImageId,
  imagePayloadChars,
  selectImageTools,
  lumoImageMarker,
} from "../../src/proton/image-encryption.js";
import {
  selectNativeTools,
  dropCollidingClientTools,
  IMAGE_TOOLS,
} from "../../src/lumo-client/native-tools.js";
import { Role, type Turn } from "../../src/lumo-client/types.js";
import { decryptUint8Array } from "@lumo/crypto/index.js";
import {
  generateRequestId,
  generateRequestKey,
  RequestEncryptionParams,
} from "@lumo/lib/lumo-api-client/index.js";

const PNG_B64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4,
]).toString("base64");

const img = (id: string) => ({ encrypted: false, image_id: id, data: PNG_B64 });

describe("parseImageUrl", () => {
  it("accepts base64 data URLs of supported types", () => {
    const r = parseImageUrl(`data:image/png;base64,${PNG_B64}`);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.image.data).toBe(PNG_B64);
      expect(r.image.encrypted).toBe(false);
      expect(r.image.image_id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      );
    }
  });

  it("rejects malformed base64 payloads", () => {
    expect(parseImageUrl("data:image/png;base64,not*base64!!").ok).toBe(false);
    expect(parseImageUrl("data:image/png;base64,abc").ok).toBe(false); // bad length
    expect(parseImageUrl("data:image/png;base64,ab=c").ok).toBe(false); // padding inside
  });

  it("imagePayloadChars counts only image data", () => {
    expect(
      imagePayloadChars([
        { role: Role.User, content: "hello", images: [img("1"), img("2")] },
        { role: Role.Assistant, content: "x" },
      ]),
    ).toBe(PNG_B64.length * 2);
  });

  it("rejects remote URLs (no fetching from the proxy)", () => {
    const r = parseImageUrl("https://example.com/cat.png");
    expect(r.ok).toBe(false);
  });

  it("rejects unsupported MIME types", () => {
    const r = parseImageUrl("data:image/svg+xml;base64,PHN2Zz4=");
    expect(r.ok).toBe(false);
  });

  it("rejects a payload whose magic bytes contradict the declared MIME type", () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString("base64");
    const r = parseImageUrl(`data:image/png;base64,${jpeg}`);
    expect(r.ok).toBe(false);
  });

  it("rejects a declared image type that is not a real image payload", () => {
    const r = parseImageUrl("data:image/png;base64,aGVsbG8gd29ybGQ="); // "hello world"
    expect(r.ok).toBe(false);
  });
});

describe("generated images", () => {
  it("round-trips markdown -> marker + WireImage", () => {
    const md = `Here:${generatedImageMarkdown("abc", PNG_B64)}Nice?`;
    expect(md).toContain(`![lumo:abc](data:image/png;base64,${PNG_B64})`);
    const { content, images } = extractGeneratedImages(md);
    expect(content).toBe(
      'Here:\n\n<lumo-image id="abc" source="assistant" />\n\nNice?',
    );
    expect(images).toEqual([
      { encrypted: false, image_id: "abc", data: PNG_B64 },
    ]);
  });

  it("leaves ordinary markdown images alone", () => {
    const text = "![cat](https://example.com/cat.png)";
    expect(extractGeneratedImages(text)).toEqual({ content: text, images: [] });
  });

  it("stableImageId is deterministic and UUID-shaped", () => {
    expect(stableImageId(PNG_B64)).toBe(stableImageId(PNG_B64));
    expect(stableImageId(PNG_B64)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });
});

describe("selectNativeTools", () => {
  it("keeps only the image tools the message asks for", () => {
    expect(
      selectNativeTools({
        includeInternal: false,
        webSearch: false,
        imageTools: ["describe_image"],
      }),
    ).toEqual(["describe_image"]);
  });
});

describe("dropCollidingClientTools", () => {
  const fn = (name: string) => ({
    type: "function" as const,
    function: { name, description: "", parameters: {} },
  });

  it("drops host tools that collide with a native tool offered on the same request", () => {
    // A host image tool (external backend the proxy does not control) arrives
    // alongside Lumo's native generate_image: two same-named schemas made the
    // model pick at random.
    expect(
      dropCollidingClientTools(
        [fn("generate_image"), fn("shell"), fn("read")],
        ["generate_image", "describe_image"],
      ),
    ).toEqual([fn("shell"), fn("read")]);
  });

  it("passes host tools through when no native tool collides", () => {
    const tools = [fn("shell"), fn("read")];
    expect(dropCollidingClientTools(tools, ["generate_image"])).toBe(tools);
  });

  it("passes host tools through when nothing is offered natively", () => {
    // Helper requests / routing.never: the host tool is the only image path.
    const tools = [fn("generate_image"), fn("shell")];
    expect(dropCollidingClientTools(tools, [])).toBe(tools);
  });

  it("collapses on empty client tools", () => {
    expect(
      dropCollidingClientTools(undefined, ["generate_image"]),
    ).toBeUndefined();
    expect(dropCollidingClientTools([], [])).toEqual([]);
  });

  it("compares after the agent-skill alias mapping", () => {
    // agent_skill is the wire alias of the host's `skill` tool; neither is a
    // native name, so both must survive any native offer set.
    expect(
      dropCollidingClientTools([fn("agent_skill")], ["generate_image"]),
    ).toEqual([fn("agent_skill")]);
  });
});

describe("selectImageTools", () => {
  const user = (content: string, images?: ReturnType<typeof img>[]): Turn => ({
    role: Role.User,
    content,
    ...(images ? { images } : {}),
  });
  const asst = (content: string, images?: ReturnType<typeof img>[]): Turn => ({
    role: Role.Assistant,
    content,
    ...(images ? { images } : {}),
  });
  const toolResult = user("[Tool Result: bash]\nok");

  // Structural exclusion: agent infrastructure turns are not real requests.
  it("ignores OpenCode instruction notices (skills list, date)", () => {
    const skills =
      "The available skills have changed. This list supersedes the previous available skills list.\n- image-gen: Generate images and draw illustrations\n- web: search the web for the latest news";
    // Notices layered over an older REAL user message keep the tools:
    // desktop parity — the model decides, infra noise must not hide capability.
    expect(
      selectImageTools([
        user("tu as redémarré la ressource ?"),
        { role: Role.Assistant, content: "ok" },
        user(skills),
      ]),
    ).toEqual([...IMAGE_TOOLS]);
    // A notice as the only turn: nothing genuine to answer, no tools.
    expect(
      selectImageTools([user("Today's date is now: Fri Nov 13 2026")]),
    ).toEqual([]);
  });

  it("ignores OpenCode's post-compaction checkpoint and shell notices", () => {
    const checkpoint = [
      "## Objective",
      "- Créer une icône pour l'app Compta et générer une image de fond",
      "## Work State",
      "### Completed",
      "- (none)",
      "### Active",
      "- dessine le logo",
      "## Next Move",
      "1. Chercher sur internet la dernière version d'ox_lib",
    ].join("\n");
    // Pure checkpoint: no genuine user message, no tools.
    expect(selectImageTools([user(checkpoint)])).toEqual([]);
    // A real message earlier in the loop survives notices stacked on top.
    expect(
      selectImageTools([
        user("dessine-moi un chat"),
        { role: Role.Assistant, content: "ok" },
        user("Fais un résumé"),
        user('<shell id="sh_1" state="completed" command="x">image</shell>'),
      ]),
    ).toEqual([...IMAGE_TOOLS]);
  });

  it("never offers tools on title / compaction requests", () => {
    expect(
      selectImageTools(
        [user("dessine un chat")],
        "You are a title generator. You output ONLY a thread title. Nothing else.",
      ),
    ).toEqual([]);
    const history = [
      user("dessine un chat"),
      asst('<lumo-image id="a" source="assistant" />', [img("a")]),
    ];
    expect(
      selectImageTools([
        ...history,
        user(
          "You MUST summarize the conversation above into a structured summary.",
        ),
      ]),
    ).toEqual([]);
  });

  it("offers ALL image tools on every genuine user message (desktop parity)", () => {
    // Desktop parity: the MODEL decides whether to call a tool, not a keyword
    // filter. Ordinary requests, mere image mentions, exotic word order —
    // all see the same three tools, like the Lumo web client on every send.
    for (const text of [
      "Dessine-moi un chat roux",
      "versuch ein avatar zu erstellen",
      "mach mir ein bild von einer katze",
      "Corrige le bug dans server.ts",
      "lance les tests",
      "update the docker image",
      "the avatar component crashes",
      "ok", // neutral reply to a generated image: capability stays visible
      '<lumo-image id="1" source="user" /> ok',
    ]) {
      expect(selectImageTools([user(text)]), text).toEqual([...IMAGE_TOOLS]);
    }
    // Attachment with neutral text, image mention in history — same tools.
    expect(selectImageTools([user("ok", [img("1")])])).toEqual([
      ...IMAGE_TOOLS,
    ]);
    expect(
      selectImageTools([
        user("dessine un chat"),
        asst('<lumo-image id="a" source="assistant" />', [img("a")]),
        user("corrige le bug dans server.ts"),
      ]),
    ).toEqual([...IMAGE_TOOLS]);
  });

  it("withdraws tools once a tool loop hits the image cap", () => {
    const after = (n: number) => [
      user("dessine un chat"),
      ...Array.from({ length: n }, (_, i) =>
        asst(`<lumo-image id="${i}" source="assistant" />`, [img(`${i}`)]),
      ),
      toolResult,
    ];
    // Below the cap the loop keeps its tools (analyze, compare, follow-up).
    expect(selectImageTools(after(1))).toEqual([...IMAGE_TOOLS]);
    expect(selectImageTools(after(2))).toEqual([...IMAGE_TOOLS]);
    // At the default cap (3) the runaway-generation guard kicks in.
    expect(selectImageTools(after(3))).toEqual([]);
    // The cap is configurable (server.imageToolsLoopCap).
    expect(selectImageTools(after(1), undefined, 1)).toEqual([]);
    expect(selectImageTools(after(3), undefined, 5)).toEqual([...IMAGE_TOOLS]);
    // Cap 0 disables the guard entirely: images never withdraw the tools.
    expect(selectImageTools(after(9), undefined, 0)).toEqual([...IMAGE_TOOLS]);
    // A fresh user message opens a new loop.
    expect(selectImageTools([...after(3), user("rends-le bleu")])).toEqual([
      ...IMAGE_TOOLS,
    ]);
  });
});

describe("limitImages", () => {
  it("keeps only the most recent images", () => {
    const turns: Turn[] = [
      {
        role: Role.User,
        content: "old",
        images: Array.from({ length: 8 }, (_, i) => img(`a${i}`)),
      },
      { role: Role.Assistant, content: "ok" },
      {
        role: Role.User,
        content: "new",
        images: Array.from({ length: 5 }, (_, i) => img(`b${i}`)),
      },
    ];
    const limited = limitImages(turns);
    const ids = limited.flatMap(
      (t) => t.images?.map((item: { image_id: string }) => item.image_id) ?? [],
    );
    expect(ids).toHaveLength(MAX_IMAGES_PER_REQUEST);
    expect(ids.slice(-5)).toEqual(["b0", "b1", "b2", "b3", "b4"]);
    expect(ids[0]).toBe("a3");
    expect(limited[0].content).toBe("old");
  });

  it("replaces the marker of a dropped image with the omitted placeholder", () => {
    const turns: Turn[] = [
      {
        role: Role.User,
        content: [
          "look at these",
          lumoImageMarker("a0", "user"),
          lumoImageMarker("a1", "user"),
        ].join("\n"),
        images: [img("a0"), img("a1")],
      },
    ];
    const limited = limitImages(turns, 1);
    expect(
      limited[0].images?.map((i: { image_id: string }) => i.image_id),
    ).toEqual(["a1"]);
    expect(limited[0].content).not.toContain('id="a0"');
    expect(limited[0].content).toContain(lumoImageMarker("a1", "user"));
    expect(limited[0].content).toContain("Image omitted to save context size");
  });

  it("stripImages removes all images", () => {
    const out = stripImages([
      { role: Role.User, content: "x", images: [img("1")] },
    ]);
    expect(out[0]).toEqual({ role: Role.User, content: "x" });
  });
});

describe("encryptTurnImages", () => {
  it("encrypts image bytes with the request key and request AD (U2L)", async () => {
    const params = new RequestEncryptionParams(
      await generateRequestKey(),
      generateRequestId(),
    );
    const turns: Turn[] = [
      { role: Role.User, content: "hi", images: [img("1")] },
    ];

    const out = await encryptTurnImages(turns, params);

    expect(hasPlaintextImages(out)).toBe(false);
    const enc = out[0].images![0];
    expect(enc.encrypted).toBe(true);
    expect(enc.image_id).toBe("1");
    expect(enc.data).not.toBe(PNG_B64);

    // Round-trip with the same AD the server uses for request turns.
    const ad = RequestEncryptionParams.getRequestAd(params.requestId);
    const plain = await decryptUint8Array(enc.data, params.requestKey, ad);
    expect(Buffer.from(plain).toString("base64")).toBe(PNG_B64);

    // Wrong AD must fail (AEAD binding to this request).
    await expect(
      decryptUint8Array(enc.data, params.requestKey, "lumo.request.other.turn"),
    ).rejects.toThrow();
  });

  it("detects plaintext images", () => {
    expect(hasPlaintextImages([{ role: Role.User, images: [img("1")] }])).toBe(
      true,
    );
    expect(hasPlaintextImages([{ role: Role.User, content: "x" }])).toBe(false);
  });
});
