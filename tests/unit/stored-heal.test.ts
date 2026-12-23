import { describe, it, expect, afterEach, vi } from "vitest";
import { Application } from "../../src/app/index.js";
import { AccountStore } from "../../src/auth/accounts/store.js";
import { readManifest } from "../../src/auth/accounts/manifest.js";
import type { StoredTokens } from "../../src/auth/types.js";
import { createScratchEnv } from "../helpers/scratch-dir.js";

const scratchEnv = createScratchEnv("lumo-stored-heal-");
afterEach(() => {
  scratchEnv.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function tokensFor(id: string, over: Partial<StoredTokens> = {}): StoredTokens {
  return {
    method: "login",
    uid: `uid-${id}`,
    accessToken: `at-${id}`,
    refreshToken: `rt-${id}`,
    extractedAt: "2026-01-01T00:00:00.000Z",
    userKeys: [{ ID: id, PrivateKey: "", Primary: 1, Active: 1 }],
    masterKeys: [],
    ...over,
  } as StoredTokens;
}

interface HealApp {
  accountStore: AccountStore;
  activeAccountId: string | null;
  setOnAccountDead(cb: (accountId: string) => void): void;
  healStoredTokens: (
    accountId: string,
    used: { uid: string; accessToken: string },
    fallback: StoredTokens,
    persist: (fresh: StoredTokens) => Promise<void>,
  ) => Promise<{ uid: string; accessToken: string } | null>;
}

function fakeApplication(store: AccountStore): HealApp {
  const app = Object.create(Application.prototype) as unknown as HealApp;
  app.accountStore = store;
  app.activeAccountId = "home";
  return app;
}

describe("stored-session 401 heal", () => {
  it("adopts the vault pair when another rotation already replaced the rejected access token", async () => {
    const dir = scratchEnv.dir();
    const store = new AccountStore(3, scratchEnv.keyConfigFor(dir));
    await store.saveAccount(
      tokensFor("acc-1", { accessToken: "at-fresh", refreshToken: "rt-fresh" }),
    );
    const app = fakeApplication(store);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const persist = vi.fn(async () => {});

    const result = await app.healStoredTokens(
      "acc-1",
      { uid: "uid-acc-1", accessToken: "at-stale" },
      tokensFor("acc-1", { accessToken: "at-stale", refreshToken: "rt-stale" }),
      persist,
    );

    expect(result).toEqual({ uid: "uid-acc-1", accessToken: "at-fresh" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(persist).not.toHaveBeenCalled();
  });

  it("tombstones a stored account whose refresh token Proton rejects", async () => {
    const dir = scratchEnv.dir();
    const store = new AccountStore(3, scratchEnv.keyConfigFor(dir));
    await store.saveAccount(tokensFor("acc-1"));
    await store.saveAccount(tokensFor("home"));
    await store.activateServing("max", "acc-1");
    const app = fakeApplication(store);
    const onDead = vi.fn();
    app.setOnAccountDead(onDead);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ Code: 10013, Error: "Invalid refresh token" }),
            { status: 400 },
          ),
      ),
    );

    const result = await app.healStoredTokens(
      "acc-1",
      { uid: "uid-acc-1", accessToken: "at-acc-1" },
      tokensFor("acc-1"),
      vi.fn(async () => {}),
    );

    expect(result).toBeNull();
    expect(onDead).toHaveBeenCalledWith("acc-1");
    const manifest = readManifest(store.manifestPath())!;
    expect(manifest.accounts.find((a) => a.id === "acc-1")?.dead).toBe(true);
    expect(manifest.serving?.max).toBeUndefined();
    // The booted home account is not tombstoned by the stored-heal path.
    expect(
      manifest.accounts.find((a) => a.id === "home")?.dead,
    ).toBeUndefined();
  });
});
