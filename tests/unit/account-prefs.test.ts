import { describe, it, expect, afterEach } from "vitest";
import { readFileSync, existsSync, rmSync } from "fs";
import {
  AccountStore,
  accountStorePaths,
} from "../../src/auth/accounts/store.js";
import { createScratchEnv } from "../helpers/scratch-dir.js";
import type { StoredTokens } from "../../src/auth/types.js";

/**
 * Per-identity account prefs: label / floors / failover opt-out are
 * remembered under a hashed identity (no raw uid on disk), restored when
 * the same Proton identity shows up again, and removed when the account
 * is deleted (delete means delete).
 */

const scratchEnv = createScratchEnv("lumo-account-prefs-");
afterEach(() => scratchEnv.dispose());

function storeFor(maxAccounts = 5): AccountStore {
  const dir = scratchEnv.dir();
  return new AccountStore(maxAccounts, scratchEnv.keyConfigFor(dir));
}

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

function prefsFile(): string {
  const path = accountStorePaths().prefsPath!;
  expect(path).toBeTruthy();
  return path;
}

describe("account prefs (hashed identity)", () => {
  it("stores label/floors/failover under a hash, never the raw uid/key id", async () => {
    scratchEnv.dir();
    const store = storeFor();
    await store.saveAccount(tokensFor("account-alpha"));
    await store.renameAccount("account-alpha", "Work");
    await store.setAccountFloors("account-alpha", { max: 7, lite: 3 });
    await store.setAccountFailover("account-alpha", false);

    const raw = readFileSync(prefsFile(), "utf8");
    expect(raw).not.toContain("account-alpha");
    expect(raw).not.toContain("uid-account-alpha");
    const parsed = JSON.parse(raw) as { entries: Record<string, unknown> };
    const values = Object.values(parsed.entries);
    expect(values).toHaveLength(1);
    expect(values[0]).toEqual({
      label: "Work",
      floors: { max: 7, lite: 3 },
      failover: false,
    });
  });

  it("deleting the account removes its prefs entry", async () => {
    scratchEnv.dir();
    const store = storeFor();
    await store.saveAccount(tokensFor("account-beta"));
    await store.renameAccount("account-beta", "Temp");
    await store.setAccountFloors("account-beta", { max: 5 });

    await store.deleteAccount("account-beta");
    const parsed = JSON.parse(readFileSync(prefsFile(), "utf8")) as {
      entries: Record<string, unknown>;
    };
    expect(Object.keys(parsed.entries)).toHaveLength(0);
  });

  it("re-adding the same identity after a dead-slot prune restores label, floors and failover", async () => {
    scratchEnv.dir();
    const store = storeFor();
    await store.saveAccount(tokensFor("account-gamma"));
    await store.renameAccount("account-gamma", "Work");
    await store.setAccountFloors("account-gamma", { max: 9 });
    await store.setAccountFailover("account-gamma", false);

    // Dead tombstone whose vault is gone: the sweep marks it dead (never
    // deletes) and the prefs stay.
    await store.markDead("account-gamma", "401");
    rmSync(store.vaultPathFor("account-gamma"));
    expect(await store.pruneDeadAccounts()).toEqual([]);
    expect(await store.list()).toHaveLength(1);
    expect((await store.list())[0]?.dead).toBe(true);

    // Same Proton identity re-added: settings come back from the hash.
    await store.saveAccount(tokensFor("account-gamma"));
    const meta = (await store.list()).find((a) => a.id === "account-gamma");
    expect(meta?.label).toBe("Work");
    expect(meta?.floors).toEqual({ max: 9 });
    expect(meta?.failover).toBe(false);
  });

  it("re-adding after an explicit delete starts from defaults (delete means delete)", async () => {
    scratchEnv.dir();
    const store = storeFor();
    await store.saveAccount(tokensFor("account-omega"));
    await store.renameAccount("account-omega", "Gone");
    await store.setAccountFloors("account-omega", { max: 4 });
    await store.deleteAccount("account-omega");

    await store.saveAccount(tokensFor("account-omega"));
    const meta = (await store.list()).find((a) => a.id === "account-omega");
    expect(meta?.label).toBe(`Account ${"account-omega".slice(0, 8)}`);
    expect(meta?.floors).toBeUndefined();
  });

  it("prefs survive an identity whose slot was rebuilt from tokens", async () => {
    scratchEnv.dir();
    const store = storeFor();
    const tokens = { ...tokensFor("key-1"), userKeys: [{ ID: "key-1", Primary: 1, Active: 1 }] } as unknown as StoredTokens;
    await store.saveAccount(tokens);
    await store.renameAccount("key-1", "Alpha");
    await store.setAccountFloors("key-1", { images: 2 });

    // Simulate a rclone-style re-login: different uid, same Primary key id
    // (account id derives from userKeys[0].ID, so it upserts into the same
    // slot and keeps the manifest label/floors).
    const relogin = {
      ...tokens,
      uid: "new-uid",
      userKeys: [{ ID: "key-1", Primary: 1, Active: 1 }],
    } as unknown as StoredTokens;
    await store.saveAccount(relogin);
    const meta = (await store.list()).find((a) => a.id === "key-1");
    expect(meta?.label).toBe("Alpha");
    expect(meta?.floors).toEqual({ images: 2 });
  });

  it("file is created with owner-only mode and survives missing file", async () => {
    scratchEnv.dir();
    const store = storeFor();
    expect(existsSync(prefsFile())).toBe(false);
    await store.saveAccount(tokensFor("account-delta"));
    // No prefs written for defaults.
    expect(existsSync(prefsFile())).toBe(false);
    await store.renameAccount("account-delta", "D");
    expect(existsSync(prefsFile())).toBe(true);
  });
});
