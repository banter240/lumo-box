/**
 * Webapp proxy access control: the same machine-or-unlock gate as the web
 * UI must hold for proxied Lumo app paths, or a network peer could tunnel
 * through this server's Proton connection unauthenticated.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import type { Server } from "http";
import {
  createUiLoginRouter,
  setupAuthMiddleware,
} from "../../src/api/middleware.js";
import { UI_SESSION_COOKIE } from "../../src/api/access.js";
import { listen, closeServer } from "../helpers/listen.js";
import { rawCall as call, cookieFrom } from "../helpers/raw-http.js";

const KEY = "test-key-that-is-long-enough-123";
const WEBAPP_ON = (_path: string) => true;

/** Unlock via the real login flow; returns the bare cookie pair. */
async function unlockCookie(baseUrl: string, host: string): Promise<string> {
  const res = await call(baseUrl, "/ui-login", {
    method: "POST",
    headers: {
      Host: host,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: `key=${KEY}&next=%2F`,
  });
  const entry = cookieFrom(res, UI_SESSION_COOKIE);
  if (!entry) throw new Error(`no session cookie: ${res.status}`);
  return entry.split(";")[0]!;
}

describe("webapp proxy access control", () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.use(setupAuthMiddleware(KEY, WEBAPP_ON));
    app.use(createUiLoginRouter(KEY));
    // Stand-in for the catch-all: anything that passes the gate hits this.
    app.use((_req, res) => res.status(200).send("proxied"));
    ({ server, baseUrl } = await listen(app));
  });

  afterAll(async () => {
    await closeServer(server);
  });

  it("lets this machine browse the proxied app without a key", async () => {
    const res = await call(baseUrl, "/", {
      headers: { Host: "127.0.0.1" },
    });
    expect(res.status).toBe(200);
    expect(res.body).toBe("proxied");
  });

  it("blocks other devices without a session cookie", async () => {
    const port = new URL(baseUrl).port;
    const res = await call(baseUrl, "/", {
      headers: { Host: `192.168.1.50:${port}` },
    });
    expect(res.status).toBe(401);
  });

  it("redirects other-device HTML requests to the unlock page", async () => {
    const port = new URL(baseUrl).port;
    const res = await call(baseUrl, "/", {
      headers: { Host: `192.168.1.50:${port}`, Accept: "text/html" },
    });
    expect(res.status).toBe(302);
    expect(res.location).toContain("/ui-login?next=");
  });

  it("admits other devices with the UI session cookie", async () => {
    const port = new URL(baseUrl).port;
    const cookie = await unlockCookie(baseUrl, `192.168.1.50:${port}`);
    const res = await call(baseUrl, "/assets/x.js", {
      headers: {
        Host: `192.168.1.50:${port}`,
        Cookie: cookie,
      },
    });
    expect(res.status).toBe(200);
  });

  it("refuses a wrong session cookie", async () => {
    const port = new URL(baseUrl).port;
    const res = await call(baseUrl, "/", {
      headers: {
        Host: `192.168.1.50:${port}`,
        Cookie: `${UI_SESSION_COOKIE}=not-the-token`,
      },
    });
    expect(res.status).toBe(401);
  });

  it("blocks cross-site writes through the proxy (CSRF)", async () => {
    const res = await call(baseUrl, "/", {
      method: "POST",
      headers: {
        Host: "127.0.0.1",
        "Sec-Fetch-Site": "cross-site",
        "Content-Type": "text/plain",
      },
      body: "x",
    });
    expect(res.status).toBe(403);
  });
});
