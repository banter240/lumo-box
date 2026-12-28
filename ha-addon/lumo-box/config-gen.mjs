#!/usr/bin/env node
/**
 * Build the box configuration for a Home Assistant app start.
 *
 * The app exposes one option (the API key); everything else is set in the
 * box's own settings page in the sidebar. On the first start a seed config is
 * written; later starts keep the user's settings and only force the
 * deployment pins (TLS on, plain-HTTP API on 3004, no self-update, no web app,
 * no connectors). A key that is not an app option is an error, so a renamed
 * option can never fall back to a default unnoticed.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import YAML, { isMap, parseDocument } from "yaml";

/** App option -> default. Mirrors the options block of config.yaml. */
export const DEFAULTS = Object.freeze({
  apiKey: "",
});

/** Initial config, used only when no config.yaml exists yet. */
export const SEED = Object.freeze({
  auth: {
    vault: { path: "sessions/vault.enc" },
    autoRefresh: { enabled: true, intervalHours: 20, onError: true },
  },
  log: { level: "info", target: "stdout" },
  conversations: { deriveIdFromUser: true, enableSync: false },
  commands: { enabled: true, wakeword: "lumo_box" },
  server: {
    port: 3003,
    apiModelName: "lumo",
    defaultModelTier: "auto",
    reasoning: { default: "none", surfaceThinking: false },
    bodyLimit: "2mb",
    enableWebSearch: false,
    customTools: { enabled: true, prefix: "user:" },
    metrics: { enabled: false },
    pacing: { enabled: true },
  },
});

/** Deployment choices an app install owns; enforced on every start. */
export const PINNED = Object.freeze({
  updates: { enabled: false },
  webapp: { enabled: false },
  connectors: { bash: { enabled: false }, filesystem: { enabled: false } },
  server: {
    behindProxy: false,
    tls: { enabled: "on" },
    apiHttp: { enabled: true },
    apiPort: 3004,
  },
});

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Deep merge: `override` wins over `base`, objects merge key by key. */
export function mergeConfig(base, override) {
  const out = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (isPlainObject(value) && isPlainObject(out[key])) {
      out[key] = mergeConfig(out[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Translate app options into the box config object.
 * @param {Record<string, unknown>} given options from options.json
 * @param {string} vaultKeyFile absolute path of the vault key file
 * @param {Record<string, unknown> | null} existing current config.yaml, if any
 */
export function toBoxConfig(given, vaultKeyFile, existing = null) {
  for (const name of Object.keys(given)) {
    if (!Object.hasOwn(DEFAULTS, name)) {
      throw new Error(`not an app option: ${name}`);
    }
  }
  const o = { ...DEFAULTS, ...given };
  const current = isPlainObject(existing) ? existing : SEED;
  const apiKey =
    typeof o.apiKey === "string" && o.apiKey.length > 0
      ? o.apiKey
      : current?.server?.apiKey;
  if (typeof apiKey !== "string" || apiKey.length === 0) {
    throw new Error("apiKey is empty — set it in the app options");
  }

  return mergeConfig(mergeConfig(current, PINNED), {
    auth: { vault: { keyFilePath: vaultKeyFile } },
    server: { port: 3003, apiKey },
  });
}

function readOptions(file) {
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return {};
  }
  return text.trim() === "" ? {} : JSON.parse(text);
}

function readExisting(file) {
  if (!existsSync(file)) return null;
  const text = readFileSync(file, "utf8");
  if (text.trim() === "") return null;
  return YAML.parse(text);
}

/** Leaf paths and values of a plain config object. */
function leaves(value, prefix = "") {
  if (isPlainObject(value)) {
    const out = [];
    for (const [key, child] of Object.entries(value)) {
      out.push(...leaves(child, prefix ? `${prefix}.${key}` : key));
    }
    return out.length > 0 ? out : [[prefix, {}]];
  }
  return [[prefix, value]];
}

/**
 * Apply the target config to an existing YAML document in place, touching
 * only the leaves whose value differs so comments and formatting survive.
 */
export function applyToDocument(doc, config) {
  if (!isMap(doc.contents)) doc.contents = doc.createNode({});
  const current = doc.toJS() ?? {};
  for (const [path, value] of leaves(config)) {
    const parts = path.split(".");
    let cur = current;
    for (const part of parts) cur = cur?.[part];
    if (JSON.stringify(cur) !== JSON.stringify(value)) {
      doc.setIn(parts, value);
    }
  }
  return doc;
}

/** Render the config for a config.yaml that does not exist yet. */
export function renderFresh(config) {
  return YAML.stringify(config, { lineWidth: 0 });
}

/** Render the config merge for an existing config.yaml, preserving comments. */
export function renderMerged(existingText, config) {
  const doc = parseDocument(existingText);
  if (doc.errors.length > 0) {
    throw new Error(`invalid config.yaml: ${doc.errors[0].message}`);
  }
  applyToDocument(doc, config);
  return doc.toString({ lineWidth: 0 });
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    if (!flag?.startsWith("--") || argv[i + 1] === undefined) {
      throw new Error(`bad argument: ${flag ?? "(none)"}`);
    }
    out[flag.slice(2)] = argv[i + 1];
  }
  for (const need of ["options", "config", "key-file"]) {
    if (!out[need]) throw new Error(`--${need} is required`);
  }
  return out;
}

function run() {
  const args = parseArgs(process.argv.slice(2));
  const existing = readExisting(args.config);
  const config = toBoxConfig(
    readOptions(args.options),
    args["key-file"],
    existing,
  );
  const text =
    existing === null
      ? renderFresh(config)
      : renderMerged(readFileSync(args.config, "utf8"), config);
  mkdirSync(dirname(args.config), { recursive: true });
  writeFileSync(args.config, text, { mode: 0o600 });
  process.stdout.write(
    existing === null ? "Configuration written.\n" : "Configuration updated.\n",
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    run();
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : err}\n`);
    process.exit(1);
  }
}
