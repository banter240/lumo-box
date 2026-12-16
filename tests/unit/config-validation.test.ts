import { describe, it, expect } from "vitest";
import { parseServerUserConfig } from "../../src/app/config.js";

describe("pacing config validation (zod refinements)", () => {
  it("accepts the shipped defaults", () => {
    expect(() => parseServerUserConfig({})).not.toThrow();
  });

  it("accepts a coherent server.pacing override", () => {
    expect(() =>
      parseServerUserConfig({ server: { pacing: { minIntervalMs: 2000 } } }),
    ).not.toThrow();
  });

  it("rejects maxJitterMs below minJitterMs", () => {
    expect(() =>
      parseServerUserConfig({ server: { pacing: { minJitterMs: 5000 } } }),
    ).toThrow(/maxJitterMs/);
  });

  it("rejects longPauseMaxMs below longPauseMinMs", () => {
    expect(() =>
      parseServerUserConfig({
        server: { pacing: { longPauseMinMs: 70000 } },
      }),
    ).toThrow(/longPauseMaxMs/);
  });
});

describe("tls.enabled legacy boolean migration", () => {
  it("accepts the new auto/on/off enum", () => {
    for (const enabled of ["auto", "on", "off"]) {
      expect(
        () => parseServerUserConfig({ server: { tls: { enabled } } }),
        enabled,
      ).not.toThrow();
    }
  });

  it("coerces a legacy boolean instead of failing validation", () => {
    expect(() =>
      parseServerUserConfig({ server: { tls: { enabled: true } } }),
    ).not.toThrow();
    expect(() =>
      parseServerUserConfig({ server: { tls: { enabled: false } } }),
    ).not.toThrow();
  });
});

describe("tool policy vocabulary migration (desktop gold standard)", () => {
  it("migrates legacy auto/deny spellings to auto_approve/disable", () => {
    // Legacy config.yaml still parses — the migration happens in
    // loadMergedConfig/parseServerUserConfig before schema validation.
    expect(() =>
      parseServerUserConfig({
        connectors: {
          filesystem: {
            enabled: true,
            roots: ["/tmp"],
            read: "auto",
            write: "deny",
          },
          bash: { enabled: true, policy: "auto" },
          browser: { enabled: false, policy: "deny" },
        },
      }),
    ).not.toThrow();
  });

  it("accepts the desktop vocabulary directly (auto_approve/ask/disable)", () => {
    expect(() =>
      parseServerUserConfig({
        connectors: {
          filesystem: {
            enabled: true,
            roots: ["/tmp"],
            read: "auto_approve",
            write: "disable",
          },
          bash: { enabled: true, policy: "ask" },
          browser: { enabled: false, policy: "auto_approve" },
        },
      }),
    ).not.toThrow();
  });

  it("rejects unknown policy values (e.g. 'always' — not a ToolPolicy)", () => {
    expect(() =>
      parseServerUserConfig({
        connectors: {
          bash: { enabled: true, policy: "always" },
        },
      }),
    ).toThrow();
  });
});

describe("multi-account / sync exclusivity (account isolation)", () => {
  it("accepts multi-account with sync off (the supported pairing)", () => {
    expect(() =>
      parseServerUserConfig({
        auth: { multiAccount: { enabled: true } },
      }),
    ).not.toThrow();
  });

  it("accepts sync with multi-account off (single-account sync)", () => {
    expect(() =>
      parseServerUserConfig({
        conversations: { enableSync: true },
      }),
    ).not.toThrow();
  });

  it("rejects multi-account together with sync", () => {
    expect(() =>
      parseServerUserConfig({
        auth: { multiAccount: { enabled: true } },
        conversations: { enableSync: true },
      }),
    ).toThrow(/multiAccount/);
  });
});
