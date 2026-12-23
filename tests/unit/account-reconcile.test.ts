import { describe, it, expect } from "vitest";
import {
  findSessionSlot,
  isSigninPath,
  reconcileTarget,
} from "../../src/webapp/account-reconcile.js";

const roster = (active: string) => [
  { id: "a", isActive: active === "a", protonUserId: "uid-a" },
  { id: "b", isActive: active === "b", protonUserId: "uid-b" },
  { id: "c", isActive: active === "c", protonUserId: "uid-c" },
];

const never = () => false;
const input = (over: Partial<Parameters<typeof reconcileTarget>[0]>) => ({
  appUserId: "uid-a",
  accounts: roster("b"),
  pathname: "/u/5/",
  throttled: never,
  ...over,
});

describe("reconcileTarget", () => {
  it("returns the active account when the app is on another account", () => {
    expect(reconcileTarget(input({}))?.id).toBe("b");
  });

  it("does nothing when the app already is the active account", () => {
    expect(reconcileTarget(input({ appUserId: "uid-b" }))).toBeNull();
  });

  it("does nothing for a guest tab, no roster, or no protonUserId yet", () => {
    expect(reconcileTarget(input({ appUserId: null }))).toBeNull();
    expect(reconcileTarget(input({ accounts: undefined }))).toBeNull();
    expect(
      reconcileTarget(
        input({ accounts: [{ id: "b", isActive: true }] }),
      ),
    ).toBeNull();
    expect(
      reconcileTarget(
        input({
          accounts: [{ id: "a", isActive: false, protonUserId: "uid-a" }],
        }),
      ),
    ).toBeNull();
  });

  it("does nothing on sign-in paths", () => {
    for (const pathname of ["/login", "/login/", "/webapp-signin/start"]) {
      expect(reconcileTarget(input({ pathname }))).toBeNull();
    }
  });

  it("respects the per-target throttle", () => {
    expect(reconcileTarget(input({ throttled: (id) => id === "b" }))).toBeNull();
    expect(
      reconcileTarget(input({ throttled: (id) => id === "c" }))?.id,
    ).toBe("b");
  });
});

describe("findSessionSlot", () => {
  const store: Record<string, string> = {
    llid: "0",
    "ps-0": JSON.stringify({ UserID: "uid-a" }),
    "ps-3": JSON.stringify({ UserID: "uid-b" }),
    "ps-9": "not-json",
    boxWebacct: JSON.stringify({ UserID: "uid-c" }),
  };
  const getItem = (k: string) => store[k] ?? null;
  const keys = Object.keys(store);

  it("finds the ps-N slot for the target UserID", () => {
    expect(findSessionSlot(getItem, keys, "uid-b")).toBe(3);
    expect(findSessionSlot(getItem, keys, "uid-a")).toBe(0);
  });

  it("ignores other keys, unparsable slots and unknown accounts", () => {
    expect(findSessionSlot(getItem, keys, "uid-c")).toBeNull();
    expect(findSessionSlot(getItem, ["ps-9"], "uid-a")).toBeNull();
    expect(findSessionSlot(getItem, keys, "uid-z")).toBeNull();
  });
});

describe("isSigninPath", () => {
  it("matches by prefix", () => {
    expect(isSigninPath("/login")).toBe(true);
    expect(isSigninPath("/webapp-signin/auto")).toBe(true);
    expect(isSigninPath("/u/5/")).toBe(false);
    expect(isSigninPath("/")).toBe(false);
  });
});
