import { describe, it, expect, afterEach } from "vitest";
import * as openpgp from "openpgp";
import {
  identityOf,
  isImportablePrivateKey,
  sanitizeUserKeys,
} from "../../src/auth/user-key-health.js";
import { AccountStore } from "../../src/auth/accounts/store.js";
import { readVault } from "../../src/auth/vault/vault.js";
import { createScratchEnv } from "../helpers/scratch-dir.js";
import type { StoredTokens } from "../../src/auth/types.js";

const scratchEnv = createScratchEnv("lumo-user-key-health-");
afterEach(() => scratchEnv.dispose());

async function keyPair(): Promise<{ privateKey: string; publicKey: string }> {
  return openpgp.generateKey({
    type: "ecc",
    curve: "curve25519Legacy",
    userIDs: [{ name: "Test", email: "test@example.org" }],
    passphrase: "pw",
    format: "armored",
  });
}

/** A Proton-style key block whose packets are public only — the shape
 * openpgp rejects with "No secret key packet found". */
function publicOnlyAsPrivate(publicKey: string): string {
  return publicKey.replace("PGP PUBLIC KEY BLOCK", "PGP PRIVATE KEY BLOCK");
}

function tokens(over: Partial<StoredTokens> = {}): StoredTokens {
  return {
    method: "login",
    uid: "uid-1",
    accessToken: "at",
    extractedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  } as StoredTokens;
}

describe("isImportablePrivateKey", () => {
  it("accepts a real private key and rejects a public-only block", async () => {
    const { privateKey, publicKey } = await keyPair();
    expect(await isImportablePrivateKey(privateKey)).toBe(true);
    expect(await isImportablePrivateKey(publicOnlyAsPrivate(publicKey))).toBe(
      false,
    );
    expect(await isImportablePrivateKey("")).toBe(false);
  });
});

describe("sanitizeUserKeys", () => {
  it("pins identity from the primary key id and keeps it when that key is dropped", async () => {
    const { privateKey: goodKey, publicKey } = await keyPair();
    const t = tokens({
      userKeys: [
        {
          ID: "broken-primary",
          PrivateKey: publicOnlyAsPrivate(publicKey),
          Primary: 1,
          Active: 1,
        },
        { ID: "good-secondary", PrivateKey: goodKey, Primary: 0, Active: 1 },
      ],
    });

    const result = await sanitizeUserKeys(t);

    expect(result.dropped).toEqual(["broken-primary"]);
    expect(t.identityId).toBe("broken-primary");
    expect(t.userKeys?.map((k) => k.ID)).toEqual(["good-secondary"]);
    expect(identityOf(t)).toBe("broken-primary");
  });

  it("keeps the key list and pins identity when nothing is broken", async () => {
    const { privateKey } = await keyPair();
    const t = tokens({
      userKeys: [{ ID: "k1", PrivateKey: privateKey, Primary: 1, Active: 1 }],
    });

    const result = await sanitizeUserKeys(t);

    expect(result.dropped).toEqual([]);
    expect(t.userKeys).toHaveLength(1);
    expect(t.identityId).toBe("k1");
  });

  it("drops every unusable key without inventing an identity", async () => {
    const { publicKey } = await keyPair();
    const t = tokens({
      uid: "uid-only",
      userKeys: [
        {
          ID: "broken",
          PrivateKey: publicOnlyAsPrivate(publicKey),
          Primary: 1,
          Active: 1,
        },
      ],
    });

    const result = await sanitizeUserKeys(t);

    expect(result.dropped).toEqual(["broken"]);
    expect(t.userKeys).toEqual([]);
    expect(t.identityId).toBe("broken");
  });

  it("leaves empty PrivateKey untouched (unknown, not known-bad)", async () => {
    const t = tokens({
      userKeys: [{ ID: "k1", PrivateKey: "", Primary: 1, Active: 1 }],
    });

    const result = await sanitizeUserKeys(t);

    expect(result.dropped).toEqual([]);
    expect(t.userKeys).toHaveLength(1);
  });
});

describe("identityOf", () => {
  it("prefers the pinned identity over the current key list", () => {
    expect(
      identityOf({
        identityId: "pinned",
        userKeys: [{ ID: "other", PrivateKey: "", Primary: 1, Active: 1 }],
      }),
    ).toBe("pinned");
  });

  it("falls back to the primary key id for legacy vaults", () => {
    expect(
      identityOf({
        userKeys: [{ ID: "primary", PrivateKey: "", Primary: 1, Active: 1 }],
      }),
    ).toBe("primary");
  });

  it("returns undefined without identity or keys", () => {
    expect(identityOf({})).toBeUndefined();
  });
});

describe("AccountStore.saveAccount with an unusable primary key", () => {
  it("drops the broken key but keeps the account slot and identity stable", async () => {
    const dir = scratchEnv.dir();
    const keyConfig = scratchEnv.keyConfigFor(dir);
    const store = new AccountStore(5, keyConfig);
    const { privateKey: goodKey, publicKey } = await keyPair();

    const saved = await store.saveAccount(
      tokens({
        userKeys: [
          {
            ID: "broken-primary",
            PrivateKey: publicOnlyAsPrivate(publicKey),
            Primary: 1,
            Active: 1,
          },
          { ID: "good-secondary", PrivateKey: goodKey, Primary: 0, Active: 1 },
        ],
      }),
    );

    expect(saved.id).toBe("broken-primary");
    const stored = await readVault(store.vaultPathFor(saved.id), keyConfig);
    expect(stored.identityId).toBe("broken-primary");
    expect(stored.userKeys?.map((k) => k.ID)).toEqual(["good-secondary"]);
  });
});
