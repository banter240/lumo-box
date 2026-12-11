/**
 * Unit tests for per-project space routing (x-lumo-project):
 * resolveProjectName sanitization and storeForRequest dispatch.
 */

import { describe, it, expect, vi } from "vitest";
import {
  resolveProjectName,
  storeForRequest,
} from "../../src/api/request-prep.js";

describe("resolveProjectName", () => {
  it("trims, bounds to 100 chars, requires non-empty", () => {
    expect(resolveProjectName(undefined)).toBeUndefined();
    expect(resolveProjectName("  ")).toBeUndefined();
    expect(resolveProjectName(" my-app ")).toBe("my-app");
    expect(resolveProjectName("x".repeat(150))).toHaveLength(100);
  });

  it("ignores non-string headers", () => {
    expect(resolveProjectName(42 as unknown as string)).toBeUndefined();
  });
});

describe("storeForRequest", () => {
  it("returns the global store without a project", () => {
    const store = { get: vi.fn() };
    const deps = { conversationStore: store } as never;
    expect(storeForRequest(deps, undefined)).toBe(store);
  });

  it("routes to a per-project view when forProject exists", () => {
    const view = { get: vi.fn() };
    const store = { forProject: vi.fn(() => view) };
    const deps = { conversationStore: store } as never;
    expect(storeForRequest(deps, "lumo-box")).toBe(view);
    expect(store.forProject).toHaveBeenCalledWith("lumo-box");
  });

  it("falls back to the global store when it has no forProject (fallback store)", () => {
    const store = { get: vi.fn() };
    const deps = { conversationStore: store } as never;
    expect(storeForRequest(deps, "any")).toBe(store);
  });

  it("handles a missing store", () => {
    const deps = {} as never;
    expect(storeForRequest(deps, "any")).toBeUndefined();
  });
});
