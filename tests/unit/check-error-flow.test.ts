/**
 * Backend for probe/refresh failures surfacing as tracker checkError
 * (the dead-vault symptom — rotated refresh token, 401s, frozen card).
 *
 * The tracker contract is exercised directly (unit level): markCheckFailed
 * sets the reason, observe() clears it on the next success — the render
 * side reads snapshot().checkedAt / snapshot().checkError.
 * The wiring itself (probeVaultAccount / refreshInactiveAccounts) lives
 * in Application; its call sites are covered by the integration suite
 * through quota-live/card rendering.
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { QuotaTracker } from "../../src/auth/accounts/quota-tracker.js";
import { setDataDir } from "../../src/app/paths.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "lumo-checkerr-"));
  dirs.push(dir);
  setDataDir(dir);
  return dir;
}

function makeTracker(dir: string): QuotaTracker {
  return new QuotaTracker({
    manifestPath: join(dir, "accounts.json"),
    accountsDir: dir,
    legacyVaultPath: join(dir, "vault.enc"),
  });
}

describe("quota tracker checkError contract (dead-vault visibility)", () => {
  it("markCheckFailed records the reason; the snapshot exposes it for the card", () => {
    const dir = scratch();
    const tracker = makeTracker(dir);
    tracker.markCheckFailed("acc1", "token refresh failed: 400");
    const snap = tracker.snapshot("acc1");
    expect(snap?.checkError).toBe("token refresh failed: 400");
  });

  it("caps the stored reason (no essay-sized strings on the card)", () => {
    const dir = scratch();
    const tracker = makeTracker(dir);
    tracker.markCheckFailed("acc1", "x".repeat(500));
    expect(tracker.snapshot("acc1")?.checkError).toHaveLength(200);
  });

  it("a later successful observation CLEARS the error (relogin recovery disappears)", () => {
    const dir = scratch();
    const tracker = makeTracker(dir);
    tracker.markCheckFailed("acc1", "401 Invalid access token");
    expect(tracker.snapshot("acc1")?.checkError).not.toBeNull();
    tracker.observe("acc1", { max: 40, lite: 90 });
    const snap = tracker.snapshot("acc1");
    expect(snap?.checkError).toBeNull();
    expect(snap?.checkedAt).toBeGreaterThan(0);
  });

  it("clearCheckFailed drops the error and its timestamp, reporting whether anything changed", () => {
    const dir = scratch();
    const tracker = makeTracker(dir);
    tracker.markCheckFailed("acc1", "401 Invalid access token");
    expect(tracker.clearCheckFailed("acc1")).toBe(true);
    const snap = tracker.snapshot("acc1");
    expect(snap?.checkError).toBeNull();
    expect(snap?.checkErrorAt).toBe(0);
    expect(tracker.clearCheckFailed("acc1")).toBe(false);
    expect(tracker.clearCheckFailed("never-seen")).toBe(false);
  });

  it("values survive the failure (last-known remaining stays for diagnosis)", () => {
    const dir = scratch();
    const tracker = makeTracker(dir);
    tracker.observe("acc1", { max: 40, lite: 90 });
    tracker.markCheckFailed("acc1", "probe failed");
    const snap = tracker.snapshot("acc1");
    expect(snap?.checkError).toBe("probe failed");
    expect(snap?.buckets.max.remaining).toBe(40);
  });
});

describe("relogin does not clone the slot (saveAccount upsert semantics)", () => {
  it("same userKeys[0].ID re-login maps to ONE account id (the dedupe key saveAccount upserts on)", async () => {
    // accountIdFromTokens is the identifier bridge: a Proton re-login
    // returns the same userKey ID, so saveAccount hits the existing
    // slot (isNew=false — no wasNew/add semantics, no duplicate roster
    // row). Pinned end-to-end in accounts-store.test.ts ("upserts by
    // id"); asserted here because the Relogin flow depends on it.
    const { accountIdFromTokens } =
      await import("../../src/auth/accounts/store.js");
    const first = accountIdFromTokens({
      method: "login",
      uid: "uid-old-rotation",
      accessToken: "a",
      refreshToken: "r",
      extractedAt: new Date().toISOString(),
      userKeys: [
        { ID: "stable-user-key", PrivateKey: "", Primary: 1, Active: 1 },
      ],
      masterKeys: [],
    } as never);
    const second = accountIdFromTokens({
      method: "login",
      uid: "uid-new-rotation",
      accessToken: "a2",
      refreshToken: "r2",
      extractedAt: new Date().toISOString(),
      userKeys: [
        { ID: "stable-user-key", PrivateKey: "", Primary: 1, Active: 1 },
      ],
      masterKeys: [],
    } as never);
    expect(first).toBe(second);
  });
});
