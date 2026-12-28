/**
 * Login page: GET /auth and POST /auth/login validation.
 * Does not call Proton.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import type { Server } from "http";
import { createAuthRouter } from "../../src/api/routes/auth.js";
import { SESSION_EXPIRED_NOTICE } from "../../src/auth/token-refresh.js";
import type { AccountMeta } from "../../src/auth/accounts/index.js";
import { RequestQueue } from "../../src/api/queue.js";
import {
  setupAuthMiddleware,
  setupReadyMiddleware,
} from "../../src/api/middleware.js";
import { listen, closeServer } from "../helpers/listen.js";

describe("auth page", () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use(setupAuthMiddleware("test-key"));
    app.use(setupReadyMiddleware(() => false));
    app.use(createAuthRouter({ queue: new RequestQueue(1) }));
    app.post("/v1/chat/completions", (_req, res) => res.json({ ok: true }));
    ({ server, baseUrl } = await listen(app));
  });

  afterAll(() => closeServer(server));

  it("serves the login page without an API key", async () => {
    const res = await fetch(`${baseUrl}/auth`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/html/);
    const html = await res.text();
    expect(html).toContain('id="signInBtn"');
    expect(html).toContain("/auth/sign-in/start");
    expect(html).toContain("box-nav");
    expect(html).toContain("themeToggle");
    expect(html).toContain("box-nav-host");
    expect(html).toContain("updateChip");
    expect(html).toContain("/v1/update?refresh=1");
    expect(html).toContain("github.com/banter240/lumo-box");
  });

  it("shows a re-login notice instead of the signed-in card when the session expired", async () => {
    const expired = express();
    expired.use(express.json());
    expired.use(
      createAuthRouter(
        { queue: new RequestQueue(1) },
        {
          getSessionNotice: () => SESSION_EXPIRED_NOTICE,
        },
      ),
    );
    const { server, baseUrl } = await listen(expired);
    try {
      const res = await fetch(`${baseUrl}/auth`);
      const html = await res.text();
      expect(html).toContain(SESSION_EXPIRED_NOTICE);
      expect(html).toContain("Log in again to restore Lumo");
      expect(html).not.toContain('class="signed-kicker"');
      expect(html).not.toContain("Lumo API Ready");
      expect(html).not.toContain("Signed in via");
    } finally {
      await closeServer(server);
    }
  });

  it("accepts logout without an API key", async () => {
    const res = await fetch(`${baseUrl}/auth/logout`, { method: "POST" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
  });

  it("has no Log out button on the signed-in page and still signs out if Proton revoke throws", async () => {
    const app = express();
    app.use(express.json());
    app.use(
      createAuthRouter({
        queue: new RequestQueue(1),
        authManager: {
          logout: async () => {
            throw new Error("Proton revoke failed");
          },
          getProvider: () => ({
            isValid: () => true,
            supportsFullApi: () => false,
            method: "login",
          }),
        } as never,
      }),
    );
    const { server, baseUrl } = await listen(app);
    try {
      const page = await fetch(`${baseUrl}/auth`);
      const html = await page.text();
      expect(html).not.toContain('id="logout"');
      expect(html).not.toContain("fetch('/auth/logout'");
      const res = await fetch(`${baseUrl}/auth/logout`, { method: "POST" });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ success: true });
    } finally {
      await closeServer(server);
    }
  });

  it("returns 503 on chat endpoints until logged in", async () => {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-key",
      },
      body: JSON.stringify({ messages: [] }),
    });
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error.type).toBe("auth_required");
  });

  it("renders the account list on the signed-in page when the roster hook provides accounts", async () => {
    // multiAccount off in this suite → solo layout.
    const app = express();
    app.use(express.json());
    const accounts: AccountMeta[] = [
      {
        id: "a1b2c3d4",
        label: "Account a1b2c3d4",
        userId: "a1b2c3d4",
        method: "login",
        createdAt: new Date().toISOString(),
        lastRefreshAt: new Date().toISOString(),
      },
    ];
    app.use(
      createAuthRouter(
        {
          queue: new RequestQueue(1),
          authManager: {
            logout: async () => {},
            getProvider: () => ({
              isValid: () => true,
              supportsFullApi: () => false,
              method: "login",
            }),
          } as never,
        },
        {
          listAccounts: async () => ({ accounts, activeId: "a1b2c3d4" }),
        },
      ),
    );
    const { server, baseUrl } = await listen(app);
    try {
      const page = await fetch(`${baseUrl}/auth`);
      const html = await page.text();
      // Solo renders the same board as multi-account, holding one account.
      expect(html).toContain('class="accounts ab-root"');
      expect(html).not.toContain("addAccountBtn");
      expect(html).not.toContain("+ Add account");
      expect(html).not.toContain(">Use</button>");
      expect(html).not.toContain('id="logout"');
      expect(html).toContain('data-act="rename"');
      expect(html).toContain("ab-rank");
      expect(html).toContain('<span class="acct-count">1 / 1</span>');
      expect(html).toContain("ab-detail");
      expect(html).toContain("data-burn-for");
      expect(html).not.toContain("ab-burn-row");
    } finally {
      await closeServer(server);
    }
  });
});
