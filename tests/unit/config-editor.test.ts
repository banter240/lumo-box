import { describe, it, expect } from "vitest";
import { Document, parseDocument } from "yaml";
import {
  applyConfigEdits,
  applyEditsToDocument,
  cleanupConfigDocument,
  coerceFieldValue,
  fieldCategory,
  pruneUnknownConfig,
  redactSecrets,
  resetAllEdits,
  walkConfigFields,
} from "../../src/app/config-editor.js";

const defaults = {
  server: {
    apiKey: "default-key",
    enableWebSearch: false,
    port: 3003,
    instructions: { fallback: "Be concise." },
  },
  conversations: { enableSync: false },
};

describe("walkConfigFields", () => {
  it("marks overrides and hides secret values", () => {
    const fields = walkConfigFields(defaults, {
      server: { apiKey: "real-secret", enableWebSearch: true },
    });
    const key = fields.find((f) => f.path === "server.apiKey");
    const search = fields.find((f) => f.path === "server.enableWebSearch");
    expect(key?.kind).toBe("secret");
    expect(key?.value).toBeNull();
    expect(key?.overridden).toBe(true);
    expect(search?.value).toBe(true);
    expect(search?.overridden).toBe(true);
  });

  it("exposes dropdown choices for enums", () => {
    const fields = walkConfigFields(
      {
        auth: { method: "browser" },
        log: { level: "info" },
        server: { reasoning: { default: "none" } },
      },
      {},
    );
    expect(fields.find((f) => f.path === "auth.method")?.choices).toEqual([
      "login",
      "rclone",
    ]);
    expect(fields.find((f) => f.path === "log.level")?.choices).toContain(
      "debug",
    );
    expect(
      fields.find((f) => f.path === "server.reasoning.default")?.kind,
    ).toBe("choice");
  });

  it("puts everyday knobs, prompts, and glue in sidebar categories", () => {
    const fields = walkConfigFields(
      {
        server: {
          enableWebSearch: false,
          allowedModels: ["lumo"],
          instructions: { forTools: "protocol", template: "{{tools}}" },
        },
      },
      {},
    );
    expect(fields.find((f) => f.path === "server.allowedModels")?.kind).toBe(
      "stringList",
    );
    expect(
      fields.find((f) => f.path === "server.enableWebSearch")?.hint,
    ).toMatch(/web_search/i);
    expect(
      fields.find((f) => f.path === "server.enableWebSearch")?.label,
    ).toMatch(/web search/i);
    expect(
      fields.find((f) => f.path === "server.enableWebSearch")?.category,
    ).toBe("toolsGeneral");
    expect(
      fields.find((f) => f.path === "server.instructions.forTools")?.category,
    ).toBe("promptsGeneral");
    expect(
      fields.find((f) => f.path === "server.instructions.template")?.category,
    ).toBe("expertTemplates");
    expect(fieldCategory("cli.instructions.forLocalActions")).toBe(
      "cliPrompts",
    );
    // CLI template lives with its siblings; inheriting the server template's
    // copy (SUFFIX_ALIAS) documented the wrong variables there.
    expect(fieldCategory("cli.instructions.template")).toBe("cliPrompts");
    expect(fieldCategory("cli.localActions.executors.python")).toBe(
      "expertExecutors",
    );
  });

  it("renders base prompts above drop-in modules regardless of YAML position", () => {
    // YAML order here mirrors the real defaults: customTools (modules) first.
    const fields = walkConfigFields(
      {
        server: {
          customTools: {
            modules: { homeAssistant: { enabled: false, prompt: "ha" } },
          },
          instructions: { forTools: "protocol" },
        },
      },
      {},
    );
    const idxForTools = fields.findIndex(
      (f) => f.path === "server.instructions.forTools",
    );
    const idxHaEnabled = fields.findIndex(
      (f) => f.path === "server.customTools.modules.homeAssistant.enabled",
    );
    expect(idxForTools).toBeGreaterThanOrEqual(0);
    expect(idxHaEnabled).toBeGreaterThan(idxForTools);
  });

  it("aliases CLI injectInto copy and keeps a distinct label", () => {
    const fields = walkConfigFields(
      {
        server: { instructions: { injectInto: "last" } },
        cli: { instructions: { injectInto: "first" } },
      },
      {},
    );
    const server = fields.find(
      (f) => f.path === "server.instructions.injectInto",
    );
    const cli = fields.find((f) => f.path === "cli.instructions.injectInto");
    expect(cli?.label).toMatch(/^CLI:/);
    expect(cli?.more).toBe(server?.more);
    expect(cli?.choices).toEqual(server?.choices);
  });

  it("ships extraModels as one array with four lite/max combos", () => {
    const fields = walkConfigFields(
      {
        server: { extraModels: [] },
      },
      {},
    );
    const extra = fields.find((f) => f.path === "server.extraModels");
    expect(extra?.kind).toBe("json");
    expect(extra?.examples).toHaveLength(1);
    expect(extra?.examples?.[0]?.label).toMatch(/four aliases/i);
    const value = extra?.examples?.[0]?.value ?? "";
    expect(value).toMatch(/lumo-lite-fast/);
    expect(value).toMatch(/lumo-lite-thinking/);
    expect(value).toMatch(/lumo-max-fast/);
    expect(value).toMatch(/lumo-max-thinking/);
    expect(JSON.parse(value)).toHaveLength(4);
    expect(extra?.more).toMatch(/same array/i);
  });
});

describe("redactSecrets", () => {
  it("strips server.apiKey", () => {
    const redacted = redactSecrets({
      server: { apiKey: "real-secret", port: 3003 },
    });
    expect(redacted.server.apiKey).toBeNull();
    expect(redacted.server.port).toBe(3003);
  });
});

describe("applyConfigEdits", () => {
  it("writes overrides and ignores empty secret", () => {
    const next = applyConfigEdits({ server: { apiKey: "keep-me" } }, defaults, {
      changes: {
        "server.enableWebSearch": true,
        "server.apiKey": "",
      },
    });
    expect(next).toEqual({
      server: { apiKey: "keep-me", enableWebSearch: true },
    });
  });

  it("resets a path and drops empty parents", () => {
    const next = applyConfigEdits(
      { conversations: { enableSync: true } },
      defaults,
      { resets: ["conversations.enableSync"] },
    );
    expect(next).toEqual({});
  });

  it("rejects unknown paths", () => {
    expect(() =>
      applyConfigEdits({}, defaults, { changes: { "server.nope": true } }),
    ).toThrow(/Unknown config path/);
  });

  it("resetAllEdits keeps the API key path out of resets", () => {
    const edits = resetAllEdits(defaults);
    expect(edits.resets).toContain("server.port");
    expect(edits.resets).not.toContain("server.apiKey");
    const next = applyConfigEdits(
      { server: { apiKey: "keep-me", port: 9999, enableWebSearch: true } },
      defaults,
      edits,
    );
    expect(next).toEqual({ server: { apiKey: "keep-me" } });
  });

  it("skips reset paths that are not in the YAML document", () => {
    const doc = new Document({ server: { apiKey: "keep-me", port: 9999 } });
    applyEditsToDocument(doc, defaults, {
      resets: [
        "server.enableWebSearch",
        "server.port",
        "conversations.enableSync",
      ],
    });
    expect(doc.toJS()).toEqual({ server: { apiKey: "keep-me" } });
  });

  it("parses comma-separated model lists", () => {
    expect(
      coerceFieldValue("server.allowedModels", ["lumo"], "lumo, lumo-max"),
    ).toEqual(["lumo", "lumo-max"]);
  });
});

describe("config cleanup (prune unknown keys)", () => {
  const defs = {
    auth: { method: "login" },
    server: { port: 3003, customTools: { modules: {} } },
  };

  it("drops unknown keys and empty parents, keeps known overrides", () => {
    const { config, removed } = pruneUnknownConfig(
      {
        auth: {
          method: "login",
          multiAccount: { strategy: "balanced", routing: "bucket" },
        },
        server: { port: 4000, nope: 1 },
      },
      defs,
    );
    expect(removed).toEqual(["auth.multiAccount", "server.nope"]);
    expect(config).toEqual({
      auth: { method: "login" },
      server: { port: 4000 },
    });
  });

  it("keeps arbitrary keys in open-record maps", () => {
    const { config, removed } = pruneUnknownConfig(
      { server: { customTools: { modules: { myModule: { enabled: true } } } } },
      defs,
    );
    expect(removed).toEqual([]);
    expect(config).toEqual({
      server: { customTools: { modules: { myModule: { enabled: true } } } },
    });
  });

  it("lifts legacy server.pacing and webapp.connectors before pruning", () => {
    const liftedDefs = {
      ...defs,
      pacing: { enabled: true },
      connectors: { filesystem: { enabled: false } },
      webapp: { enabled: false },
    };
    const { config, removed } = pruneUnknownConfig(
      {
        server: { pacing: { enabled: false } },
        webapp: { connectors: { filesystem: { enabled: true } } },
      },
      liftedDefs,
    );
    expect(removed).toEqual([]);
    expect(config).toEqual({
      pacing: { enabled: false },
      connectors: { filesystem: { enabled: true } },
    });
  });

  it("accepts server.pacing against defaults that keep it under server", () => {
    const shippedDefaults = {
      ...defs,
      server: { ...defs.server, pacing: { enabled: true } },
    };
    const { config, removed } = pruneUnknownConfig(
      { server: { pacing: { enabled: false } } },
      shippedDefaults,
    );
    expect(removed).toEqual([]);
    expect(config).toEqual({ pacing: { enabled: false } });
  });

  it("document cleanup matches the object cleanup and keeps comments", () => {
    const doc = parseDocument(
      "# keep me\nauth:\n  method: login\n  legacyKey: x\nserver:\n  port: 4100\n",
    );
    const removed = cleanupConfigDocument(doc, defs);
    expect(removed).toEqual(["auth.legacyKey"]);
    expect(doc.toJS()).toEqual({
      auth: { method: "login" },
      server: { port: 4100 },
    });
    expect(doc.toString()).toContain("# keep me");
  });
});
