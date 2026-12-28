import { describe, it, expect, afterEach, vi } from "vitest";
import { join } from "path";
import { Application } from "../../src/app/index.js";
import { AuthProvider } from "../../src/auth/providers/provider.js";
import { AccountStore } from "../../src/auth/accounts/store.js";
import { writeVault } from "../../src/auth/vault/vault.js";
import type { StoredTokens } from "../../src/auth/types.js";
import { createScratchEnv } from "../helpers/scratch-dir.js";

const scratchEnv = createScratchEnv("lumo-serving-");

vi.mock("../../src/app/config.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../src/app/config.js")>();
  return {
    ...orig,
    getMultiAccountConfig: () => ({
      ...orig.getMultiAccountConfig(),
      enabled: true,
      routing: "bucket",
    }),
  };
});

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
  } as unknown as StoredTokens;
}

describe("isServingAccount", () => {
  it("counts the booted session account even when every pointer names another one", async () => {
    const app = Object.create(Application.prototype) as {
      activeAccountId: string | null;
      getServingState: () => Promise<{
        serving: {
          max: string | null;
          lite: string | null;
          images: string | null;
        };
        activeId: string | null;
      }>;
      isServingAccount: (id: string) => Promise<boolean>;
    };
    app.activeAccountId = "home";
    app.getServingState = async () => ({
      serving: { max: "acc-1", lite: "home", images: "acc-1" },
      activeId: "home",
    });
    await expect(app.isServingAccount("home")).resolves.toBe(true);
    await expect(app.isServingAccount("acc-1")).resolves.toBe(true);
    await expect(app.isServingAccount("acc-2")).resolves.toBe(false);
  });
});

describe("AuthProvider.refresh", () => {
  it("adopts the vault pair when another rotation already replaced our tokens", async () => {
    const dir = scratchEnv.dir();
    const keyConfig = scratchEnv.keyConfigFor(dir);
    const vaultPath = join(dir, "vault.enc");

    await writeVault(
      vaultPath,
      tokensFor("me", { accessToken: "at-new", refreshToken: "rt-new" }),
      keyConfig,
    );
    const provider = new AuthProvider(
      tokensFor("me", { accessToken: "at-old", refreshToken: "rt-old" }),
      { vaultPath, keyConfig },
    );

    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await provider.refresh();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(provider.getAccessToken()).toBe("at-new");
  });

  it("refreshes when the vault still holds the same access token", async () => {
    const dir = scratchEnv.dir();
    const keyConfig = scratchEnv.keyConfigFor(dir);
    const vaultPath = join(dir, "vault.enc");

    await writeVault(
      vaultPath,
      tokensFor("me", { accessToken: "at-old", refreshToken: "rt-old" }),
      keyConfig,
    );
    const provider = new AuthProvider(
      tokensFor("me", { accessToken: "at-old", refreshToken: "rt-old" }),
      { vaultPath, keyConfig },
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              AccessToken: "at-rotated",
              RefreshToken: "rt-rotated",
              UID: "uid-me",
            }),
            { status: 200 },
          ),
      ),
    );
    await provider.refresh();
    expect(provider.getAccessToken()).toBe("at-rotated");
  });
});

describe("session recovery after an invalidated account", () => {
  it("boots the next alive account and then refreshes the bindings", async () => {
    const dir = scratchEnv.dir();
    const store = new AccountStore(3, scratchEnv.keyConfigFor(dir));
    await store.saveAccount(tokensFor("dead-acc"));
    await store.saveAccount(tokensFor("next-acc"));
    await store.activate("dead-acc");

    const app = Object.create(Application.prototype) as {
      activeAccountId: string | null;
      multiAccountStore: () => AccountStore;
      applyVaultAuth: (id?: string) => Promise<void>;
      onSessionRecoveredCb?: () => void;
      recoverAfterSessionInvalid: (
        id: string,
        reason?: string,
      ) => Promise<void>;
    };
    app.activeAccountId = "dead-acc";
    app.multiAccountStore = () => store;
    const calls: string[] = [];
    app.applyVaultAuth = async () => {
      calls.push("applyVaultAuth");
    };
    app.onSessionRecoveredCb = () => {
      calls.push("refreshBindings");
    };

    await app.recoverAfterSessionInvalid("dead-acc", "session expired");

    expect(calls).toEqual(["applyVaultAuth", "refreshBindings"]);
    const dead = (await store.list()).find((a) => a.id === "dead-acc");
    expect(dead?.dead).toBe(true);
  });

  it("leaves the page signed out when no alive account remains", async () => {
    const dir = scratchEnv.dir();
    const store = new AccountStore(3, scratchEnv.keyConfigFor(dir));
    await store.saveAccount(tokensFor("only"));
    await store.activate("only");

    const app = Object.create(Application.prototype) as {
      multiAccountStore: () => AccountStore;
      applyVaultAuth: (id?: string) => Promise<void>;
      onSessionRecoveredCb?: () => void;
      recoverAfterSessionInvalid: (
        id: string,
        reason?: string,
      ) => Promise<void>;
    };
    app.multiAccountStore = () => store;
    const apply = vi.fn(async () => {});
    app.applyVaultAuth = apply;
    const cb = vi.fn();
    app.onSessionRecoveredCb = cb;

    await app.recoverAfterSessionInvalid("only");

    expect(apply).not.toHaveBeenCalled();
    expect(cb).not.toHaveBeenCalled();
    expect((await store.list())[0].dead).toBe(true);
  });
});
