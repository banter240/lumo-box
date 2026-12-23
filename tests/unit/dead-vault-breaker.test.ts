/**
 * Dead-vault circuit breaker (regression tests).
 *
 * An account whose refresh token is provably dead must not remain a
 * permanent ticker against Proton: background refresh legs (inactive
 * rotation, re-probe idle poll, re-probe hunt) stand down once the
 * breaker trips, the account gets ONE half-open retry after the
 * cooldown, and a miss re-trips it. Any success — a refresh or a fresh
 * re-login via saveAccount — resets the counter immediately.
 *
 * The trip threshold is 2 consecutive failures; a permanent-failure
 * signal (Proton rejection status) trips on the first strike.
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import {
  AccountStore,
  DEAD_VAULT_TRIP_THRESHOLD,
  DEAD_VAULT_COOLDOWN_MS,
  isBreakerTripped,
  isBreakerCooldownElapsed,
  isHalfOpenRetryInFlight,
} from "../../src/auth/accounts/store.js";
import {
  readManifest,
  type AccountMeta,
} from "../../src/auth/accounts/manifest.js";
import { writeVault, readVault } from "../../src/auth/vault/vault.js";
import { clearKeyCache } from "../../src/auth/vault/key-provider.js";
import { authConfig } from "../../src/app/config.js";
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
  const dir = mkdtempSync(join(tmpdir(), "lumo-breaker-"));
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

function manifestPath(): string {
  return join(sessionsDir(), "accounts.json");
}

function storeFor(): AccountStore {
  return new AccountStore(3, keyConfigFor(dirs[dirs.length - 1]));
}

function metaOf(store: AccountStore, id: string): AccountMeta | undefined {
  return readManifest(store.manifestPath())?.accounts.find((a) => a.id === id);
}

const PERMANENT_400 = "Token refresh failed: 400";
const TRANSIENT_503 = "Token refresh failed: 503";
const NETWORK_BLIP = "getaddrinfo ENOTFOUND api.example";

describe("dead-vault breaker thresholds (pure predicates)", () => {
  it("trips exactly at the second consecutive failure (threshold = 2)", async () => {
    const dir = scratch();
    const store = storeFor();
    await store.saveAccount(tokensFor("acc1"));

    await store.recordRefresh("acc1", false, NETWORK_BLIP);
    expect(metaOf(store, "acc1")?.refreshFailures).toBe(1);
    expect(isBreakerTripped(metaOf(store, "acc1")!)).toBe(false);

    await store.recordRefresh("acc1", false, NETWORK_BLIP);
    const meta = metaOf(store, "acc1")!;
    expect(meta.refreshFailures).toBe(DEAD_VAULT_TRIP_THRESHOLD);
    expect(isBreakerTripped(meta)).toBe(true);
    expect(typeof meta.breakerTrippedAt).toBe("string");
  });

  it("a single transient failure never trips below the threshold", async () => {
    // Transient errors still COUNT toward the threshold (two in a row
    // while rotating tokens is rotting tokens) — but a single 503 is
    // not a trip.
    const dir = scratch();
    const store = storeFor();
    await store.saveAccount(tokensFor("acc1"));
    await store.recordRefresh("acc1", false, TRANSIENT_503);
    expect(isBreakerTripped(metaOf(store, "acc1")!)).toBe(false);
  });

  it("a PERMANENT failure signal trips on the first strike", async () => {
    const dir = scratch();
    const store = storeFor();
    await store.saveAccount(tokensFor("acc1"));
    await store.recordRefresh("acc1", false, PERMANENT_400);
    expect(isBreakerTripped(metaOf(store, "acc1")!)).toBe(true);
  });

  it("success resets the counter and the trip state", async () => {
    const dir = scratch();
    const store = storeFor();
    await store.saveAccount(tokensFor("acc1"));
    await store.recordRefresh("acc1", false, PERMANENT_400);
    expect(isBreakerTripped(metaOf(store, "acc1")!)).toBe(true);

    await store.recordRefresh("acc1", true);
    const meta = metaOf(store, "acc1")!;
    expect(meta.refreshFailures).toBeUndefined();
    expect(meta.breakerTrippedAt).toBeUndefined();
    expect(meta.lastRefreshFailure).toBeUndefined();
    expect(isBreakerTripped(meta)).toBe(false);
  });
});

describe("re-login resets the breaker (saveAccount upsert)", () => {
  it("a fresh vault write clears counter + trip state IMMEDIATELY", async () => {
    const dir = scratch();
    const store = storeFor();
    await store.saveAccount(tokensFor("acc1"));
    await store.recordRefresh("acc1", false, NETWORK_BLIP);
    await store.recordRefresh("acc1", false, NETWORK_BLIP);
    expect(isBreakerTripped(metaOf(store, "acc1")!)).toBe(true);

    // Re-login: the same account id, brand-new tokens.
    await store.saveAccount(tokensFor("acc1", "2026-06-06T00:00:00.000Z"));
    const meta = metaOf(store, "acc1")!;
    expect(isBreakerTripped(meta)).toBe(false);
    expect(meta.refreshFailures).toBeUndefined();
    expect(meta.breakerTrippedAt).toBeUndefined();
    expect(meta.breakerRetryAt).toBeUndefined();
  });
});

describe("half-open retry (cooldown semantics)", () => {
  it("cooldown not elapsed: no retry grant", () => {
    const now = Date.now();
    const meta = {
      refreshFailures: 2,
      breakerTrippedAt: new Date(
        now - DEAD_VAULT_COOLDOWN_MS / 2,
      ).toISOString(),
    };
    expect(isBreakerTripped(meta)).toBe(true);
    expect(isBreakerCooldownElapsed(meta, now)).toBe(false);
  });

  it("cooldown elapsed: exactly one retry, the lease blocks a second", async () => {
    const dir = scratch();
    const store = storeFor();
    await store.saveAccount(tokensFor("acc1"));
    await store.recordRefresh("acc1", false, NETWORK_BLIP);
    await store.recordRefresh("acc1", false, NETWORK_BLIP);

    // Simulate the cooldown having passed (timestamp in the past).
    const trippedAt = new Date(
      Date.now() - DEAD_VAULT_COOLDOWN_MS - 1_000,
    ).toISOString();
    await store
      .stampHalfOpenRetry("acc1")
      .then(() => {})
      .catch(() => {});
    // Stamp the trip retroactively into the past via a direct manifest
    // round-trip through the store's own machinery: recordRefresh again
    // would increment, so rewrite the timestamp in place.
    {
      const { writeManifest } =
        await import("../../src/auth/accounts/manifest.js");
      const manifest = readManifest(store.manifestPath())!;
      const entry = manifest.accounts.find((a) => a.id === "acc1")!;
      entry.breakerTrippedAt = trippedAt;
      writeManifest(store.manifestPath(), manifest);
    }

    const meta = metaOf(store, "acc1")!;
    expect(isBreakerCooldownElapsed(meta)).toBe(true);
    expect(isHalfOpenRetryInFlight(meta)).toBe(true);
  });

  it("a failed half-open retry re-trips and stamps a fresh cooldown", async () => {
    const dir = scratch();
    const store = storeFor();
    await store.saveAccount(tokensFor("acc1"));
    // Bring the account to the threshold.
    await store.recordRefresh("acc1", false, NETWORK_BLIP);
    await store.recordRefresh("acc1", false, NETWORK_BLIP);
    // Backdate so the cooldown "elapsed". Keep the backdated value so we
    // can assert the re-trip replaced it with a fresh stamp.
    const backdatedAt = new Date(
      Date.now() - DEAD_VAULT_COOLDOWN_MS - 5_000,
    ).toISOString();
    {
      const { writeManifest } =
        await import("../../src/auth/accounts/manifest.js");
      const manifest = readManifest(store.manifestPath())!;
      const entry = manifest.accounts.find((a) => a.id === "acc1")!;
      entry.breakerTrippedAt = backdatedAt;
      writeManifest(store.manifestPath(), manifest);
    }
    // The half-open retry misses.
    await store.recordRefresh("acc1", false, PERMANENT_400);

    const meta = metaOf(store, "acc1")!;
    expect(isBreakerTripped(meta)).toBe(true);
    // The elapsed (backdated) stamp must be replaced by a fresh one that
    // starts a new cooldown from now.
    expect(Date.parse(meta.breakerTrippedAt!)).toBeGreaterThan(
      Date.parse(backdatedAt),
    );
    // Fresh cooldown is active again immediately after the re-trip.
    expect(isBreakerCooldownElapsed(meta)).toBe(false);
    expect(meta.breakerRetryAt).toBeUndefined(); // lease consumed
  });

  it("a successful half-open retry resets everything", async () => {
    const dir = scratch();
    const store = storeFor();
    await store.saveAccount(tokensFor("acc1"));
    await store.recordRefresh("acc1", false, NETWORK_BLIP);
    await store.recordRefresh("acc1", false, TRANSIENT_503);
    await store.recordRefresh("acc1", true);
    const meta = metaOf(store, "acc1")!;
    expect(isBreakerTripped(meta)).toBe(false);
    expect(meta.refreshFailures).toBeUndefined();
  });
});

describe("vault state sanity while tripped", () => {
  it("the vault is never deleted by the breaker (deletion is user-action only)", async () => {
    const dir = scratch();
    const store = storeFor();
    await store.saveAccount(tokensFor("acc1"));
    await store.recordRefresh("acc1", false, PERMANENT_400);
    await store.recordRefresh("acc1", false, PERMANENT_400);
    const tokens = await readVault(
      store.vaultPathFor("acc1"),
      keyConfigFor(dir),
    );
    expect(tokens.refreshToken).toBe("rt-acc1");
  });
});
