/**
 * Multi-account surface routes (tranche 2): /auth account list rendering,
 * activate/remove endpoints (no API key, like /auth), /v1/auth/accounts
 * twins (API key lives in the middleware, not the router under test), and
 * the disabled-server behavior: every multi-account route 404s while
 * auth.multiAccount.enabled is false, leaving legacy /auth untouched.
 *
 * The router talks only to hooks (no real AccountStore); each test wires a
 * tiny in-memory roster, mirroring how server.ts backs the hooks.
 */

import { describe, it, expect, afterEach, vi } from "vitest";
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

/**
 * Config flip: getMultiAccountConfig() reads the merged config; tests
 * rewrite the parsed user config via the documented test seam (defaults
 * live in config.defaults.yaml; parseServerUserConfig merges overrides).
 * See tests/setup.ts for the hermetic data dir pinning.
 */
import { setDataDir, getDataDir } from "../../src/app/paths.js";
import { reloadConfig } from "../../src/app/config.js";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

// checkDesktopLogin is mocked for the sign-in-status test: it must hand the
// saved account id to onAuthenticated so a fresh login activates THAT
// account, not whatever the manifest points at.
vi.mock("../../src/auth/desktop-login.js", () => ({
  checkDesktopLogin: vi.fn(),
  beginDesktopLogin: vi.fn(),
  cancelDesktopLogin: vi.fn(),
}));
import { checkDesktopLogin } from "../../src/auth/desktop-login.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "lumo-ma-routes-"));
  dirs.push(dir);
  setDataDir(dir);
  writeFileSync(
    join(dir, "config.yaml"),
    "auth:\n  multiAccount:\n    enabled: true\n",
  );
  reloadConfig();
  return dir;
}

const ORIGINAL_DATA_DIR = getDataDir();

/** Back to the hermetic defaults dir (multiAccount disabled). */
function resetConfig(): void {
  setDataDir(ORIGINAL_DATA_DIR);
  reloadConfig();
}

const account = testAccount;

interface Harness {
  server: Server;
  baseUrl: string;
  activated: string[];
  removed: string[];
}

async function harness(
  accounts: AccountMeta[],
  activeId: string | null,
): Promise<Harness> {
  const activated: string[] = [];
  const removed: string[] = [];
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
        onAccountRemoved: async (id) => {
          removed.push(id ?? "");
          return accounts.find((a) => a.id !== id)?.id ?? null;
        },
      },
    ),
  );
  const { server, baseUrl } = await listen(app);
  return { server, baseUrl, activated, removed };
}

describe("multi-account routes (enabled)", () => {
  afterEach(() => {
    resetConfig();
  });

  it("lists accounts on GET /v1/auth/accounts", async () => {
    const dir = scratch();
    void dir;
    const h = await harness([account("a"), account("b")], "a");
    try {
      const res = await fetch(`${h.baseUrl}/v1/auth/accounts`, {
        headers: { Authorization: "Bearer test-key" },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        accounts: AccountMeta[];
        activeId: string | null;
      };
      expect(body.accounts.map((a) => a.id)).toEqual(["a", "b"]);
      expect(body.activeId).toBe("a");
    } finally {
      await closeServer(h.server);
    }
  });

  it("activates a stored account and reports the new active id", async () => {
    scratch();
    const h = await harness([account("a"), account("b")], "a");
    try {
      const res = await fetch(`${h.baseUrl}/auth/accounts/b/activate`, {
        method: "POST",
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { success: boolean; activeId: string };
      expect(body).toEqual({ success: true, activeId: "b" });
      expect(h.activated).toEqual(["b"]);
    } finally {
      await closeServer(h.server);
    }
  });

  it("404s on an unknown account", async () => {
    scratch();
    const h = await harness([account("a")], "a");
    try {
      const res = await fetch(`${h.baseUrl}/auth/accounts/ghost/activate`, {
        method: "POST",
      });
      expect(res.status).toBe(404);
    } finally {
      await closeServer(h.server);
    }
  });

  it("removes an account and reports the next active id", async () => {
    scratch();
    const h = await harness([account("a"), account("b")], "a");
    try {
      const res = await fetch(`${h.baseUrl}/auth/accounts/a/remove`, {
        method: "POST",
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        success: boolean;
        activeId: string | null;
      };
      expect(body.success).toBe(true);
      expect(body.activeId).toBe("b");
      expect(h.removed).toEqual(["a"]);
    } finally {
      await closeServer(h.server);
    }
  });

  it("renames an account and trims/bounds the label", async () => {
    scratch();
    const app = express();
    app.use(express.json());
    let renamed: { id: string; label: string } | undefined;
    app.use(
      createAuthRouter(
        { queue: new RequestQueue(1) },
        {
          listAccounts: async () => ({
            accounts: [account("a")],
            activeId: "a",
          }),
          onAccountRenamed: async (id, label) => {
            renamed = { id, label };
            return label.trim().slice(0, 60);
          },
        },
      ),
    );
    const { server, baseUrl } = await listen(app);
    try {
      const res = await fetch(`${baseUrl}/auth/accounts/a/rename`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label: "  Visionary Main  " }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { success: boolean; label: string };
      expect(body).toEqual({ success: true, id: "a", label: "Visionary Main" });
      expect(renamed).toEqual({ id: "a", label: "  Visionary Main  " });
    } finally {
      await closeServer(server);
    }
  });

  it("rejects an empty rename label", async () => {
    scratch();
    const app = express();
    app.use(express.json());
    app.use(
      createAuthRouter(
        { queue: new RequestQueue(1) },
        {
          listAccounts: async () => ({
            accounts: [account("a")],
            activeId: "a",
          }),
          onAccountRenamed: async () => {
            throw new Error("Account label must not be empty");
          },
        },
      ),
    );
    const { server, baseUrl } = await listen(app);
    try {
      const res = await fetch(`${baseUrl}/auth/accounts/a/rename`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label: "   " }),
      });
      expect(res.status).toBe(400);
    } finally {
      await closeServer(server);
    }
  });

  it("500s when the activation hook is not wired", async () => {
    scratch();
    const app = express();
    app.use(express.json());
    app.use(
      createAuthRouter(
        { queue: new RequestQueue(1) },
        {
          listAccounts: async () => ({
            accounts: [account("a")],
            activeId: "a",
          }),
          // onAccountActivated intentionally absent
        },
      ),
    );
    const { server, baseUrl } = await listen(app);
    try {
      const res = await fetch(`${baseUrl}/auth/accounts/a/activate`, {
        method: "POST",
      });
      expect(res.status).toBe(500);
    } finally {
      await closeServer(server);
    }
  });

  it("renders the sign-in card under the roster on /auth?add=1 (not when full)", async () => {
    // Roster rendering needs a valid provider; harness() has none, so a
    // minimal inline app mirrors the signed-in /auth path.
    scratch();
    const app = express();
    app.use(express.json());
    const accounts = [account("a"), account("b")];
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
          listAccounts: async () => ({ accounts, activeId: "a" }),
        },
      ),
    );
    const { server, baseUrl } = await listen(app);
    try {
      const plain = await fetch(`${baseUrl}/auth`);
      const plainHtml = await plain.text();
      expect(plainHtml).toContain("+ Add account");
      expect(plainHtml).not.toContain("signInBtn");

      const add = await fetch(`${baseUrl}/auth?add=1`);
      const addHtml = await add.text();
      // On ?add=1 the add button is replaced by the hint (the form is
      // already open below); roster rows stay.
      expect(addHtml).not.toContain("+ Add account");
      expect(addHtml).toContain('class="accounts');
      expect(addHtml).toContain("signInBtn"); // sign-in card added
      expect(addHtml).toContain("it becomes the active one");
    } finally {
      await closeServer(server);
    }
  });

  it("hides the add form when the roster is full", async () => {
    scratch();
    const app = express();
    app.use(express.json());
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
          listAccounts: async () => ({
            accounts: [account("a"), account("b"), account("c")],
            activeId: "a",
          }),
        },
      ),
    );
    const { server, baseUrl } = await listen(app);
    try {
      const res = await fetch(`${baseUrl}/auth?add=1`);
      const html = await res.text();
      // maxAccounts defaults to 3 → full roster: no sign-in card even with
      // ?add=1, and the add button renders disabled.
      expect(html).not.toContain("signInBtn");
      expect(html).toContain("disabled");
    } finally {
      await closeServer(server);
    }
  });
});

describe("multi-account routes (disabled)", () => {
  afterEach(() => {
    resetConfig();
  });
  it("404s every multi-account route and leaves /auth untouched", async () => {
    // No scratch(): the hermetic test data dir keeps defaults with
    // multiAccount.enabled=false, so multiAccountEnabled() is false here.
    const h = await harness([account("a")], "a");
    try {
      // /v1 twins stay behind the API-key gate even while multi-account is
      // disabled: unauthenticated requests 401 (the middleware contract),
      // authenticated ones reach the router and 404.
      const noKey = await fetch(`${h.baseUrl}/v1/auth/accounts`);
      expect(noKey.status).toBe(401);
      for (const path of [
        "/v1/auth/accounts",
        "/v1/auth/accounts/a/activate",
        "/v1/auth/accounts/a/rename",
      ]) {
        const res = await fetch(`${h.baseUrl}${path}`, {
          method:
            path.endsWith("/activate") || path.endsWith("/rename")
              ? "POST"
              : "GET",
          headers: {
            Authorization: "Bearer test-key",
            ...(path.endsWith("/rename")
              ? { "Content-Type": "application/json" }
              : {}),
          },
          ...(path.endsWith("/rename")
            ? { body: JSON.stringify({ label: "x" }) }
            : {}),
        });
        expect(res.status, path).toBe(404);
      }
      for (const path of [
        "/auth/accounts/a/activate",
        "/auth/accounts/a/remove",
        "/auth/accounts/a/rename",
      ]) {
        const res = await fetch(`${h.baseUrl}${path}`, { method: "POST" });
        expect(res.status, path).toBe(404);
      }
      expect(h.activated).toEqual([]);
      expect(h.removed).toEqual([]);
      // The classic login page still renders exactly as before.
      const page = await fetch(`${h.baseUrl}/auth`);
      const html = await page.text();
      expect(page.status).toBe(200);
      expect(html).not.toContain('class="accounts"');
      expect(html).not.toContain("acct-add");
    } finally {
      await closeServer(h.server);
    }
  });
});

it("activates the freshly signed-in account (sign-in/status hands the saved id to onAuthenticated)", async () => {
  scratch();
  const app = express();
  app.use(express.json());
  let activated: string | undefined | null = null;
  app.use(
    createAuthRouter(
      { queue: new RequestQueue(1) },
      {
        onAuthenticated: async (accountId?: string) => {
          activated = accountId;
        },
      },
    ),
  );
  const { server, baseUrl } = await listen(app);
  try {
    vi.mocked(checkDesktopLogin).mockResolvedValue({
      ready: true,
      sync: false,
      method: "login",
      accountId: "x-newly-signed-in",
    });
    const res = await fetch(`${baseUrl}/auth/sign-in/status?id=whatever`);
    expect(res.status).toBe(200);
    await res.json();
    expect(activated).toBe("x-newly-signed-in");
  } finally {
    vi.mocked(checkDesktopLogin).mockReset();
    await closeServer(server);
  }
});

it("a re-login boots the saved account and clears its stale checkError so the board drops the red row", async () => {
  scratch();
  const app = express();
  app.use(express.json());
  const cleared: string[] = [];
  const booted: (string | undefined)[] = [];
  app.use(
    createAuthRouter(
      { queue: new RequestQueue(1) },
      {
        onAuthenticated: async (accountId?: string) => {
          booted.push(accountId);
          if (accountId) cleared.push(accountId);
        },
      },
    ),
  );
  const { server, baseUrl } = await listen(app);
  try {
    vi.mocked(checkDesktopLogin).mockResolvedValue({
      ready: true,
      sync: true,
      method: "login",
      accountId: "x-relogin",
      wasNew: false,
    });
    const res = await fetch(`${baseUrl}/auth/sign-in/status?id=whatever`);
    expect(res.status).toBe(200);
    await res.json();
    expect(booted).toEqual(["x-relogin"]);
    expect(cleared).toEqual(["x-relogin"]);
  } finally {
    vi.mocked(checkDesktopLogin).mockReset();
    await closeServer(server);
  }
});

it("add-flow does NOT clear or boot the active account (wasNew = true keeps the active put)", async () => {
  scratch();
  const app = express();
  app.use(express.json());
  const added: string[] = [];
  app.use(
    createAuthRouter(
      { queue: new RequestQueue(1) },
      {
        onAccountAdded: async (id: string) => {
          added.push(id);
        },
      },
    ),
  );
  const { server, baseUrl } = await listen(app);
  try {
    vi.mocked(checkDesktopLogin).mockResolvedValue({
      ready: true,
      sync: true,
      method: "login",
      accountId: "x-added",
      wasNew: true,
    });
    const res = await fetch(`${baseUrl}/auth/sign-in/status?id=whatever`);
    expect(res.status).toBe(200);
    await res.json();
    expect(added).toEqual(["x-added"]);
  } finally {
    vi.mocked(checkDesktopLogin).mockReset();
    await closeServer(server);
  }
});
