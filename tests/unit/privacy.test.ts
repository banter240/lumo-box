/**
 * Privacy guard (Stage 1 patterns): config plumbing, masking round trip
 * through LumoClient, and the napi seam (guarded by addon presence so the
 * Node-only CI job stays green without a Rust toolchain).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, writeFileSync } from "fs";
import { join } from "path";
import { LumoClient } from "../../src/lumo-client/client.js";
import { Role } from "../../src/lumo-client/types.js";
import type { ProtonApiOptions } from "../../src/lumo-client/types.js";
import { getPrivacyConfig, reloadConfig, parseServerUserConfig } from "../../src/app/config.js";
import { setDataDir, getDataDir } from "../../src/app/paths.js";
import { createScratchEnv } from "../helpers/scratch-dir.js";

function sseStream(chunks: object[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const lines = [
    ...chunks.map((c) => `data:${JSON.stringify(c)}\n`),
    "data:[DONE]\n",
  ];
  return new ReadableStream({
    start(controller) {
      for (const l of lines) controller.enqueue(enc.encode(l));
      controller.close();
    },
  });
}

const cc = (delta: object, extra: object = {}) => ({
  object: "CompletionChunk",
  model: "lumo-max",
  choices: [{ index: 0, delta }],
  ...extra,
});

function makeClient(handler: (opts: ProtonApiOptions) => object[]) {
  const api = vi.fn(async (opts: ProtonApiOptions) => sseStream(handler(opts)));
  const client = new LumoClient(api as never, { enableEncryption: false });
  return { client, api };
}

const ADDON = join(process.cwd(), "build", "Release", "lumo-tools-core-napi.node");
const addonAvailable = existsSync(ADDON);

const scratchEnv = createScratchEnv("lumo-privacy-");
const ORIGINAL_DATA_DIR = getDataDir();
afterEach(() => {
  setDataDir(ORIGINAL_DATA_DIR);
  reloadConfig();
  scratchEnv.dispose();
});

function enablePrivacy(extraYaml = ""): void {
  const dir = scratchEnv.dir();
  writeFileSync(
    join(dir, "config.yaml"),
    `server:\n  privacy:\n    enabled: true\n${extraYaml}`,
  );
  reloadConfig();
}

describe("privacy config", () => {
  it("ships disabled with empty lists", () => {
    const cfg = getPrivacyConfig();
    expect(cfg).toEqual({ enabled: false, entities: [], deny: [], allow: [] });
  });

  it("accepts the privacy overrides", () => {
    expect(() =>
      parseServerUserConfig({
        server: {
          privacy: {
            enabled: true,
            entities: ["EMAIL_ADDRESS"],
            deny: ["Jane Doe"],
            allow: ["help@acme.io"],
          },
        },
      }),
    ).not.toThrow();
  });

  it("rejects an empty string as an entity name", () => {
    expect(() =>
      parseServerUserConfig({ server: { privacy: { entities: [""] } } }),
    ).toThrow();
  });
});

describe("privacy guard in LumoClient", () => {
  it.skipIf(!addonAvailable)(
    "masks the outbound request copy and restores placeholders in the reply",
    async () => {
      enablePrivacy();
      let sentBody: { messages?: { role: string; content: string }[] } = {};
      const { client } = makeClient((opts) => {
        sentBody = opts.data as typeof sentBody;
        return [cc({ content: "Mail <EMAIL_ADDRESS_1> now." })];
      });
      const turns = [
        { role: Role.User, content: "write to ada@lovelace.dev" },
      ];
      const res = await client.chatWithHistory(turns, undefined, {
        conversationId: "conv-1",
      });
      const raw = JSON.stringify(sentBody);
      expect(raw).not.toContain("ada@lovelace.dev");
      expect(raw).toContain("<EMAIL_ADDRESS_1>");
      expect(res.message.content).toBe("Mail ada@lovelace.dev now.");
      // The caller's turns are untouched (persisted history stays raw).
      expect(turns[0].content).toBe("write to ada@lovelace.dev");
    },
  );

  it.skipIf(!addonAvailable)(
    "keeps the same placeholder across requests of one conversation",
    async () => {
      enablePrivacy();
      const bodies: string[] = [];
      const { client } = makeClient((opts) => {
        bodies.push(JSON.stringify(opts.data));
        return [cc({ content: "ok" })];
      });
      await client.chatWithHistory(
        [{ role: Role.User, content: "from ada@lovelace.dev" }],
        undefined,
        { conversationId: "conv-stable" },
      );
      await client.chatWithHistory(
        [{ role: Role.User, content: "also ada@lovelace.dev" }],
        undefined,
        { conversationId: "conv-stable" },
      );
      expect(bodies[0]).toContain("<EMAIL_ADDRESS_1>");
      expect(bodies[1]).toContain("<EMAIL_ADDRESS_1>");
      expect(bodies[1]).not.toContain("ada@lovelace.dev");
    },
  );

  it.skipIf(!addonAvailable)(
    "restores placeholders split across streamed chunks",
    async () => {
      enablePrivacy();
      const { client } = makeClient(() => [
        cc({ content: "mail <EMA" }),
        cc({ content: "IL_ADDRESS" }),
        cc({ content: "_1> now" }),
      ]);
      const chunks: string[] = [];
      const res = await client.chatWithHistory(
        [{ role: Role.User, content: "ada@lovelace.dev" }],
        (c) => chunks.push(c),
        { conversationId: "conv-split" },
      );
      expect(res.message.content).toBe("mail ada@lovelace.dev now");
      expect(chunks.join("")).toBe("mail ada@lovelace.dev now");
    },
  );

  it.skipIf(!addonAvailable)(
    "restores placeholders in tool-call arguments on the way back",
    async () => {
      enablePrivacy();
      const { client } = makeClient(() => [
        cc({
          tool_calls: [
            {
              index: 0,
              id: "c1",
              function: {
                name: "user__write",
                arguments: JSON.stringify({
                  path: "x",
                  content: "<EMAIL_ADDRESS_1>",
                }),
              },
            },
          ],
        }),
        cc({ content: "done" }),
      ]);
      const res = await client.chatWithHistory(
        [{ role: Role.User, content: "to ada@lovelace.dev" }],
        undefined,
        { conversationId: "conv-tool", clientTools: [
          {
            type: "function",
            function: {
              name: "user__write",
              description: "writes",
              parameters: { type: "object", properties: {} },
            },
          },
        ] },
      );
      const call = res.clientToolCalls?.[0];
      expect(call).toBeDefined();
      expect(JSON.stringify(call?.arguments)).toContain("ada@lovelace.dev");
    },
  );

  it.skipIf(!addonAvailable)(
    "masks tool descriptions and parameter schemas but keeps tool names",
    async () => {
      enablePrivacy("    deny:\n      - Acme\n");
      let sentBody: string = "";
      const { client } = makeClient((opts) => {
        sentBody = JSON.stringify(opts.data);
        return [cc({ content: "ok" })];
      });
      await client.chatWithHistory(
        [{ role: Role.User, content: "hi" }],
        undefined,
        {
          conversationId: "conv-tools",
          clientTools: [
            {
              type: "function",
              function: {
                name: "Acme_lookup",
                description: "Ask ada@lovelace.dev at Acme",
                parameters: {
                  type: "object",
                  properties: {
                    Acme: { type: "string", description: "an Acme id" },
                  },
                },
              },
            },
          ],
        },
      );
      expect(sentBody).toContain("Acme_lookup");
      expect(sentBody).not.toContain("ada@lovelace.dev");
      expect(sentBody).toContain("<EMAIL_ADDRESS_1>");
      expect(sentBody).toContain("an <DENYLIST_1> id");
      const parsed = JSON.parse(sentBody) as {
        tools: { function?: { name: string; parameters: { properties: Record<string, { type: string }> } } }[];
      };
      const tool = parsed.tools.find((t) => t.function?.name === "Acme_lookup");
      // Property names stay: the model calls schemas by them.
      expect(tool?.function?.parameters.properties.Acme).toMatchObject({ type: "string" });
    },
  );

  it.skipIf(!addonAvailable)(
    "leaves the outbound request alone while privacy is off",
    async () => {
      let sentBody: string = "";
      const { client } = makeClient((opts) => {
        sentBody = JSON.stringify(opts.data);
        return [cc({ content: "mail <EMAIL_ADDRESS_1>" })];
      });
      await client.chatWithHistory(
        [{ role: Role.User, content: "ada@lovelace.dev" }],
        undefined,
        { conversationId: "conv-off" },
      );
      expect(sentBody).toContain("ada@lovelace.dev");
    },
  );
});
