/**
 * serving.ts — pure pointer algebra for per-tier routing. Pins the
 * mode-collapse contract: "account" routing ignores the bucket and
 * returns activeId (the classic lookup), "bucket" routing resolves
 * per-bucket with activeId fallback.
 */

import { describe, it, expect } from "vitest";
import {
  servingFromActive,
  resolveServingMap,
  resolveServingAccount,
  isBucketServedBy,
  moveServingPointer,
  type ServingMap,
} from "../../src/auth/accounts/serving.js";

const state = (serving: ServingMap, activeId: string | null) => ({
  serving,
  activeId,
});

describe("servingFromActive", () => {
  it("maps every bucket to the active id", () => {
    const map = servingFromActive("a1");
    expect(map).toEqual({ lite: "a1", max: "a1", images: "a1" });
  });

  it("maps every bucket to null when no active account", () => {
    const map = servingFromActive(null);
    expect(map.lite).toBeNull();
    expect(map.max).toBeNull();
    expect(map.images).toBeNull();
  });
});

describe("resolveServingMap", () => {
  it("derives all pointers from activeId when serving is absent", () => {
    expect(resolveServingMap(undefined, "a1")).toEqual(servingFromActive("a1"));
  });

  it("fills unspecified buckets from activeId (partial map)", () => {
    const map = resolveServingMap({ lite: "a2" }, "a1");
    expect(map.lite).toBe("a2");
    expect(map.max).toBe("a1");
    expect(map.images).toBe("a1");
  });

  it("keeps a fully specified map as-is", () => {
    const map = resolveServingMap(
      { lite: "a2", max: "a3", images: "a3" },
      "a1",
    );
    expect(map).toEqual({ lite: "a2", max: "a3", images: "a3" });
  });
});

describe("resolveServingAccount", () => {
  const serving = { lite: "a2", max: "a1", images: "a1" } as ServingMap;

  it("account mode collapses to activeId regardless of bucket", () => {
    expect(resolveServingAccount("account", "lite", state(serving, "a1"))).toBe(
      "a1",
    );
    expect(resolveServingAccount("account", "max", state(serving, "a1"))).toBe(
      "a1",
    );
  });

  it("bucket mode resolves per bucket", () => {
    expect(resolveServingAccount("bucket", "lite", state(serving, "a1"))).toBe(
      "a2",
    );
    expect(resolveServingAccount("bucket", "max", state(serving, "a1"))).toBe(
      "a1",
    );
  });

  it("bucket mode falls back to activeId on a null pointer", () => {
    const partial = { lite: null, max: "a1", images: "a1" } as ServingMap;
    expect(resolveServingAccount("bucket", "lite", state(partial, "a1"))).toBe(
      "a1",
    );
  });

  it("images aliases max in bucket mode (v1: weekly allowance not routed)", () => {
    const split = { lite: "a2", max: "a3", images: "a1" } as ServingMap;
    expect(resolveServingAccount("bucket", "images", state(split, "a1"))).toBe(
      "a3",
    );
  });
});

describe("isBucketServedBy", () => {
  it("mirrors the resolver for both modes", () => {
    const serving = { lite: "a2", max: "a1", images: "a1" } as ServingMap;
    expect(isBucketServedBy("bucket", "lite", "a2", state(serving, "a1"))).toBe(
      true,
    );
    expect(isBucketServedBy("bucket", "lite", "a1", state(serving, "a1"))).toBe(
      false,
    );
    expect(
      isBucketServedBy("account", "lite", "a1", state(serving, "a1")),
    ).toBe(true);
  });
});

describe("moveServingPointer", () => {
  const serving = { lite: "a1", max: "a1", images: "a1" } as ServingMap;

  it("account mode moves every bucket and activeId (whole-account swap)", () => {
    const next = moveServingPointer("account", "lite", "a2", {
      serving,
      activeId: "a1",
    });
    expect(next.activeId).toBe("a2");
    for (const b of ["lite", "max", "images"] as const) {
      expect(next.serving[b]).toBe("a2");
    }
  });

  it("bucket mode moves exactly one bucket, activeId untouched", () => {
    const next = moveServingPointer("bucket", "lite", "a2", {
      serving,
      activeId: "a1",
    });
    expect(next.activeId).toBe("a1");
    expect(next.serving.lite).toBe("a2");
    expect(next.serving.max).toBe("a1");
  });

  it("does not mutate the input state", () => {
    const input = { serving, activeId: "a1" };
    moveServingPointer("bucket", "max", "a3", input);
    expect(input.serving.max).toBe("a1");
    expect(input.activeId).toBe("a1");
  });

  it("images aliases max in bucket mode", () => {
    const next = moveServingPointer("bucket", "images", "a3", {
      serving,
      activeId: "a1",
    });
    expect(next.serving.max).toBe("a3");
    expect(next.serving.images).toBe("a1");
  });
});
