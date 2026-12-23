import { describe, it, expect, afterEach } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
} from "fs";
import { join } from "path";
import { tmpdir } from "os";
import {
  readManifest,
  writeManifest,
  emptyManifest,
} from "../../src/auth/accounts/manifest.js";
import {
  AccountStore,
  MaxAccountsError,
  accountIdFromTokens,
  chooseBootAccountId,
  sanitizeAccountId,
} from "../../src/auth/accounts/store.js";
import { writeVault, readVault } from "../../src/auth/vault/vault.js";
import { clearKeyCache } from "../../src/auth/vault/key-provider.js";
import { authConfig } from "../../src/app/config.js";
import { setDataDir } from "../../src/app/paths.js";
import type { StoredTokens } from "../../src/auth/types.js";

/**
 * Multi-account core (tranche 1): manifest atomicity, legacy migration,
 * upsert dedupe, maxAccounts refusal. Each test gets its own data dir so
 * accountStorePaths() (derived from authConfig.vault.path) is hermetic.
 */

const dirs: string[] = [];

// Hermetic: the store derives its vault key from the global config when
// none is injected — on a keychain-less CI runner that path tries to
// create /run/secrets and dies. Every store here gets the scratch key.
function storeFor(maxAccounts: number): AccountStore {
  return new AccountStore(maxAccounts, keyConfigFor(dirs[dirs.length - 1]));
}

afterEach(() => {
  clearKeyCache();
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "lumo-accounts-"));
  dirs.push(dir);
  setDataDir(dir);
  return dir;
}

function keyConfigFor(dir: string) {
  const keyFile = join(dir, "vault-key");
  writeFileSync(keyFile, Buffer.alloc(32, 1), { mode: 0o600 });
  return {
    keychain: {
      service: "lumo-box-test-no-such-service",
      account: "vault-key",
    },
    keyFilePath: keyFile,
  };
}

function tokensFor(
  id: string,
  extractedAt = "2026-01-01T00:00:00.000Z",
): StoredTokens {
  return {
    method: "login",
    uid: `uid-${id}`,
    accessToken: `at-${id}`,
    refreshToken: `rt-${id}`,
    extractedAt,
    userKeys: [{ ID: id, PrivateKey: "", Primary: 1, Active: 1 }],
    masterKeys: [],
  } as unknown as StoredTokens;
}

function sessionsDir(): string {
  return join(dirs[dirs.length - 1], "sessions");
}

function legacyVaultPath(): string {
  // mirrors resolveDataPath(authConfig.vault.path)
  const rel = authConfig.vault.path;
  return join(dirs[dirs.length - 1], rel);
}

function manifestPath(): string {
  return join(sessionsDir(), "accounts.json");
}

async function seedLegacyVault(dir: string, tokens: StoredTokens) {
  const path = legacyVaultPath();
  mkdirSync(sessionsDir(), { recursive: true });
  await writeVault(path, tokens, keyConfigFor(dir));
  return path;
}

describe("manifest", () => {
  it("write is atomic: no .tmp leftover, content parses back", () => {
    const dir = scratch();
    const path = join(dir, "accounts.json");
    const manifest = { ...emptyManifest(), activeId: "abc" };
    writeManifest(path, manifest);
    expect(existsSync(`${path}.tmp`)).toBe(false);
    expect(readManifest(path)).toEqual(manifest);
  });

  it("readManifest returns null for a missing file", () => {
    const dir = scratch();
    expect(readManifest(join(dir, "accounts.json"))).toBeNull();
  });

  it("rejects unknown manifest versions loudly", () => {
    const dir = scratch();
    const path = join(dir, "accounts.json");
    writeFileSync(
      path,
      JSON.stringify({ version: 99, activeId: null, accounts: [] }),
    );
    expect(() => readManifest(path)).toThrow(/version/);
  });
});

describe("accountIdFromTokens", () => {
  it("prefers userKeys[0].ID and falls back to uid", () => {
    expect(accountIdFromTokens(tokensFor("keyid"))).toBe("keyid");
    expect(
      accountIdFromTokens({ ...tokensFor("x"), userKeys: undefined }),
    ).toBe("uid-x");
  });

  it("sanitizes unexpected characters into a filesystem-safe name", () => {
    const nasty = "../../etc/passwd";
    const sanitized = sanitizeAccountId(nasty);
    expect(sanitizeAccountId(nasty)).toBe(sanitized); // deterministic
    expect(/^[A-Za-z0-9_-]+$/.test(sanitized)).toBe(true);
    expect(
      accountIdFromTokens({
        ...tokensFor("u"),
        uid: nasty,
        userKeys: undefined,
      }),
    ).toBe(sanitized);
  });
});

describe("AccountStore.saveAccount", () => {
  it("upserts by id: same account updates, never duplicates", async () => {
    const dir = scratch();
    const store = storeFor(3);
    const first = await store.saveAccount(
      tokensFor("acc1", "2026-01-01T00:00:00.000Z"),
    );
    expect(first.isNew).toBe(true);
    const second = await store.saveAccount(
      tokensFor("acc1", "2026-02-02T00:00:00.000Z"),
    );
    expect(second.isNew).toBe(false);

    const manifest = readManifest(manifestPath());
    expect(manifest?.accounts.map((a) => a.id)).toEqual(["acc1"]);
    expect(manifest?.accounts[0].lastRefreshAt).toBe(
      "2026-02-02T00:00:00.000Z",
    );

    const tokens = await readVault(
      store.vaultPathFor("acc1"),
      keyConfigFor(dir),
    );
    expect(tokens.extractedAt).toBe("2026-02-02T00:00:00.000Z");
  });

  it("refuses a NEW account when maxAccounts is reached (existing ones still rotate)", async () => {
    scratch();
    const store = storeFor(2);
    await store.saveAccount(tokensFor("a"));
    await store.saveAccount(tokensFor("b"));

    await expect(store.saveAccount(tokensFor("c"))).rejects.toBeInstanceOf(
      MaxAccountsError,
    );
    // an existing account is an upsert, not an addition — must still work
    await expect(
      store.saveAccount(tokensFor("a", "2026-03-03T00:00:00.000Z")),
    ).resolves.toMatchObject({ isNew: false });
    expect(readManifest(manifestPath())?.accounts).toHaveLength(2);
  });

  it("maxAccounts 0 = unlimited", async () => {
    scratch();
    const store = storeFor(0);
    for (const id of ["a", "b", "c", "d", "e"]) {
      await store.saveAccount(tokensFor(id));
    }
    expect(readManifest(manifestPath())?.accounts).toHaveLength(5);
  });

  it('falls back to label "Account <short id>"', async () => {
    scratch();
    const store = storeFor(3);
    await store.saveAccount(tokensFor("abcdefgh1234"));
    expect(readManifest(manifestPath())?.accounts[0].label).toBe(
      "Account abcdefgh",
    );
  });

  it("activates and reports the active vault path", async () => {
    scratch();
    const store = storeFor(3);
    await store.saveAccount(tokensFor("a"));
    await store.saveAccount(tokensFor("b"));
    await store.activate("b");
    expect(await store.getActiveAccountId()).toBe("b");
    expect(await store.activeVaultPath()).toBe(store.vaultPathFor("b"));
  });

  it("deleting the active account promotes the first remaining", async () => {
    scratch();
    const store = storeFor(3);
    await store.saveAccount(tokensFor("a"));
    await store.saveAccount(tokensFor("b"));
    await store.activate("a");
    await store.deleteAccount("a");
    const manifest = readManifest(manifestPath());
    expect(manifest?.accounts.map((x) => x.id)).toEqual(["b"]);
    expect(manifest?.activeId).toBe("b");
    expect(existsSync(store.vaultPathFor("a"))).toBe(false);
  });

  it("serialize writes: interleaved upserts never duplicate", async () => {
    scratch();
    const store = storeFor(10);
    await Promise.all([
      store.saveAccount(tokensFor("same")),
      store.saveAccount(tokensFor("same")),
      store.saveAccount(tokensFor("same")),
    ]);
    expect(readManifest(manifestPath())?.accounts).toHaveLength(1);
  });

  it("pruneDeadAccounts marks entries whose vault slot is gone as dead and promotes a healthy active", async () => {
    scratch();
    const store = storeFor(10);
    await store.saveAccount(tokensFor("a"));
    await store.saveAccount(tokensFor("b"));
    await store.activate("a");
    await rmSync(store.vaultPathFor("a"));

    const marked = await store.pruneDeadAccounts();

    expect(marked).toEqual(["a"]);
    const manifest = readManifest(manifestPath());
    // The tombstone stays in the roster (board shows Relogin) but is out
    // of the alive view and no longer the active home.
    expect(manifest?.accounts.map((x) => x.id)).toEqual(["a", "b"]);
    expect(manifest?.accounts.find((x) => x.id === "a")?.dead).toBe(true);
    expect(manifest?.activeId).toBe("b");
    expect((await store.listAlive()).map((x) => x.id)).toEqual(["b"]);
  });

  it("pruneDeadAccounts clears serving pointers aimed at a dead slot", async () => {
    scratch();
    const store = storeFor(10);
    await store.saveAccount(tokensFor("a"));
    await store.saveAccount(tokensFor("b"));
    await store.activateServing("lite", "a");
    await rmSync(store.vaultPathFor("a"));

    await store.pruneDeadAccounts();

    const manifest = readManifest(manifestPath());
    expect(manifest?.accounts.map((x) => x.id)).toEqual(["a", "b"]);
    expect(manifest?.serving?.lite ?? null).not.toBe("a");
  });

  it("pruneDeadAccounts is a no-op when every slot is intact", async () => {
    scratch();
    const store = storeFor(10);
    await store.saveAccount(tokensFor("a"));
    expect(await store.pruneDeadAccounts()).toEqual([]);
    expect(await store.list()).toHaveLength(1);
  });
});

describe("chooseBootAccountId", () => {
  const all = (...ids: string[]) => ids.map((id) => ({ id }));

  it("keeps the requested id when its vault is readable", () => {
    expect(chooseBootAccountId(all("a", "b"), "a", (id) => id === "b", "b")).toBe("b");
  });

  it("falls back to the active id when the requested vault is gone", () => {
    expect(chooseBootAccountId(all("a", "b"), "b", (id) => id === "b", "a")).toBe("b");
  });

  it("falls back to the first readable slot when activeId's vault is gone", () => {
    // activeId=a whose vault.enc was deleted by invalidateSession, manifest
    // still lists a, b, c with healthy slots.
    expect(
      chooseBootAccountId(all("c", "a", "b"), "a", (id) => id !== "a"),
    ).toBe("c");
  });

  it("returns null when no account has a readable vault", () => {
    expect(chooseBootAccountId(all("a", "b"), "a", () => false)).toBeNull();
  });
});

describe("legacy vault migration", () => {
  it("moves the legacy vault into the account slot and writes the manifest last", async () => {
    const dir = scratch();
    const legacy = await seedLegacyVault(dir, tokensFor("legacy-id"));
    const before = readFileSync(legacy);

    const store = storeFor(3);
    const list = await store.list();

    // file moved, not copied; manifest written; active = derived id
    expect(existsSync(legacy)).toBe(false);
    expect(list.map((a) => a.id)).toEqual(["legacy-id"]);
    const manifest = readManifest(manifestPath());
    expect(manifest?.activeId).toBe("legacy-id");
    const slot = store.vaultPathFor("legacy-id");
    expect(existsSync(slot)).toBe(true);
    expect(readFileSync(slot).equals(before)).toBe(true);

    // same vault key decrypts the migrated slot
    const tokens = await readVault(slot, keyConfigFor(dir));
    expect(tokens.uid).toBe("uid-legacy-id");
  });

  it("is idempotent and crash-safe (slot exists, manifest missing)", async () => {
    const dir = scratch();
    await seedLegacyVault(dir, tokensFor("legacy-id"));
    const store = storeFor(3);

    // simulate a crash after the move but before the manifest write
    await store.saveAccount(tokensFor("legacy-id")); // moves + manifests
    rmSync(manifestPath());
    const before = readFileSync(store.vaultPathFor("legacy-id"));

    const store2 = storeFor(3);
    await store2.list(); // triggers migration again

    const manifest = readManifest(manifestPath());
    expect(manifest?.accounts).toHaveLength(1);
    expect(readFileSync(store2.vaultPathFor("legacy-id")).equals(before)).toBe(
      true,
    );
    expect(existsSync(legacyVaultPath())).toBe(false);
  });

  it("does not touch anything when no legacy vault exists", async () => {
    scratch();
    const store = storeFor(3);
    const list = await store.list();
    expect(list).toEqual([]);
    expect(existsSync(manifestPath())).toBe(false);
    expect(existsSync(legacyVaultPath())).toBe(false);
  });
});

it("renames an account: label only, trim/bound, ids and slots unchanged", async () => {
  scratch();
  const store = storeFor(3);
  await store.saveAccount(tokensFor("a"));
  const label = await store.renameAccount("a", "  Visionary Main  ");
  expect(label).toBe("Visionary Main");
  const manifest = readManifest(manifestPath());
  expect(manifest?.accounts[0].label).toBe("Visionary Main");
  expect(manifest?.accounts[0].id).toBe("a");
  expect(await store.getActiveAccountId()).toBe("a");
  expect(existsSync(store.vaultPathFor("a"))).toBe(true);
});

it("rename bounds the label at 60 chars", async () => {
  scratch();
  const store = storeFor(3);
  await store.saveAccount(tokensFor("a"));
  const long = "x".repeat(80);
  const label = await store.renameAccount("a", long);
  expect(label).toHaveLength(60);
});

it("rename rejects unknown accounts and empty labels", async () => {
  scratch();
  const store = storeFor(3);
  await store.saveAccount(tokensFor("a"));
  await expect(store.renameAccount("ghost", "x")).rejects.toThrow(
    /Unknown account/,
  );
  await expect(store.renameAccount("a", "   ")).rejects.toThrow(
    /must not be empty/,
  );
});

describe("reorderAccount", () => {
  it("moves an account up and down within bounds", async () => {
    const dir = scratch();
    const store = storeFor(3);
    await store.saveAccount(tokensFor("acc1"));
    await store.saveAccount(tokensFor("acc2"));
    await store.saveAccount(tokensFor("acc3"));
    // Sanity: default labels derive from the id prefix.
    const labels = () => store.list().then((l) => l.map((a) => a.id));
    expect(await labels()).toEqual(["acc1", "acc2", "acc3"]);

    await store.reorderAccount("acc3", -1);
    expect(await labels()).toEqual(["acc1", "acc3", "acc2"]);
    await store.reorderAccount("acc3", 1);
    expect(await labels()).toEqual(["acc1", "acc2", "acc3"]);
  });

  it("clamps at the edges (no-op, no throw)", async () => {
    scratch();
    const store = storeFor(3);
    await store.saveAccount(tokensFor("acc1"));
    await store.saveAccount(tokensFor("acc2"));
    await store.reorderAccount("acc1", -1);
    expect(await store.list().then((l) => l.map((a) => a.id))).toEqual([
      "acc1",
      "acc2",
    ]);
    await store.reorderAccount("acc2", 1);
    expect(await store.list().then((l) => l.map((a) => a.id))).toEqual([
      "acc1",
      "acc2",
    ]);
  });

  it("ignores unknown ids", async () => {
    scratch();
    const store = storeFor(3);
    await store.saveAccount(tokensFor("acc1"));
    await expect(store.reorderAccount("nope", -1)).resolves.toBeUndefined();
    expect(await store.list().then((l) => l.map((a) => a.id))).toEqual([
      "acc1",
    ]);
  });
});
