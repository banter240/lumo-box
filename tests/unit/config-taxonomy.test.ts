/**
 * Verification: every leaf path of config.defaults.yaml maps to a real
 * CONFIG_CATEGORIES id via fieldCategory(). expertMisc must stay empty
 * (it only collected miscategorized strays). Also verifies every
 * FIELD_DEPENDENCIES entry points at real fields.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  fieldCategory,
  CONFIG_CATEGORIES,
  FIELD_DEPENDENCIES,
} from "../../src/app/config-editor-copy.js";
import { walkConfigFields } from "../../src/app/config-editor.js";
import { loadDefaultsYaml } from "../../src/app/config-file.js";

function leafPaths(node: unknown, prefix: string): string[] {
  const paths: string[] = [];
  for (const [key, value] of Object.entries(node as object)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      paths.push(...leafPaths(value, path));
    } else {
      paths.push(path);
    }
  }
  return paths;
}

describe("config taxonomy", () => {
  const paths = leafPaths(loadDefaultsYaml(), "");

  it("maps every field to an existing category", () => {
    const catIds = new Set(CONFIG_CATEGORIES.map((c) => c.id));
    const bad = paths.filter((p) => !catIds.has(fieldCategory(p)));
    expect(bad).toEqual([]);
  });

  it("leaves expertMisc empty", () => {
    expect(paths.filter((p) => fieldCategory(p) === "expertMisc")).toEqual([]);
  });

  it("homes the re-organized fields", () => {
    expect(fieldCategory("skills.enabled")).toBe("skillsGeneral");
    expect(fieldCategory("skills.syncIntervalSec")).toBe("skillsGeneral");
    expect(fieldCategory("server.terse.enabled")).toBe("terse");
    expect(fieldCategory("server.customTools.mode")).toBe("toolsTransport");
    expect(fieldCategory("cli.instructions.template")).toBe("cliPrompts");
    expect(fieldCategory("server.instructions.replacePatterns")).toBe(
      "promptsGeneral",
    );
    expect(fieldCategory("connectors.approvals.timeoutSec")).toBe(
      "connectorsApprovals",
    );
  });

  it("keeps dependency parent and child paths real", () => {
    for (const [child, dep] of Object.entries(FIELD_DEPENDENCIES)) {
      expect(paths, `dep child ${child}`).toContain(child);
      expect(paths, `dep parent ${dep.parent}`).toContain(dep.parent);
    }
  });

  it("renders each gate before what it hides, diagnostics last", () => {
    const fields = walkConfigFields(loadDefaultsYaml(), {});
    const byCategory = new Map<string, string[]>();
    for (const field of fields) {
      const list = byCategory.get(field.category) ?? [];
      list.push(field.path);
      byCategory.set(field.category, list);
    }
    for (const [category, paths] of byCategory) {
      const index = new Map(paths.map((p, i) => [p, i]));
      for (const [child, dep] of Object.entries(FIELD_DEPENDENCIES)) {
        if (!index.has(child) || !index.has(dep.parent)) continue;
        expect(
          index.get(dep.parent)!,
          `${category}: ${dep.parent} must precede ${child}`,
        ).toBeLessThan(index.get(child)!);
      }
    }
    const logs = byCategory.get("logsGeneral") ?? [];
    expect(logs[logs.length - 1]).toBe("log.streamDebug");
  });

  it("orders multi-account routing before the strategies it gates", () => {
    // Strategies only apply under routing: bucket, so routing must read first.
    const index = new Map(
      walkConfigFields(loadDefaultsYaml(), {}).map((f, i) => [f.path, i]),
    );
    const routing = index.get("auth.multiAccount.routing")!;
    expect(routing).toBeLessThan(
      index.get("auth.multiAccount.strategies.lite")!,
    );
    expect(routing).toBeLessThan(
      index.get("auth.multiAccount.strategies.max")!,
    );
  });
});
