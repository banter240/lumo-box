import { describe, it, expect } from "vitest";
import { resolveClientSession } from "../../src/api/client-session.js";

describe("resolveClientSession", () => {
  it("reads OpenCode session id, client name, parent session and version", () => {
    expect(
      resolveClientSession({
        headers: {
          "x-opencode-session-id": "ses_abc123",
          "x-opencode-client": "build",
          "x-opencode-parent-session-id": "ses_parent",
          "user-agent": "opencode/1.4.0",
        },
      }),
    ).toEqual({
      harness: "build",
      userAgent: "opencode/1.4.0",
      sessionId: "ses_abc123",
      parentSessionId: "ses_parent",
    });
  });

  it("labels an OpenCode request by its session header alone", () => {
    expect(
      resolveClientSession({
        headers: { "x-opencode-session-id": "ses_abc123" },
      }),
    ).toEqual({
      harness: "opencode",
      userAgent: undefined,
      sessionId: "ses_abc123",
      parentSessionId: undefined,
    });
  });

  it("identifies Lumo Code by its User-Agent", () => {
    expect(
      resolveClientSession({ headers: { "user-agent": "lumo-code/1.2.0" } }),
    ).toEqual({ harness: "lumo-code", userAgent: "lumo-code/1.2.0" });
  });

  it("returns an empty mapping for missing headers", () => {
    expect(resolveClientSession({ headers: {} })).toEqual({});
  });

  it("carries an unknown User-Agent product as harness", () => {
    expect(
      resolveClientSession({ headers: { "user-agent": "curl/8.5" } }),
    ).toEqual({ harness: "curl", userAgent: "curl/8.5" });
  });

  it("ignores blank and non-string header values", () => {
    expect(
      resolveClientSession({
        headers: {
          "x-opencode-session-id": "   ",
          "x-opencode-client": 42,
          "user-agent": "",
        },
      }),
    ).toEqual({});
  });

  it("bounds header length", () => {
    const long = "ses_" + "a".repeat(500);
    const resolved = resolveClientSession({
      headers: { "x-opencode-session-id": long },
    });
    expect(resolved.sessionId).toHaveLength(200);
  });
});
