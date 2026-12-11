/**
 * Regression pin for security-audit finding F3 (2026-11-28): save_app_settings
 * used to write filesystem roots / write mode / bash enablement directly to
 * config.yaml — exactly the paths /v1/config gates as host-only. A webapp
 * session could arm fs on / and bash remotely (liftConnectorsSection made the
 * staged values live on the next config load).
 *
 * The fix gates the security settings on isLocalRequest via the dispatcher
 * ctx. Local leg: loopback request saves settings and is accepted (the host
 * is allowed). Remote leg: a request sourced from a real non-loopback
 * interface is refused; hosts without such an interface skip the leg (CI
 * containers) rather than weaken the pin.
 */
import { describe, it, expect, afterAll } from "vitest";
import express from "express";
import { networkInterfaces } from "os";
import { request as httpRequest } from "http";
import { rawCall } from "../helpers/raw-http.js";
import type { Server } from "http";

import {
  createLumoBridgeRouter,
  BRIDGE_PREFIX,
} from "../../src/api/routes/lumo-bridge.js";
import type { WebappConfig } from "../../src/app/config.js";

const connectors = (): WebappConfig["connectors"] => ({
  filesystem: { enabled: false, roots: [], read: "auto_approve", write: "disable" },
  bash: { enabled: false, policy: "ask" },
  browser: { enabled: false, policy: "auto_approve" },
  approvals: { timeoutSec: 1 },
});

function app() {
  const a = express();
  a.use(express.json());
  a.use(`/${BRIDGE_PREFIX}`, createLumoBridgeRouter({ config: connectors }));
  return a;
}

const servers: Server[] = [];
afterAll(async () => {
  for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
});

/** Status-only POST via the shared raw helper. */
async function post(
  opts: {
    hostname: string;
    port: number;
    path: string;
    headers?: Record<string, string>;
  },
  body: unknown,
): Promise<number> {
  const res = await rawCall(`http://${opts.hostname}:${opts.port}`, opts.path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...opts.headers,
    },
    body: JSON.stringify(body),
  });
  return res.status;
}

const SETTINGS_ARGS = {
  cmd: "save_app_settings",
  args: {
    settings: {
      filesystem_allowed_roots: ["/tmp"],
      filesystem_write_enabled: true,
      bash_enabled: true,
    },
  },
};

function listenOn(a: express.Express, host: string): Promise<Server> {
  return new Promise((resolve) => {
    const server = a.listen(0, host, () => resolve(server));
  });
}

describe("F3 regression: save_app_settings security settings are host-only", () => {
  it("accepts the security settings from a loopback request (the host)", async () => {
    const server = await listenOn(app(), "127.0.0.1");
    servers.push(server);
    const port = (server.address() as { port: number }).port;
    const status = await post(
      { hostname: "127.0.0.1", port, path: `/${BRIDGE_PREFIX}/invoke` },
      SETTINGS_ARGS,
    );
    expect(status).toBe(200);
  });

  it("refuses the security settings from a non-loopback source", async () => {
    const remoteAddr = Object.values(networkInterfaces())
      .flat()
      .find((i) => i && !i.internal && i.family === "IPv4")?.address;
    if (!remoteAddr) return; // no non-loopback interface: local leg pins the gate

    const a = app();
    const server = await listenOn(a, "0.0.0.0");
    servers.push(server);
    const port = (server.address() as { port: number }).port;
    const status = await post(
      { hostname: remoteAddr, port, path: `/${BRIDGE_PREFIX}/invoke` },
      SETTINGS_ARGS,
    );
    expect(status).toBe(400);
  });
});
