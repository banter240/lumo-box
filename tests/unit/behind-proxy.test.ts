/**
 * Audit F4 pins: rate-limit identity behind reverse proxies.
 *
 * Without `server.behindProxy`, a forged X-Forwarded-For must not change
 * the client identity the attempt gates see (every direct client would
 * otherwise get a fresh gate bucket per spoofed header). With the opt-in,
 * the leftmost XFF entry becomes the identity so one attacker cannot lock
 * the gate globally for everyone behind the proxy.
 */
import { describe, it, expect } from "vitest";
import express from "express";
import type { Server } from "http";

import { clientIp, createAttemptGate } from "../../src/api/attempt-limit.js";
import { rawCall } from "../helpers/raw-http.js";

describe("clientIp behind proxy", () => {
  const req = (xff?: string) =>
    ({
      headers: xff ? { "x-forwarded-for": xff } : {},
      ip: "10.0.0.9",
      socket: { remoteAddress: "10.0.0.9" },
    }) as unknown as Parameters<typeof clientIp>[0];

  it("ignores a forged XFF header when behindProxy is off", () => {
    expect(clientIp(req("9.9.9.9"), false)).toBe("10.0.0.9");
    expect(clientIp(req("9.9.9.9"))).toBe("10.0.0.9");
  });

  it("takes the leftmost XFF entry when behindProxy is on", () => {
    expect(clientIp(req("198.51.100.7, 10.0.0.9"), true)).toBe("198.51.100.7");
  });

  it("falls back to the socket address without XFF even when trusted", () => {
    expect(clientIp(req(), true)).toBe("10.0.0.9");
  });

  it("handles repeated XFF headers by taking the first entry", () => {
    expect(clientIp(req(["198.51.100.7", "203.0.113.5"]), true)).toBe(
      "198.51.100.7",
    );
  });
});

describe("attempt gates isolate clients", () => {
  it("locks only the exhausted identity, not everyone", () => {
    const gate = createAttemptGate(2);
    expect(gate.allow("a")).toBe(true);
    expect(gate.allow("a")).toBe(true);
    expect(gate.allow("a")).toBe(false);
    expect(gate.allow("b")).toBe(true);
  });

  it("clears the count after success", () => {
    const gate = createAttemptGate(1);
    expect(gate.allow("a")).toBe(true);
    expect(gate.allow("a")).toBe(false);
    gate.success("a");
    expect(gate.allow("a")).toBe(true);
  });
});

describe("clientIp reads the behindProxy opt-in from the config (SSOT)", () => {
  it("defaults to socket identity outside server mode", () => {
    const req = {
      headers: {},
      ip: "10.0.0.9",
      socket: { remoteAddress: "10.0.0.9" },
    };
    // Outside server mode tryGetServerConfig() is undefined: the default
    // argument must fall back to socket identity even with XFF present.
    expect(clientIp(req as never)).toBe("10.0.0.9");
  });
});

// End-to-end: the gate route sees distinct identities per XFF when the
// server config declares behindProxy. Uses a scratch express app wired
// exactly like the auth routes: clientIp(req, behindProxy) -> gate.
describe("per-client gating over HTTP", () => {
  const servers: Server[] = [];

  function gateApp(behindProxy: boolean) {
    const gate = createAttemptGate(2);
    const app = express();
    app.get("/g", (req, res) => {
      const ok = gate.allow(clientIp(req, behindProxy));
      res.status(ok ? 200 : 429).json({ ok });
    });
    return app;
  }

  function get(port: number, xff?: string): Promise<number> {
    return rawCall(`http://127.0.0.1:${port}`, "/g", {
      headers: xff ? { "x-forwarded-for": xff } : {},
    }).then((res) => res.status);
  }

  it("spoofed XFF cannot rotate gate buckets when behindProxy is off", async () => {
    const server = gateApp(false).listen(0, "127.0.0.1");
    servers.push(server);
    await new Promise<void>((r) => server.once("listening", r));
    const port = (server.address() as { port: number }).port;
    expect(await get(port, "9.9.9.9")).toBe(200);
    expect(await get(port, "8.8.8.8")).toBe(200);
    // Third hit from the SAME socket identity exhausts the gate...
    expect(await get(port)).toBe(429);
    // ...and spoofed headers do not resurrect it.
    expect(await get(port, "7.7.7.7")).toBe(429);
  });

  it("distinct XFF identities get distinct buckets when behindProxy is on", async () => {
    const server = gateApp(true).listen(0, "127.0.0.1");
    servers.push(server);
    await new Promise<void>((r) => server.once("listening", r));
    const port = (server.address() as { port: number }).port;
    expect(await get(port, "198.51.100.1")).toBe(200);
    expect(await get(port, "198.51.100.1")).toBe(200);
    expect(await get(port, "198.51.100.1")).toBe(429);
    // A different client is unaffected — no global lock.
    expect(await get(port, "198.51.100.2")).toBe(200);
  });
});
