/**
 * Config cleanup for a hand-edited config.yaml: drops keys that no longer
 * exist in config.defaults.yaml (after the legacy lifts) and leaves whose
 * value fails the config schema, so one typo in a file edited over Samba
 * cannot put the box into a boot loop. Comment-preserving; the previous
 * file is kept as config.yaml.bak when anything is removed.
 *
 * `lumo_box config clean [--config file]` runs it; the Home Assistant app
 * entrypoint runs it after config-gen on every start.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isMap, parseDocument, type Document } from "yaml";
import {
  cleanupConfigDocument,
  deletePathIfPresent,
  isOpenRecordMap,
} from "./config-editor.js";
import { getAt, isPlainObject, setAt, splitPath } from "./config-path.js";
import { parseServerUserConfig } from "./config.js";
import { getConfigPath, loadDefaultsYaml } from "./config-file.js";
import { activeDeploymentLocks } from "./deployment-locks.js";

export interface CleanResult {
  text: string;
  /** Unknown keys removed (retired options, leftovers of old shapes). */
  removed: string[];
  /** Leaves removed because their value fails the config schema. */
  invalid: string[];
  changed: boolean;
}

/** Leaf paths of a user config (scalars and arrays). An open-record map
 * expands one level: its keys are user-defined, its values still have a
 * schema shape. */
function userLeaves(node: unknown, prefix = ""): string[] {
  if (!isPlainObject(node)) return prefix ? [prefix] : [];
  if (prefix && isOpenRecordMap(prefix)) {
    return Object.keys(node).map((key) => `${prefix}.${key}`);
  }
  const out: string[] = [];
  for (const [key, child] of Object.entries(node)) {
    out.push(...userLeaves(child, prefix ? `${prefix}.${key}` : key));
  }
  return out;
}

/**
 * Validate one user leaf in isolation (the rest come from the defaults), so
 * a cross-field rule only fails when the leaf itself breaks it.
 */
function leafIsValid(path: string, value: unknown): boolean {
  const probe: Record<string, unknown> = {};
  setAt(probe, path, value);
  try {
    parseServerUserConfig(probe);
    return true;
  } catch {
    return false;
  }
}

/** A hidden deployment section is dead config: the box deletes the whole
 * section on load, so only the leaves the deployment locks stay (config-gen
 * pins them; everything else under it would be silently discarded). */
function dropUnlockedInHiddenSections(
  doc: Document,
  locks: Record<string, unknown>,
): string[] {
  const dropped: string[] = [];
  const js = (doc.toJS() ?? {}) as Record<string, unknown>;
  for (const section of activeDeploymentLocks().hiddenSections) {
    if (!isPlainObject(js[section])) continue;
    for (const leaf of userLeaves(js[section], section)) {
      if (leaf in locks) continue;
      deletePathIfPresent(doc, splitPath(leaf));
      dropped.push(leaf);
    }
  }
  return dropped;
}

export function cleanConfigText(
  text: string,
  defaults: Record<string, unknown>,
): CleanResult {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) {
    throw new Error(`Invalid YAML in config.yaml: ${doc.errors[0].message}`);
  }
  if (!isMap(doc.contents)) doc.contents = doc.createNode({}) as never;

  const removed = cleanupConfigDocument(doc, defaults);
  removed.push(
    ...dropUnlockedInHiddenSections(doc, activeDeploymentLocks().locks),
  );

  const invalid: string[] = [];
  const current = (doc.toJS() ?? {}) as Record<string, unknown>;
  for (const leaf of userLeaves(current)) {
    const value = getAt(current, leaf);
    if (value === undefined) continue;
    if (!leafIsValid(leaf, value)) {
      deletePathIfPresent(doc, splitPath(leaf));
      invalid.push(leaf);
    }
  }

  const remaining = (doc.toJS() ?? {}) as Record<string, unknown>;
  try {
    parseServerUserConfig(remaining);
  } catch (error) {
    const issues = (
      error as { issues?: Array<{ path: unknown[]; message: string }> }
    ).issues;
    if (issues && issues.length > 0) {
      const detail = issues
        .map((i) => `${i.path.join(".") || "(config)"}: ${i.message}`)
        .join("; ");
      throw new Error(
        `config.yaml is still inconsistent after cleanup: ${detail}`,
      );
    }
    throw error;
  }

  const nextText = doc.toString({ lineWidth: 0 });
  return {
    text: nextText,
    removed,
    invalid,
    changed: nextText !== text,
  };
}

export interface CleanFileResult extends CleanResult {
  path: string;
  backup: boolean;
}

/** Clean config.yaml in place; a missing or empty file is left alone. */
export function cleanConfigFile(
  path: string,
  defaults: Record<string, unknown> = loadDefaultsYaml(),
): CleanFileResult | null {
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf8");
  if (text.trim() === "") return null;
  const result = cleanConfigText(text, defaults);
  const dropped = result.removed.length > 0 || result.invalid.length > 0;
  let backup = false;
  if (result.changed && dropped) {
    writeFileSync(`${path}.bak`, text);
    backup = true;
  }
  if (result.changed) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, result.text, { mode: 0o600 });
  }
  return { ...result, path, backup };
}

/** `lumo_box config clean [--config <file>]` */
export function runConfigCleanCommand(argv: string[]): number {
  let path: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--config") path = argv[++i];
    else if (argv[i].startsWith("--config=")) path = argv[i].slice(9);
    else {
      process.stderr.write(`unknown argument: ${argv[i]}\n`);
      return 2;
    }
  }
  const target = path ?? getConfigPath();
  try {
    const result = cleanConfigFile(target);
    if (!result) {
      process.stdout.write(`No config file at ${target}.\n`);
      return 0;
    }
    if (!result.changed) {
      process.stdout.write(`${result.path}: nothing to clean.\n`);
      return 0;
    }
    const parts: string[] = [];
    if (result.removed.length > 0) {
      parts.push(`removed unknown ${result.removed.join(", ")}`);
    }
    if (result.invalid.length > 0) {
      parts.push(`removed invalid ${result.invalid.join(", ")}`);
    }
    process.stdout.write(
      `${result.path}: ${parts.join("; ")}${result.backup ? " (previous file kept as .bak)" : ""}\n`,
    );
    return 0;
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
}
