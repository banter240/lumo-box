/**
 * server.apiPort / server.apiHttp.enabled: plain-HTTP listener when TLS is on.
 * Config plumbing; the server.ts gating needs real sockets, out of scope here.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { initConfig, tryGetServerConfig } from "../../src/app/config.js";

beforeAll(() => {
  initConfig("server");
});

describe("server.apiPort", () => {
  it("defaults to 0 with the toggle off (listener disabled)", () => {
    const cfg = tryGetServerConfig();
    expect(cfg?.apiPort).toBe(0);
    expect(cfg?.apiHttp?.enabled).toBe(false);
  });
});
