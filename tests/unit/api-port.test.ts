/**
 * server.apiPort: second plain-HTTP listener when TLS is on.
 * Config plumbing; 0 = off. The server.ts gating is covered by tsc +
 * startup logs, no real sockets needed here.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { initConfig, tryGetServerConfig } from "../../src/app/config.js";

beforeAll(() => {
  initConfig("server");
});

describe("server.apiPort", () => {
  it("defaults to 0 (listener off)", () => {
    expect(tryGetServerConfig()?.apiPort).toBe(0);
  });
});
