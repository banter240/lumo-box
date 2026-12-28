import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";
import { parseServerUserConfig } from "../../src/app/config.js";
import { cleanConfigText } from "../../src/app/config-clean.js";
import { loadDefaultsYaml } from "../../src/app/config-file.js";
import {
  toBoxConfig,
  DEFAULTS,
  renderMerged,
} from "../../ha-addon/lumo-box/config-gen.mjs";
import {
  isProxiedPath,
  rewriteHtml,
  rewriteLocation,
} from "../../ha-addon/lumo-box/ingress.mjs";
import { loadLocks } from "../../ha-addon/lumo-box/locks.mjs";

const ROOT = resolve(__dirname, "../..");
const manifest = parse(
  readFileSync(resolve(ROOT, "ha-addon/lumo-box/config.yaml"), "utf8"),
);
const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));

describe("Home Assistant app manifest", () => {
  it("ships the current package version", () => {
    expect(manifest.version).toBe(pkg.version);
  });

  it("declares every app option with a default and a schema entry", () => {
    const options = Object.keys(manifest.options).sort();
    const schema = Object.keys(manifest.schema).sort();
    const known = Object.keys(DEFAULTS).sort();
    expect(options).toEqual(schema);
    expect(options).toEqual(known);
  });

  it("does not expose options the app ignores", () => {
    expect(manifest.options).not.toHaveProperty("test_mode");
  });

  it("labels every option in the translation files", () => {
    const dir = resolve(ROOT, "ha-addon/lumo-box/translations");
    const locales = readdirSync(dir).filter((name) => name.endsWith(".yaml"));
    expect(locales).toContain("en.yaml");
    for (const file of locales) {
      const doc = parse(readFileSync(resolve(dir, file), "utf8"));
      const labels = doc?.configuration ?? {};
      for (const option of Object.keys(manifest.options)) {
        expect(labels[option]?.name, `${file}: ${option}.name`).toBeTruthy();
        expect(
          labels[option]?.description,
          `${file}: ${option}.description`,
        ).toBeTruthy();
      }
    }
  });

  it("publishes exactly the ports the deployment locks pin", () => {
    const locks = loadLocks("ha-addon");
    expect(Object.keys(manifest.ports).sort()).toEqual(
      [`${locks["server.port"]}/tcp`, `${locks["server.apiPort"]}/tcp`].sort(),
    );
    expect(manifest.watchdog).toBe(
      `http://[HOST]:[PORT:${locks["server.apiPort"]}]/health`,
    );
  });

  it("listens for ingress on the port the manifest declares", () => {
    const ingress = readFileSync(
      resolve(ROOT, "ha-addon/lumo-box/ingress.mjs"),
      "utf8",
    );
    const fallback = /INGRESS_PORT \?\? (\d+)/.exec(ingress);
    expect(Number(fallback?.[1])).toBe(manifest.ingress_port);
  });

  it("copies every Dockerfile source from the app folder build context", () => {
    const dockerfile = readFileSync(
      resolve(ROOT, "ha-addon/lumo-box/Dockerfile"),
      "utf8",
    );
    const contextFiles = dockerfile
      .split("\n")
      .map((line) => /^COPY\s+(?!-)(\S+)\s+\S+/.exec(line)?.[1])
      .filter((path): path is string => Boolean(path));
    expect(contextFiles.length).toBeGreaterThan(0);
    for (const file of contextFiles) {
      expect(() =>
        readFileSync(resolve(ROOT, "ha-addon/lumo-box", file)),
      ).not.toThrow();
    }
  });

  it("mounts the Home Assistant config folder for config.yaml edits", () => {
    expect(manifest.map).toEqual([
      { type: "homeassistant_config", read_only: false },
    ]);
  });
});

describe("Home Assistant app config", () => {
  const keyFile = "/data/vault-key";

  it("produces a config the box accepts", () => {
    const config = toBoxConfig(
      { apiKey: "a-long-secret-api-key-for-tests-0123456789" },
      keyFile,
    );
    expect(() => parseServerUserConfig(config)).not.toThrow();
  });

  it("rejects unknown options and a missing API key", () => {
    expect(() =>
      toBoxConfig({ apiKey: "key", unknownOption: true }, keyFile),
    ).toThrow(/unknownOption/);
    expect(() => toBoxConfig({}, keyFile)).toThrow(/apiKey/);
  });

  it("keeps the box in the app-managed posture", () => {
    const config = toBoxConfig({ apiKey: "key" }, keyFile);
    expect(config.updates.enabled).toBe(false);
    expect(config.webapp.enabled).toBe(false);
    expect(config.connectors.bash.enabled).toBe(false);
    expect(config.auth.vault.keyFilePath).toBe(keyFile);
    expect(config.server.tls.enabled).toBe("on");
    expect(config.server.apiHttp.enabled).toBe(true);
    expect(config.server.apiPort).toBe(3004);
  });

  it("keeps settings saved in the box UI across a restart", () => {
    const config = toBoxConfig({ apiKey: "key" }, keyFile, {
      server: { apiKey: "key", apiModelName: "my-model", queueConcurrency: 9 },
      log: { level: "debug" },
    });
    expect(config.server.apiModelName).toBe("my-model");
    expect(config.server.queueConcurrency).toBe(9);
    expect(config.log.level).toBe("debug");
    expect(config.server.apiPort).toBe(3004);
  });

  it("takes the API key from the app options, not from config.yaml", () => {
    const config = toBoxConfig({ apiKey: "new-key" }, keyFile, {
      server: { apiKey: "old-key" },
    });
    expect(config.server.apiKey).toBe("new-key");
    expect(() => toBoxConfig({}, keyFile)).toThrow(/apiKey/);
  });

  it("rewrites an existing config.yaml without dropping user comments", () => {
    const merged = renderMerged(
      "# my note\nserver:\n  apiKey: k # keep\n  apiModelName: mine\n",
      toBoxConfig({ apiKey: "k" }, keyFile, {
        server: { apiKey: "k", apiModelName: "mine" },
      }),
    );
    expect(merged).toContain("# my note");
    expect(merged).toContain("apiKey: k # keep");
    expect(merged).toContain("apiModelName: mine");
    expect(merged).toContain("apiPort: 3004");
  });

  it("cleans leftovers of a hand edit after config-gen", () => {
    process.env.BOX_DEPLOYMENT = "ha-addon";
    try {
      const merged = renderMerged(
        "webapp:\n  foo: 1\nlog:\n  level: 42\nupdates:\n  channel: dev\n",
        toBoxConfig({ apiKey: "k" }, keyFile, {
          server: { apiKey: "k" },
        }),
      );
      const cleaned = cleanConfigText(merged, loadDefaultsYaml());
      expect(cleaned.removed).toContain("webapp.foo");
      expect(cleaned.removed).toContain("updates.channel");
      expect(cleaned.invalid).toContain("log.level");
      expect(cleaned.text).not.toContain("foo");
      expect(cleaned.text).not.toContain("channel");
      expect(cleaned.text).not.toContain("level: 42");
      expect(cleaned.text).toContain("webapp:\n  enabled: false");
    } finally {
      delete process.env.BOX_DEPLOYMENT;
    }
  });

  it("enforces the deployment pin over a stale config", () => {
    const config = toBoxConfig({ apiKey: "key" }, keyFile, {
      updates: { enabled: true },
      webapp: { enabled: true },
      connectors: { bash: { enabled: true } },
      server: { apiKey: "key", apiPort: 9999, behindProxy: true },
    });
    expect(config.updates.enabled).toBe(false);
    expect(config.webapp.enabled).toBe(false);
    expect(config.connectors.bash.enabled).toBe(false);
    expect(config.server.apiPort).toBe(3004);
    expect(config.server.behindProxy).toBe(false);
  });
});

describe("Home Assistant ingress front", () => {
  const prefix = "/api/hassio_ingress/abc123";

  it("forwards the box UI pages and their endpoints", () => {
    for (const path of [
      "/auth",
      "/auth/sign-in/start",
      "/auth/quota-live",
      "/account",
      "/usage",
      "/config",
      "/logs",
      "/health",
      "/v1/config",
      "/v1/config/export",
      "/v1/config/import",
      "/v1/logs",
      "/v1/restart",
      "/v1/shutdown",
      "/v1/update",
      "/ui-login",
      "/ui-logout",
      "/images/abc-123.png",
    ]) {
      expect(isProxiedPath(path), path).toBe(true);
    }
  });

  it("leaves the web app and API surface closed", () => {
    for (const path of [
      "/",
      "/v1/responses",
      "/v1/chat/completions",
      "/v1/auth/status",
      "/lumo-bridge/invoke",
      "/metrics",
      "/config/extra",
      "/authentication",
    ]) {
      expect(isProxiedPath(path), path).toBe(false);
    }
  });

  it("prefixes root-absolute URLs and redirects", () => {
    const html = `<a href="/config">c</a><script>fetch('/v1/config')</script>`;
    expect(rewriteHtml(html, prefix)).toBe(
      `<a href="${prefix}/config">c</a><script>fetch('${prefix}/v1/config')</script>`,
    );
    expect(rewriteLocation("/auth", prefix)).toBe(`${prefix}/auth`);
    expect(rewriteLocation(`${prefix}/auth`, prefix)).toBe(`${prefix}/auth`);
    expect(rewriteLocation("https://example.com/", prefix)).toBe(
      "https://example.com/",
    );
  });
});
