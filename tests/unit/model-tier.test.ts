import { describe, it, expect } from "vitest";
import {
  normalizeModelId,
  modelToTier,
  isModelAllowed,
  isDefaultTierAllowed,
  resolveReasoning,
  isValidReasoningEffort,
  resolveModel,
  advertisedModelIds,
  buildThinkingVariants,
  effectiveExtras,
} from "../../src/lumo-client/model-tier.js";

describe("normalizeModelId", () => {
  it("lowercases, trims, and strips a provider prefix", () => {
    expect(normalizeModelId("  Lumo-Max ")).toBe("lumo-max");
    expect(normalizeModelId("proton/lumo-max")).toBe("lumo-max");
    expect(normalizeModelId(undefined)).toBe("");
  });
  it("returns empty string for non-string input (no throw)", () => {
    expect(normalizeModelId(42 as unknown)).toBe("");
    expect(normalizeModelId({} as unknown)).toBe("");
    expect(normalizeModelId(null)).toBe("");
  });
});

describe("isValidReasoningEffort", () => {
  it("accepts valid values and absent/null", () => {
    for (const e of ["none", "high", "default", undefined, null]) {
      expect(isValidReasoningEffort(e)).toBe(true);
    }
  });
  it("rejects legacy effort grades and other junk", () => {
    for (const e of [
      "NONE",
      "HIGH",
      "typo",
      "",
      "minimal",
      "low",
      "medium",
      "xhigh",
      5,
      {},
    ]) {
      expect(isValidReasoningEffort(e)).toBe(false);
    }
  });
});

describe("modelToTier", () => {
  it("maps model ids to tiers", () => {
    expect(modelToTier("lumo")).toBe("auto");
    expect(modelToTier("lumo-lite")).toBe("lumo-lite");
    expect(modelToTier("lumo-max")).toBe("lumo-max");
    expect(modelToTier("apertus-15")).toBe("apertus-15");
    expect(modelToTier("apertus")).toBe("apertus-15");
    expect(modelToTier("apertus-1.5")).toBe("apertus-15");
    expect(modelToTier("something-else")).toBe("auto");
  });
});

describe("isModelAllowed", () => {
  const allowed = ["lumo", "lumo-lite", "lumo-max"];
  it("accepts allowed models (normalized) and rejects others", () => {
    expect(isModelAllowed("lumo-max", allowed)).toBe(true);
    expect(isModelAllowed(normalizeModelId("proton/lumo"), allowed)).toBe(true);
    expect(isModelAllowed("gpt-4", allowed)).toBe(false);
  });
});

describe("isDefaultTierAllowed", () => {
  it("allows auto even if not listed", () => {
    expect(isDefaultTierAllowed("auto", ["lumo-lite"])).toBe(true);
  });
  it("requires a concrete default to be in allowedModels", () => {
    expect(isDefaultTierAllowed("lumo-max", ["lumo", "lumo-lite"])).toBe(false);
    expect(isDefaultTierAllowed("lumo-max", ["lumo", "lumo-max"])).toBe(true);
  });
});

describe("resolveReasoning", () => {
  it("maps reasoning_effort to a thinking-mode boolean", () => {
    expect(resolveReasoning("none", false)).toBe(false);
    expect(resolveReasoning("high", false)).toBe(true);
    expect(resolveReasoning("default", false)).toBe(false);
    expect(resolveReasoning("DEFAULT", true)).toBe(true);
  });
  it("falls back to the config default when absent", () => {
    expect(resolveReasoning(undefined, false)).toBe(false);
    expect(resolveReasoning(undefined, true)).toBe(true);
    expect(resolveReasoning(null, true)).toBe(true);
  });
  it("defaults to fast when effort is omitted and default is none", () => {
    expect(resolveReasoning(undefined, false)).toBe(false);
    expect(resolveReasoning(null, false)).toBe(false);
    expect(resolveReasoning("high", false)).toBe(true);
    expect(resolveReasoning("none", false)).toBe(false);
  });
  it("still honors an explicit none", () => {
    expect(resolveReasoning("none", false)).toBe(false);
  });
  it("honors a per-model reasoning override when effort is omitted", () => {
    expect(resolveReasoning(undefined, false, "high")).toBe(true);
    expect(resolveReasoning(undefined, true, "none")).toBe(false);
  });
  it("forces the pinned mode, ignoring an explicit client effort", () => {
    expect(resolveReasoning("none", false, "high", true)).toBe(true);
    expect(resolveReasoning("high", true, "none", true)).toBe(false);
  });
});

describe("buildThinkingVariants / effectiveExtras", () => {
  const allowed = ["lumo", "lumo-lite", "lumo-max"];

  it("generates a pinned -thinking variant per allowed model", () => {
    expect(buildThinkingVariants(allowed)).toEqual([
      { id: "lumo-thinking", model: "lumo", reasoning: "high", pinned: true },
      {
        id: "lumo-lite-thinking",
        model: "lumo-lite",
        reasoning: "high",
        pinned: true,
      },
      {
        id: "lumo-max-thinking",
        model: "lumo-max",
        reasoning: "high",
        pinned: true,
      },
    ]);
  });

  it("does not duplicate ids already defined by user extras", () => {
    const userExtras = [
      {
        id: "lumo-max-thinking",
        model: "lumo-max",
        reasoning: "high" as const,
      },
    ];
    const variants = buildThinkingVariants(allowed, userExtras);
    expect(variants.map((v) => v.id)).toEqual([
      "lumo-thinking",
      "lumo-lite-thinking",
    ]);
  });

  it("effectiveExtras appends variants only when autoVariants is on", () => {
    const userExtras = [{ id: "my-alias", model: "lumo-lite" }];
    const on = effectiveExtras(allowed, userExtras, true);
    expect(on.some((m) => m.id === "lumo-max-thinking" && m.pinned)).toBe(true);
    expect(on.some((m) => m.id === "my-alias")).toBe(true);
    const off = effectiveExtras(allowed, userExtras, false);
    expect(off).toEqual(userExtras);
  });

  it("advertisedModelIds includes auto variants", () => {
    const ids = advertisedModelIds(allowed, effectiveExtras(allowed, [], true));
    expect(ids).toEqual([
      "lumo",
      "lumo-lite",
      "lumo-max",
      "lumo-thinking",
      "lumo-lite-thinking",
      "lumo-max-thinking",
    ]);
  });

  it("resolves an auto variant to its tier with a high pin", () => {
    const resolved = resolveModel(
      "lumo-max-thinking",
      allowed,
      effectiveExtras(allowed, [], true),
      "auto",
    );
    expect(resolved).toEqual({
      id: "lumo-max-thinking",
      tier: "lumo-max",
      reasoning: "high",
      pinned: true,
    });
  });
});

describe("resolveModel / advertisedModelIds", () => {
  const allowed = ["lumo", "lumo-lite", "lumo-max"];
  const extras = [
    {
      id: "lumo-lite-thinking",
      model: "lumo-lite",
      reasoning: "high" as const,
    },
    { id: "lumo-max-fast", model: "lumo-max", reasoning: "none" as const },
  ];

  it("lists extras after built-ins", () => {
    expect(advertisedModelIds(allowed, extras)).toEqual([
      "lumo",
      "lumo-lite",
      "lumo-max",
      "lumo-lite-thinking",
      "lumo-max-fast",
    ]);
  });

  it("maps an alias to a tier and reasoning pin", () => {
    const resolved = resolveModel(
      "lumo-lite-thinking",
      allowed,
      extras,
      "auto",
    );
    expect(resolved).toEqual({
      id: "lumo-lite-thinking",
      tier: "lumo-lite",
      reasoning: "high",
    });
  });

  it("rejects unknown names", () => {
    expect(resolveModel("gpt-4", allowed, extras, "auto")).toBeNull();
  });
});

describe("apertus-15", () => {
  const allowed = ["lumo", "lumo-lite", "lumo-max", "apertus-15"];
  const extras = effectiveExtras(allowed, [], true);

  it("maps aliases and the thinking variant", () => {
    expect(resolveModel("apertus-15", allowed, extras, "auto")).toEqual({
      id: "apertus-15",
      tier: "apertus-15",
    });
    expect(resolveModel("apertus", allowed, extras, "auto")).toEqual({
      id: "apertus-15",
      tier: "apertus-15",
    });
    expect(resolveModel("Apertus-1.5", allowed, extras, "auto")).toEqual({
      id: "apertus-15",
      tier: "apertus-15",
    });
    expect(
      resolveModel("apertus-15-thinking", allowed, extras, "auto"),
    ).toEqual({
      id: "apertus-15-thinking",
      tier: "apertus-15",
      reasoning: "high",
      pinned: true,
    });
    expect(resolveModel("apertus-thinking", allowed, extras, "auto")?.id).toBe(
      "apertus-15-thinking",
    );
  });
});
