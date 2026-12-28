import { describe, it, expect, afterEach } from "vitest";
import { join } from "path";
import { writeFileSync } from "fs";
import {
  AccountStore,
  resolveBootSession,
} from "../../src/auth/accounts/index.js";
import {
  readManifest,
  writeManifest,
  emptyManifest,
} from "../../src/auth/accounts/manifest.js";
import { createScratchEnv } from "../helpers/scratch-dir.js";
import type { StoredTokens } from "../../src/auth/types.js";

/**
 * Boot-session resolution: a dead refresh token on the chosen slot must
 * not strand the whole roster — that slot is tombstoned (keeping its
 * Relogin row) and the next alive account boots.
 */

const scratchEnv = createScratchEnv("lumo-boot-");
afterEach(() => scratchEnv.dispose());

function tokensFor(id: string): StoredTokens {
  return {
    method: "login",
    uid: `uid-${id}`,
    accessToken: `at-${id}`,
    refreshToken: `rt-${id}`,
    extractedAt: "2026-01-01T00:00:00.000Z",
    userKeys: [{ ID: id, PrivateKey: "", Primary: 1, Active: 1 }],
    masterKeys: [],
  } as unknown as StoredTokens;
}

function manifestPath(): string {
  return join(scratchEnv.last(), "sessions", "accounts.json");
}

async function seed(ids: string[], activeId: string): Promise<AccountStore> {
  const dir = scratchEnv.dir();
  const store = new AccountStore(10, scratchEnv.keyConfigFor(dir));
  for (const id of ids) {
    await store.saveAccount(tokensFor(id));
  }
  await store.activate(activeId);
  return store;
}

describe("resolveBootSession", () => {
  it("boots the requested slot when its refresh token works", async () => {
    const store = await seed(["a", "b"], "a");
    const session = await resolveBootSession(store, async () => "provider-b", {
      requestedId: "b",
    });
    expect(session?.accountId).toBe("b");
    expect(session?.provider).toBe("provider-b");
    expect(readManifest(manifestPath())?.activeId).toBe("b");
  });

  it("tombstones a slot whose refresh token is permanently rejected and boots the next alive one", async () => {
    const store = await seed(["a", "b"], "a");
    const dead: string[] = [];
    const session = await resolveBootSession(
      store,
      async (tokens) => {
        if (tokens.uid === "uid-a") {
          throw new Error("Token refresh failed: 422");
        }
        return "provider-b";
      },
      { onDead: (id) => void dead.push(id) },
    );

    expect(session?.accountId).toBe("b");
    expect(dead).toEqual(["a"]);
    // The dead account stays in the roster (board row with Relogin) and
    // is no longer the active home.
    const manifest = readManifest(manifestPath())!;
    expect(manifest.accounts.find((x) => x.id === "a")?.dead).toBe(true);
    expect(manifest.activeId).toBe("b");
  });

  it("returns null when every slot's refresh token is rejected", async () => {
    const store = await seed(["a", "b"], "a");
    const dead: string[] = [];
    const session = await resolveBootSession(
      store,
      async () => {
        throw new Error("Token refresh failed: 422");
      },
      { onDead: (id) => void dead.push(id) },
    );

    expect(session).toBeNull();
    expect(dead).toEqual(["a", "b"]);
    const manifest = readManifest(manifestPath())!;
    expect(manifest.accounts.every((x) => x.dead)).toBe(true);
  });

  it("rethrows a transient refresh failure instead of tombstoning the slot", async () => {
    const store = await seed(["a", "b"], "a");
    await expect(
      resolveBootSession(store, async () => {
        throw new Error("Token refresh failed: 503");
      }),
    ).rejects.toThrow(/503/);
    const manifest = readManifest(manifestPath())!;
    expect(manifest.accounts.find((x) => x.id === "a")?.dead).toBeUndefined();
  });

  it("skips a slot whose vault is unreadable and boots the next one", async () => {
    const store = await seed(["a", "b"], "a");
    writeFileSync(store.vaultPathFor("a"), Buffer.from("garbage"));
    const vaultErrors: string[] = [];
    const session = await resolveBootSession(store, async () => "provider", {
      onVaultError: (id) => void vaultErrors.push(id),
    });
    expect(session?.accountId).toBe("b");
    expect(vaultErrors).toEqual(["a"]);
  });

  it("returns null when the manifest has no readable slot at all", async () => {
    const dir = scratchEnv.dir();
    const store = new AccountStore(10, scratchEnv.keyConfigFor(dir));
    writeManifest(manifestPath(), emptyManifest());
    const session = await resolveBootSession(store, async () => "provider");
    expect(session).toBeNull();
  });
});
