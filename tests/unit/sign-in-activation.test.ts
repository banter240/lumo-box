import { describe, it, expect } from "vitest";
import { shouldActivateOnSignIn } from "../../src/auth/accounts/sign-in-activation.js";

describe("shouldActivateOnSignIn", () => {
  it("activates the first account of a fresh install", () => {
    expect(
      shouldActivateOnSignIn({
        liveSession: false,
        activeId: null,
        accountId: "a",
      }),
    ).toBe(true);
  });

  it("activates a re-login while signed out (single user after logout)", () => {
    expect(
      shouldActivateOnSignIn({
        liveSession: false,
        activeId: "a",
        accountId: "a",
      }),
    ).toBe(true);
  });

  it("activates when there is a session but no active account", () => {
    expect(
      shouldActivateOnSignIn({
        liveSession: true,
        activeId: null,
        accountId: "a",
      }),
    ).toBe(true);
  });

  it("keeps the active account active on a re-login of the same account", () => {
    expect(
      shouldActivateOnSignIn({
        liveSession: true,
        activeId: "a",
        accountId: "a",
      }),
    ).toBe(true);
  });

  it("does not switch to another account while one is serving", () => {
    expect(
      shouldActivateOnSignIn({
        liveSession: true,
        activeId: "a",
        accountId: "b",
      }),
    ).toBe(false);
  });
});
