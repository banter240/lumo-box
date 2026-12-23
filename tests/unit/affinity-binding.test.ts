/**
 * affinity.ts — conversation→account binding rules for per-tier routing.
 * Pins the ONE optics guarantee: a bound conversation never alternates
 * accounts; only a wall on the bound account migrates the binding.
 */

import { describe, it, expect, beforeEach } from "vitest";
import {
  bindConversation,
  lookupBinding,
  migrateBinding,
  migrateBindingsFor,
  dropBindingsFor,
  resetAffinity,
  AFFINITY_BINDING_LIMIT,
} from "../../src/conversations/affinity.js";

describe("conversation affinity", () => {
  beforeEach(() => {
    resetAffinity();
  });

  it("records both pool slots on first contact", () => {
    bindConversation("conv-1", { max: "a1", lite: "a2" });
    const binding = lookupBinding("conv-1");
    expect(binding?.max).toBe("a1");
    expect(binding?.lite).toBe("a2");
  });

  it("keeps recorded slots on re-binding (pointer moves never drag a conversation)", () => {
    bindConversation("conv-1", { max: "a1", lite: "a2" });
    // Later request with different pointers: existing binding wins.
    bindConversation("conv-1", { max: "a3", lite: "a3" });
    expect(lookupBinding("conv-1")?.max).toBe("a1");
    expect(lookupBinding("conv-1")?.lite).toBe("a2");
  });

  it("migrates exactly one pool slot on a wall", () => {
    bindConversation("conv-1", { max: "a1", lite: "a2" });
    migrateBinding("conv-1", "lite", "a3");
    const binding = lookupBinding("conv-1");
    expect(binding?.lite).toBe("a3");
    expect(binding?.max).toBe("a1"); // other pool untouched
  });

  it("lookup of unknown conversations returns undefined", () => {
    expect(lookupBinding("nope")).toBeUndefined();
    expect(lookupBinding(null)).toBeUndefined();
  });

  it("drops bindings referencing a removed account (degrade to pointer)", () => {
    bindConversation("conv-1", { max: "a1", lite: "a2" });
    bindConversation("conv-2", { max: "a3", lite: "a3" });
    dropBindingsFor("a2");
    expect(lookupBinding("conv-1")).toBeUndefined();
    expect(lookupBinding("conv-2")?.max).toBe("a3");
  });

  it("caps bound memory (LRU: oldest evicted)", () => {
    for (let i = 0; i < AFFINITY_BINDING_LIMIT + 5; i++) {
      bindConversation(`conv-${i}`, { max: "a1", lite: "a1" });
    }
    expect(lookupBinding("conv-0")).toBeUndefined();
    expect(lookupBinding(`conv-${AFFINITY_BINDING_LIMIT + 4}`)).toBeDefined();
  });

  describe("bulk migration (deliberate pointer switches)", () => {
    it("re-points every conversation bound to the drained holder, per bucket", () => {
      bindConversation("conv-1", { max: "a1", lite: "a1" });
      bindConversation("conv-2", { max: "a1", lite: "a2" });
      bindConversation("conv-3", { max: "a2", lite: "a2" });
      migrateBindingsFor("max", "a1", "a3");
      expect(lookupBinding("conv-1")?.max).toBe("a3");
      expect(lookupBinding("conv-2")?.max).toBe("a3");
      // Other pools untouched: conv-2's lite and conv-3 keep theirs.
      expect(lookupBinding("conv-2")?.lite).toBe("a2");
      expect(lookupBinding("conv-3")?.max).toBe("a2");
    });

    it("is a no-op when from === to", () => {
      bindConversation("conv-1", { max: "a1", lite: "a1" });
      migrateBindingsFor("max", "a1", "a1");
      expect(lookupBinding("conv-1")?.max).toBe("a1");
    });
  });
});
