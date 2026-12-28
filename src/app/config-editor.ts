/**
 * Web config editor helpers.
 * Walk defaults into form fields, apply path edits, never expose secrets.
 * Field copy lives in config-editor-copy.ts.
 */

import { isMap, type Document } from "yaml";
import { isHostOnlyPath } from "./host-only-config.js";
import {
  SECRET_PATHS,
  fieldCopy,
  fieldCategory,
  fieldOrderKey,
  humanLabel,
  choicesFor,
  FIELD_DEPENDENCIES,
  type ConfigExample,
} from "./config-editor-copy.js";

export {
  SECRET_PATHS,
  CONFIG_CATEGORIES,
  fieldCategory,
  labelFor,
  hintFor,
  moreFor,
  exampleFor,
  choicesFor,
  FIELD_DEPENDENCIES,
  type ConfigExample,
  type ConfigCategory,
  type FieldDependency,
} from "./config-editor-copy.js";

const MULTILINE_KEYS = new Set([
  "template",
  "forTools",
  "forToolsCompact",
  "forToolBounce",
  "forAnnounceBounce",
  "forLocalActions",
  "fallback",
  "forJsonFormat",
  "forToolRequired",
  "forToolNamed",
  "userAgent",
]);

export type ConfigFieldKind =
  | "boolean"
  | "number"
  | "string"
  | "multiline"
  | "json"
  | "secret"
  | "choice"
  | "stringList";

export interface ConfigField {
  path: string;
  kind: ConfigFieldKind;
  defaultValue: unknown;
  value: unknown;
  overridden: boolean;
  category: string;
  label: string;
  hint: string;
  more?: string;
  examples?: ConfigExample[];
  choices?: readonly string[];
  dependsOn?: string;
  noDefault?: boolean;
  /** Secret with an empty default: shows a Clear button so the value can be removed. */
  clearable?: boolean;
  /** Read-only here; change it in config.yaml on the host. See host-only-config.ts. */
  hostOnly?: boolean;
}

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function getAt(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const part of splitPath(path)) {
    if (!isPlainObject(cur) || !(part in cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

export function splitPath(path: string): string[] {
  if (
    !path ||
    path.includes("..") ||
    path.startsWith(".") ||
    path.endsWith(".")
  ) {
    throw new Error(`Invalid config path: ${path}`);
  }
  return path.split(".");
}

export function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

function fieldKind(
  path: string,
  defaultValue: unknown,
  copy = fieldCopy(path),
): ConfigFieldKind {
  if (copy.kind) return copy.kind;
  if (copy.choices?.length) return "choice";
  if (typeof defaultValue === "boolean") return "boolean";
  if (typeof defaultValue === "number") return "number";
  if (isStringArray(defaultValue)) return "stringList";
  if (typeof defaultValue === "string") {
    const leaf = path.split(".").pop() ?? "";
    if (MULTILINE_KEYS.has(leaf) || defaultValue.includes("\n"))
      return "multiline";
    return "string";
  }
  return "json";
}

export function walkConfigFields(
  defaults: Record<string, unknown>,
  user: Record<string, unknown>,
): ConfigField[] {
  const fields: ConfigField[] = [];

  function walk(node: unknown, prefix: string): void {
    if (isPlainObject(node)) {
      for (const [key, child] of Object.entries(node)) {
        walk(child, prefix ? `${prefix}.${key}` : key);
      }
      return;
    }
    const defaultValue = node;
    const current = getAt(user, prefix);
    const overridden =
      current !== undefined && !sameValue(current, defaultValue);
    const copy = fieldCopy(prefix);
    const kind = fieldKind(prefix, defaultValue, copy);

    const parentDependsOn = FIELD_DEPENDENCIES[prefix]?.parent;
    const noDefault = copy.noDefault ?? false;

    fields.push({
      path: prefix,
      kind,
      defaultValue: kind === "secret" ? null : defaultValue,
      value: kind === "secret" ? null : overridden ? current : defaultValue,
      overridden,
      category: fieldCategory(prefix),
      label: copy.label ?? humanLabel(prefix),
      hint: copy.hint ?? "See config.defaults.yaml and docs/config.md.",
      ...(copy.more ? { more: copy.more } : {}),
      ...(copy.examples?.length ? { examples: copy.examples } : {}),
      ...(copy.choices ? { choices: copy.choices } : {}),
      ...(parentDependsOn ? { dependsOn: parentDependsOn } : {}),
      ...(noDefault ? { noDefault: true } : {}),
      ...(kind === "secret" && defaultValue === "" ? { clearable: true } : {}),
      ...(isHostOnlyPath(prefix) ? { hostOnly: true } : {}),
    });
  }

  walk(defaults, "");
  return sortConfigFields(fields);
}

/** Paths that are diagnostics rather than settings: they sit at the end of
 * their category instead of competing with daily knobs. */
const DIAGNOSTIC_PATHS = new Set(["log.streamDebug", "log.messageContent"]);

/** Order fields of one category for the /config pane. A gate always precedes
 * what it hides: the dependency parent, or the `enabled` switch of the same
 * config block, which pulls its block's other fields under it. Siblings read
 * alphabetically by label; diagnostics (debug toggles) close the category.
 * The YAML order no longer decides anything. */
export function sortConfigFields(fields: ConfigField[]): ConfigField[] {
  const result: ConfigField[] = [];
  const byCategory = new Map<string, ConfigField[]>();
  for (const field of fields) {
    const list = byCategory.get(field.category);
    if (list) list.push(field);
    else byCategory.set(field.category, [field]);
  }
  const containerOf = (path: string) => path.slice(0, path.lastIndexOf("."));
  const leafOf = (path: string) => path.slice(path.lastIndexOf(".") + 1);

  for (const list of byCategory.values()) {
    const byPath = new Map(list.map((f) => [f.path, f]));
    const enabledGate = new Map<string, string>();
    for (const f of list) {
      if (leafOf(f.path) === "enabled")
        enabledGate.set(containerOf(f.path), f.path);
    }
    const anchorOf = (field: ConfigField): string | undefined => {
      // An explicit dependency wins over the container heuristic, so a switch
      // that is itself gated (plain-HTTP listener under TLS) still follows
      // its gate. Otherwise an `enabled` switch opens its block.
      const parent = FIELD_DEPENDENCIES[field.path]?.parent;
      if (parent && byPath.has(parent)) return parent;
      if (leafOf(field.path) === "enabled") return undefined;
      return enabledGate.get(containerOf(field.path));
    };
    const children = new Map<string, ConfigField[]>();
    const roots: ConfigField[] = [];
    for (const field of list) {
      const anchor = anchorOf(field);
      if (anchor) {
        const kids = children.get(anchor);
        if (kids) kids.push(field);
        else children.set(anchor, [field]);
      } else {
        roots.push(field);
      }
    }
    // Guard against a cycle in the dependency graph: a field that can reach
    // itself would otherwise vanish from the pane.
    const emitted = new Set<string>();
    const visit = (field: ConfigField): void => {
      if (emitted.has(field.path)) return;
      emitted.add(field.path);
      result.push(field);
      for (const child of sortSiblings(children.get(field.path) ?? []))
        visit(child);
    };
    for (const root of sortSiblings(roots)) visit(root);
    for (const field of list) visit(field);
  }

  function sortSiblings(list: ConfigField[]): ConfigField[] {
    return [...list].sort((a, b) => {
      const tailA = DIAGNOSTIC_PATHS.has(a.path) ? 1 : 0;
      const tailB = DIAGNOSTIC_PATHS.has(b.path) ? 1 : 0;
      if (tailA !== tailB) return tailA - tailB;
      const rankA = fieldOrderKey(a.path);
      const rankB = fieldOrderKey(b.path);
      if (rankA !== rankB) return rankA - rankB;
      const la = a.label.toLowerCase();
      const lb = b.label.toLowerCase();
      if (la !== lb) return la < lb ? -1 : 1;
      return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    });
  }

  return result;
}

export function redactSecrets<T>(value: T): T {
  return redactAt(value, "") as T;
}

/** Prefixes of open-record maps: arbitrary user-defined keys below these
 * are legitimate (custom tool modules, executor languages), never
 * "unknown" leftovers. */
const OPEN_RECORD_MAPS = new Set([
  "server.customTools.modules",
  "server.customTools.legacy.instructions.modules",
  "server.customTools.native.instructions.modules",
  "cli.localActions.executors",
]);

function isOpenRecordMap(path: string): boolean {
  if (OPEN_RECORD_MAPS.has(path)) return true;
  for (const open of OPEN_RECORD_MAPS) {
    if (path.startsWith(`${open}.`)) return true;
  }
  return false;
}

function plainMerge(
  base: Record<string, unknown>,
  over: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = structuredClone(base);
  for (const [key, value] of Object.entries(over)) {
    const prev = out[key];
    if (isPlainObject(prev) && isPlainObject(value)) {
      out[key] = plainMerge(prev, value);
    } else {
      out[key] = structuredClone(value);
    }
  }
  return out;
}

/** Move legacy lifted sections (server.pacing/compaction/terse/privacy,
 * webapp.connectors) to their current paths, in object form. Mirrors
 * liftServerSections/liftConnectorsSection in app/config.ts so cleanup
 * never deletes a legacy key whose values are still live. */
function liftLegacyObject(raw: Record<string, unknown>): void {
  const server = raw.server;
  if (isPlainObject(server)) {
    for (const key of ["pacing", "compaction", "terse", "privacy"]) {
      if (!isPlainObject(server[key])) continue;
      raw[key] = plainMerge(
        server[key] as Record<string, unknown>,
        isPlainObject(raw[key]) ? (raw[key] as Record<string, unknown>) : {},
      );
      delete server[key];
    }
  }
  const webapp = raw.webapp;
  if (isPlainObject(webapp) && isPlainObject(webapp.connectors)) {
    raw.connectors = plainMerge(
      webapp.connectors as Record<string, unknown>,
      isPlainObject(raw.connectors)
        ? (raw.connectors as Record<string, unknown>)
        : {},
    );
    delete webapp.connectors;
  }
}

/** Strip user-config keys that do not exist in the defaults (retired
 * keys, leftovers from old shapes). Open-record maps are preserved.
 * Returns a cleaned clone plus the removed paths. */
export function pruneUnknownConfig(
  user: Record<string, unknown>,
  defaults: Record<string, unknown>,
): { config: Record<string, unknown>; removed: string[] } {
  const config = structuredClone(user);
  liftLegacyObject(config);
  // Lift the legacy keys in the defaults too: a section whose defaults sit
  // under server: (pacing, compaction, …) is called by its lifted name in
  // the cleaned user config and would otherwise look unknown.
  const liftedDefaults = structuredClone(defaults);
  liftLegacyObject(liftedDefaults);
  const removed: string[] = [];

  function walk(
    node: Record<string, unknown>,
    defNode: unknown,
    prefix: string,
  ): void {
    for (const key of Object.keys(node)) {
      // Keys INSIDE an open-record map are user-defined: keep them all.
      if (prefix && isOpenRecordMap(prefix)) continue;
      const path = prefix ? `${prefix}.${key}` : key;
      if (!isPlainObject(defNode) || !(key in defNode)) {
        delete node[key];
        removed.push(path);
        continue;
      }
      const child = node[key];
      const defChild = (defNode as Record<string, unknown>)[key];
      if (isPlainObject(child) && isPlainObject(defChild)) {
        walk(child, defChild, path);
        if (Object.keys(child).length === 0) delete node[key];
      }
    }
  }

  walk(config, liftedDefaults, "");
  return { config, removed };
}

/** Document-level twin of pruneUnknownConfig (comment-preserving YAML
 * edit). Applies the legacy lifts and deletes unknown keys in place. */
export function cleanupConfigDocument(
  doc: Document,
  defaults: Record<string, unknown>,
): string[] {
  if (!isMap(doc.contents)) {
    doc.contents = doc.createNode({});
  }
  // Legacy lifts first, so their current paths exist before pruning.
  const js = (doc.toJS() ?? {}) as Record<string, unknown>;
  const legacyServer = isPlainObject(js.server)
    ? (js.server as Record<string, unknown>)
    : {};
  for (const key of ["pacing", "compaction", "terse", "privacy"] as const) {
    const legacy = legacyServer[key];
    if (!isPlainObject(legacy)) continue;
    const current = js[key];
    setDocValue(
      doc,
      [key],
      plainMerge(
        legacy as Record<string, unknown>,
        isPlainObject(current) ? (current as Record<string, unknown>) : {},
      ),
    );
    deletePathIfPresent(doc, ["server", key]);
  }
  const webapp = isPlainObject(js.webapp)
    ? (js.webapp as Record<string, unknown>)
    : {};
  if (isPlainObject(webapp.connectors)) {
    setDocValue(
      doc,
      ["connectors"],
      plainMerge(
        webapp.connectors as Record<string, unknown>,
        isPlainObject(js.connectors)
          ? (js.connectors as Record<string, unknown>)
          : {},
      ),
    );
    deletePathIfPresent(doc, ["webapp", "connectors"]);
  }

  const removed: string[] = [];
  function walk(prefix: string[], defNode: unknown): void {
    const node = prefix.length ? doc.getIn(prefix, true) : doc.contents;
    if (!isMap(node)) return;
    const keys = node.items
      .map((item) => String((item.key as { value?: unknown })?.value ?? ""))
      .filter(Boolean);
    for (const key of keys) {
      if (prefix.length && isOpenRecordMap(prefix.join("."))) continue;
      const path = [...prefix, key];
      const joined = path.join(".");
      if (!isPlainObject(defNode) || !(key in defNode)) {
        deletePathIfPresent(doc, path);
        removed.push(joined);
        continue;
      }
      walk(path, (defNode as Record<string, unknown>)[key]);
    }
  }
  const liftedDefaults = structuredClone(defaults);
  liftLegacyObject(liftedDefaults);
  walk([], liftedDefaults);
  return removed;
}

function setDocValue(doc: Document, parts: string[], value: unknown): void {
  ensureMapPath(doc, parts);
  doc.setIn(parts, doc.createNode(value));
}

function redactAt(value: unknown, path: string): unknown {
  if (SECRET_PATHS.has(path)) return null;
  if (Array.isArray(value))
    return value.map((item, i) => redactAt(item, `${path}.${i}`));
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    out[key] = redactAt(child, path ? `${path}.${key}` : key);
  }
  return out;
}

export function setAt(
  obj: Record<string, unknown>,
  path: string,
  value: unknown,
): void {
  const parts = splitPath(path);
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    const next = cur[part];
    if (!isPlainObject(next)) {
      cur[part] = {};
    }
    cur = cur[part] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]] = value;
}

export function deleteAt(obj: Record<string, unknown>, path: string): void {
  const parts = splitPath(path);
  const stack: Array<{ parent: Record<string, unknown>; key: string }> = [];
  let cur: unknown = obj;
  for (const part of parts) {
    if (!isPlainObject(cur) || !(part in cur)) return;
    stack.push({ parent: cur, key: part });
    cur = cur[part];
  }
  const leaf = stack[stack.length - 1];
  delete leaf.parent[leaf.key];
  for (let i = stack.length - 2; i >= 0; i--) {
    const { parent, key } = stack[i];
    const child = parent[key];
    if (isPlainObject(child) && Object.keys(child).length === 0) {
      delete parent[key];
    }
  }
}

export interface ConfigEdits {
  changes?: Record<string, unknown>;
  resets?: string[];
}

export function resetAllEdits(defaults: Record<string, unknown>): ConfigEdits {
  return {
    changes: {},
    resets: walkConfigFields(defaults, {})
      .map((field) => field.path)
      .filter((path) => !SECRET_PATHS.has(path)),
  };
}

type FieldChange =
  | { path: string; kind: "skip" }
  | { path: string; kind: "delete" }
  | { path: string; kind: "set"; value: unknown };

function planEdits(
  defaults: Record<string, unknown>,
  edits: ConfigEdits,
): {
  resets: string[];
  changes: FieldChange[];
} {
  const known = new Set(
    walkConfigFields(defaults, {}).map((field) => field.path),
  );
  const resets: string[] = [];
  for (const path of edits.resets ?? []) {
    if (!known.has(path)) throw new Error(`Unknown config path: ${path}`);
    resets.push(path);
  }
  const changes: FieldChange[] = [];
  for (const [path, raw] of Object.entries(edits.changes ?? {})) {
    if (!known.has(path)) throw new Error(`Unknown config path: ${path}`);
    if (
      SECRET_PATHS.has(path) &&
      (raw === null || raw === undefined || raw === "")
    ) {
      changes.push({ path, kind: "skip" });
      continue;
    }
    const defaultValue = getAt(defaults, path);
    const value = coerceFieldValue(path, defaultValue, raw);
    changes.push(
      sameValue(value, defaultValue)
        ? { path, kind: "delete" }
        : { path, kind: "set", value },
    );
  }
  return { resets, changes };
}

export function applyConfigEdits(
  user: Record<string, unknown>,
  defaults: Record<string, unknown>,
  edits: ConfigEdits,
): Record<string, unknown> {
  const { resets, changes } = planEdits(defaults, edits);
  const next = structuredClone(user);
  for (const path of resets) deleteAt(next, path);
  for (const change of changes) {
    if (change.kind === "skip") continue;
    if (change.kind === "delete") deleteAt(next, change.path);
    else setAt(next, change.path, change.value);
  }
  return next;
}

export function parseStringList(path: string, raw: string): string[] {
  if (path.includes(".executors.")) {
    return raw.trim().split(/\s+/).filter(Boolean);
  }
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function coerceFieldValue(
  path: string,
  defaultValue: unknown,
  raw: unknown,
): unknown {
  const kind = fieldKind(path, defaultValue);
  if (kind === "boolean") {
    if (typeof raw === "boolean") return raw;
    if (raw === "true") return true;
    if (raw === "false") return false;
    throw new Error(`${path} must be a boolean`);
  }
  if (kind === "number") {
    const n = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(n)) throw new Error(`${path} must be a number`);
    return n;
  }
  if (kind === "stringList") {
    if (Array.isArray(raw)) return raw.map((item) => String(item));
    if (typeof raw !== "string")
      throw new Error(`${path} must be a list of strings`);
    return parseStringList(path, raw);
  }
  if (kind === "choice") {
    if (typeof raw !== "string") throw new Error(`${path} must be a string`);
    const allowed = choicesFor(path) ?? [];
    if (!allowed.includes(raw))
      throw new Error(`${path} must be one of: ${allowed.join(", ")}`);
    return raw;
  }
  if (kind === "json") {
    if (typeof raw === "string") {
      try {
        return JSON.parse(raw);
      } catch {
        throw new Error(`${path} must be valid JSON`);
      }
    }
    return raw;
  }
  if (typeof raw !== "string") {
    if (typeof defaultValue === "string" && raw != null) return String(raw);
    throw new Error(`${path} must be a string`);
  }
  return raw;
}

export function applyEditsToDocument(
  doc: Document,
  defaults: Record<string, unknown>,
  edits: ConfigEdits,
): void {
  if (!isMap(doc.contents)) {
    doc.contents = doc.createNode({});
  }

  const { resets, changes } = planEdits(defaults, edits);
  for (const path of resets) deletePathIfPresent(doc, splitPath(path));
  for (const change of changes) {
    if (change.kind === "skip") continue;
    const parts = splitPath(change.path);
    if (change.kind === "delete") {
      deletePathIfPresent(doc, parts);
    } else {
      ensureMapPath(doc, parts);
      doc.setIn(parts, change.value);
    }
  }
}

function hasMapPath(doc: Document, parts: string[]): boolean {
  let node: unknown = doc.contents;
  for (const part of parts) {
    if (!isMap(node) || !node.has(part)) return false;
    node = node.get(part, true);
  }
  return true;
}

function deletePathIfPresent(doc: Document, parts: string[]): void {
  if (!hasMapPath(doc, parts)) return;
  doc.deleteIn(parts);
  pruneEmptyMaps(doc, parts.slice(0, -1));
}

function ensureMapPath(doc: Document, parts: string[]): void {
  for (let i = 0; i < parts.length - 1; i++) {
    const prefix = parts.slice(0, i + 1);
    const node = doc.getIn(prefix, true);
    if (!node || !isMap(node)) {
      doc.setIn(prefix, doc.createNode({}));
    }
  }
}

function pruneEmptyMaps(doc: Document, parts: string[]): void {
  for (let i = parts.length; i > 0; i--) {
    const prefix = parts.slice(0, i);
    const node = doc.getIn(prefix, true);
    if (!node || !isMap(node) || node.items.length > 0) return;
    doc.deleteIn(prefix);
  }
}
