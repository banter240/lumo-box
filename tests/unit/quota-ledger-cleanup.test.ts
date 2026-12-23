/**
 * Quota-ledger cleanup (regression tests).
 *
 * The quota ledger and the accounts manifest must never drift apart:
 * removing an account removes its ledger entry in the SAME step, and
 * entries that lost their manifest counterpart (orphans from older
 * versions or crashes) are swept. Phantom quota in orphan entries
 * pollutes failover walks, roster cards and statistics.
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { AccountStore } from "../../src/auth/accounts/store.js";
import { readManifest } from "../../src/auth/accounts/manifest.js";
import { QuotaTracker } from "../../src/auth/accounts/quota-tracker.js";
import { SINGLE_ACCOUNT_LEDGER_ID } from "../../src/auth/accounts/plans.js";
import { clearKeyCache } from "../../src/auth/vault/key-provider.js";
import { setDataDir } from "../../src/app/paths.js";
import type { StoredTokens } from "../../src/auth/types.js";

const dirs: string[] = [];

afterEach(() => {
  clearKeyCache();
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "lumo-ledger-"));
  dirs.push(dir);
  setDataDir(dir);
  return dir;
}

function keyConfigFor(dir: string) {
  const keyFile = join(dir, "vault-key");
  return {
    keychain: {
      service: "lumo-box-test-no-such-service",
      account: "vault-key",
    },
    keyFilePath: keyFile,
  };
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

function sessionsDir(): string {
  return join(dirs[dirs.length - 1], "sessions");
}

function manifestPath(): string {
  return join(sessionsDir(), "accounts.json");
}

function storeFor(): AccountStore {
  return new AccountStore(3, keyConfigFor(dirs[dirs.length - 1]));
}

function trackerFor(): QuotaTracker {
  return new QuotaTracker({
    manifestPath: manifestPath(),
    accountsDir: "",
    legacyVaultPath: "",
  });
}

describe("account removal cleans manifest AND ledger", () => {
  it("delete removes the manifest entry AND the ledger entry", async () => {
    scratch();
    const store = storeFor();
    const tracker = trackerFor();
    await store.saveAccount(tokensFor("acc1"));
    tracker.observe("acc1", { lite: 5, max: 5, images: 5 });

    expect(
      readManifest(store.manifestPath())!.accounts.some((a) => a.id === "acc1"),
    ).toBe(true);
    expect(tracker.snapshot("acc1").checkedAt).toBeGreaterThan(0);

    await store.deleteAccount("acc1");
    tracker.removeAccount("acc1");

    expect(
      readManifest(store.manifestPath())!.accounts.some((a) => a.id === "acc1"),
    ).toBe(false);
    // Never-heard-from state: checkedAt back to 0 means the entry is gone.
    expect(tracker.snapshot("acc1").checkedAt).toBe(0);
    expect(tracker.snapshot("acc1").buckets.lite.remaining).toBeNull();
  });

  it("removeAccount on an unknown/empty ledger is a silent no-op", () => {
    scratch();
    const tracker = trackerFor();
    expect(() => tracker.removeAccount("acc1")).not.toThrow();
    expect(() => tracker.removeAccount("")).not.toThrow();
  });
});

describe("orphan sweep", () => {
  it("orphan ledger keys are swept, legitimate keys survive", () => {
    scratch();
    const store = storeFor();
    const tracker = trackerFor();

    // Real roster: acc1 exists in the manifest.
    return store.saveAccount(tokensFor("acc1")).then(() => {
      // Seed the ledger: one legitimate entry + one orphan + the
      // reserved single-account pseudo-id.
      tracker.observe("acc1", { lite: 3 });
      tracker.observe("x-orphan", { max: 9 });
      tracker.observe(SINGLE_ACCOUNT_LEDGER_ID, { lite: 7 });

      const dropped = tracker.sweepOrphans(
        readManifest(store.manifestPath())!.accounts.map((a) => a.id),
      );

      expect(dropped).toEqual(["x-orphan"]);
      expect(tracker.snapshot("acc1").buckets.lite.remaining).toBe(3);
      expect(
        tracker.snapshot(SINGLE_ACCOUNT_LEDGER_ID).buckets.lite.remaining,
      ).toBe(7);
      expect(tracker.snapshot("x-orphan").checkedAt).toBe(0);
    });
  });

  it("sweeping twice is a no-op (idempotent)", () => {
    scratch();
    const tracker = trackerFor();
    tracker.observe("x-orphan", { lite: 1 });
    const first = tracker.sweepOrphans([]);
    const second = tracker.sweepOrphans([]);
    expect(first).toEqual(["x-orphan"]);
    expect(second).toEqual([]);
    expect(tracker.snapshot("x-orphan").checkedAt).toBe(0);
  });
});
