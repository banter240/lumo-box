/**
 * auth.multiAccount.routing "bucket" depends on
 * auth.multiAccount.enabled — the config refuses to load otherwise.
 * The /auth serve action (bucket routing only).
 */

import { describe, it, expect, afterEach } from "vitest";
import express from "express";
import type { Server } from "http";
import { createAuthRouter } from "../../src/api/routes/auth.js";
import { RequestQueue } from "../../src/api/queue.js";
import {
  setupAuthMiddleware,
  setupReadyMiddleware,
} from "../../src/api/middleware.js";
import { listen, closeServer } from "../helpers/listen.js";
import type { AccountMeta } from "../../src/auth/accounts/index.js";
import { testAccount } from "../helpers/account-meta.js";
import { setDataDir, getDataDir } from "../../src/app/paths.js";
import { reloadConfig, parseServerUserConfig } from "../../src/app/config.js";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function scratch(extraYaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "lumo-routing-dep-"));
  dirs.push(dir);
  setDataDir(dir);
  writeFileSync(join(dir, "config.yaml"), extraYaml);
  reloadConfig();
  return dir;
}

const ORIGINAL_DATA_DIR = getDataDir();
function resetConfig(): void {
  setDataDir(ORIGINAL_DATA_DIR);
  reloadConfig();
}

describe("multiAccount routing dependency (config validation)", () => {
  afterEach(resetConfig);

  it("accepts routing bucket without enabled (stale value is inert in single mode)", () => {
    expect(() =>
      parseServerUserConfig({
        auth: { multiAccount: { routing: "bucket" } },
      }),
    ).not.toThrow();
  });

  it("accepts routing bucket with enabled", () => {
    expect(() =>
      parseServerUserConfig({
        auth: { multiAccount: { enabled: true, routing: "bucket" } },
      }),
    ).not.toThrow();
  });

  it("accepts routing account without enabled (the default spelling)", () => {
    expect(() =>
      parseServerUserConfig({
        auth: { multiAccount: { routing: "account" } },
      }),
    ).not.toThrow();
  });
});

// Serve action

const account = testAccount;

interface ServeHarness {
  server: Server;
  baseUrl: string;
  served: { id: string; buckets: ("max" | "lite")[] }[];
  activated: string[];
}

async function serveHarness(
  accounts: AccountMeta[],
  activeId: string | null,
): Promise<ServeHarness> {
  const served: { id: string; buckets: ("max" | "lite")[] }[] = [];
  const activated: string[] = [];
  const app = express();
  app.use(express.json());
  app.use(setupAuthMiddleware("test-key"));
  app.use(setupReadyMiddleware(() => true));
  app.use(
    createAuthRouter(
      { queue: new RequestQueue(1) },
      {
        listAccounts: async () => ({ accounts, activeId }),
        onAccountActivated: async (id) => {
          activated.push(id);
        },
        serveAccount: async (id, buckets) => {
          served.push({ id, buckets });
        },
      },
    ),
  );
  const { server, baseUrl } = await listen(app);
  return { server, baseUrl, served, activated };
}

describe("serve action (registerAccountAction)", () => {
  afterEach(resetConfig);

  it("moves pointers under bucket routing: buckets validated, no activate", async () => {
    scratch("auth:\n  multiAccount:\n    enabled: true\n    routing: bucket\n");
    const h = await serveHarness([account("a"), account("b")], "a");
    try {
      const res = await fetch(`${h.baseUrl}/auth/accounts/b/serve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ buckets: ["max", "lite"] }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        success: boolean;
        buckets: string[];
      };
      expect(body).toEqual({
        success: true,
        id: "b",
        buckets: ["max", "lite"],
      });
      expect(h.served).toEqual([{ id: "b", buckets: ["max", "lite"] }]);
      // Pointer semantics: NEVER the whole-account activate path.
      expect(h.activated).toEqual([]);
    } finally {
      await closeServer(h.server);
    }
  });

  it("rejects unknown bucket names and empty sets", async () => {
    scratch("auth:\n  multiAccount:\n    enabled: true\n    routing: bucket\n");
    const h = await serveHarness([account("a"), account("b")], "a");
    try {
      // ["max","nope"] filters to ["max"] — valid SUBSET semantics; only
      // wholly-invalid payloads 400. (Mixed sets serve the valid part.)
      for (const buckets of [[], ["images"], ["nope"]]) {
        const res = await fetch(`${h.baseUrl}/auth/accounts/b/serve`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ buckets }),
        });
        expect(res.status, JSON.stringify(buckets)).toBe(400);
      }
      expect(h.served).toEqual([]);
    } finally {
      await closeServer(h.server);
    }
  });

  it("refuses serve under account routing with a clear 400 (no silent pointer move)", async () => {
    // enabled, routing stays "account" (the default)
    scratch("auth:\n  multiAccount:\n    enabled: true\n");
    const h = await serveHarness([account("a"), account("b")], "a");
    try {
      const res = await fetch(`${h.baseUrl}/auth/accounts/b/serve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ buckets: ["max"] }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toMatch(/serve requires bucket routing/);
      expect(h.served).toEqual([]);
      expect(h.activated).toEqual([]);
    } finally {
      await closeServer(h.server);
    }
  });

  it("refuses serve when multi-account is disabled (404 via the shared gate)", async () => {
    // No scratch(): hermetic defaults keep multiAccount disabled → the
    // gatedOnMultiAccount wrapper 404s every roster route.
    const h = await serveHarness([account("a"), account("b")], "a");
    try {
      const res = await fetch(`${h.baseUrl}/auth/accounts/b/serve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ buckets: ["max"] }),
      });
      expect(res.status).toBe(404);
    } finally {
      await closeServer(h.server);
    }
  });

  it("activate still works under account routing (existing behavior untouched)", async () => {
    scratch("auth:\n  multiAccount:\n    enabled: true\n");
    const h = await serveHarness([account("a"), account("b")], "a");
    try {
      const res = await fetch(`${h.baseUrl}/auth/accounts/b/activate`, {
        method: "POST",
      });
      expect(res.status).toBe(200);
      expect(h.activated).toEqual(["b"]);
    } finally {
      await closeServer(h.server);
    }
  });
});
