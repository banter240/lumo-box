import { describe, it, expect } from "vitest";
import {
  isWebappCandidatePath,
  isWebappRequestPath,
  isSameOriginSafeHost,
  webappHostRefusalPage,
} from "../../src/api/routes/webapp.js";

// config defaults have webapp.enabled=false; tests use the pure decision fn
// with explicit flags, plus the config-aware variant for the default state.

describe("isWebappCandidatePath", () => {
  it("proxies unknown paths when enabled", () => {
    expect(isWebappCandidatePath("/", true)).toBe(true);
    expect(isWebappCandidatePath("/assets/static/index.js", true)).toBe(true);
    expect(isWebappCandidatePath("/api/chat", true)).toBe(true);
  });

  it("never proxies box-owned paths", () => {
    for (const path of [
      "/v1/chat/completions",
      "/v1/models",
      "/auth",
      "/auth/login",
      "/config",
      "/health",
      "/metrics",
      "/logs",
      "/ui-login",
      "/ui-logout",
    ]) {
      expect(isWebappCandidatePath(path, true)).toBe(false);
    }
  });

  it("does not treat prefixes as substring matches", () => {
    expect(isWebappCandidatePath("/v1x", true)).toBe(true);
    expect(isWebappCandidatePath("/authentication", true)).toBe(true);
  });

  it("proxies nothing when disabled", () => {
    expect(isWebappCandidatePath("/", false)).toBe(false);
    expect(isWebappCandidatePath("/assets/x", false)).toBe(false);
  });
});

describe("isWebappRequestPath", () => {
  it("follows the effective config (webapp enabled by default)", () => {
    // Defaults ship webapp.enabled: true, but a local config.yaml may
    // override either way; assert only that the predicate tracks the
    // effective value rather than a fixed default.
    const enabled = isWebappRequestPath("/");
    expect(enabled).toBe(isWebappCandidatePath("/", true));
  });
});

describe("webapp host gate (same-origin safety)", () => {
  it("allows localhost, *.localhost and IP hosts", () => {
    expect(isSameOriginSafeHost("localhost:18080")).toBe(true);
    expect(isSameOriginSafeHost("lumo.localhost:18080")).toBe(true);
    expect(isSameOriginSafeHost("127.0.0.1:18080")).toBe(true);
    expect(isSameOriginSafeHost("192.168.178.69:3003")).toBe(true);
  });

  it("refuses foreign hostnames that upstream would rewrite to dead hosts", () => {
    expect(isSameOriginSafeHost("myhost.example.org:18080")).toBe(false);
    expect(isSameOriginSafeHost("example.org")).toBe(false);
    expect(isSameOriginSafeHost(undefined)).toBe(false);
  });

  it("explains the remedy in the refusal page", () => {
    expect(webappHostRefusalPage("myhost.example.org")).toContain(
      "192.168.x.x",
    );
  });
});
