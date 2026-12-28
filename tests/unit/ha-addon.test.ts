import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";
import { parseServerUserConfig } from "../../src/app/config.js";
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

  it("uses the existing key when the app option is left empty", () => {
    const config = toBoxConfig({}, keyFile, { server: { apiKey: "old-key" } });
    expect(config.server.apiKey).toBe("old-key");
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
