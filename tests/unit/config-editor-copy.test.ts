/**
 * Every field in config.defaults.yaml must have real editor copy.
 * The editor falls back to "General / See config.defaults.yaml" for
 * uncovered paths, which ships dead text into the settings UI.
 */

import { describe, it, expect } from "vitest";
import yaml from "yaml";
import { readFileSync } from "fs";
import { join } from "path";
import {
  fieldCopy,
  hintFor,
  labelFor,
} from "../../src/app/config-editor-copy.js";

const PROJECT_ROOT = join(__dirname, "..", "..");
const defaults = yaml.parse(
  readFileSync(join(PROJECT_ROOT, "config.defaults.yaml"), "utf8"),
) as Record<string, unknown>;

const FALLBACK_HINT = "See config.defaults.yaml and docs/config.md.";

/** Leaf paths of the defaults tree (arrays are values, not subtrees). */
function leafPaths(node: unknown, prefix = ""): string[] {
  if (node === null || typeof node !== "object" || Array.isArray(node)) {
    return prefix ? [prefix] : [];
  }
  return Object.entries(node as Record<string, unknown>).flatMap(
    ([key, child]) => leafPaths(child, prefix ? `${prefix}.${key}` : key),
  );
}

describe("config editor copy coverage", () => {
  it("has a real label for every defaults field", () => {
    const uncovered = leafPaths(defaults).filter(
      (path) => !fieldCopy(path).label,
    );
    expect(
      uncovered,
      `fields without copy (generic label in the UI): ${uncovered.join(", ")}`,
    ).toEqual([]);
  });

  it("has a real hint for every defaults field", () => {
    const dead = leafPaths(defaults).filter(
      (path) => hintFor(path) === FALLBACK_HINT,
    );
    expect(
      dead,
      `fields shipping the fallback hint: ${dead.join(", ")}`,
    ).toEqual([]);
  });

  it("labels are not raw path fragments", () => {
    const machine = leafPaths(defaults).filter((path) => {
      const label = labelFor(path);
      return label === path || label === path.split(".").pop();
    });
    expect(
      machine,
      `labels that are just the config key: ${machine.join(", ")}`,
    ).toEqual([]);
  });
});
