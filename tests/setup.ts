/**
 * Vitest global setup - runs before all test files.
 *
 * Initializes config and logger so modules that depend on them
 * (most of src/) can be imported without errors.
 */

// Polyfill ES2024 Uint8Array.fromBase64/toBase64 (native in Node.js 25+)
import "../src/shims/uint8array-base64-polyfill.js";

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setDataDir } from "../src/app/paths.js";
import {
  initConfig,
  reloadConfig,
  isUsingConfigDefaults,
} from "../src/app/config.js";
import { initLogger } from "../src/app/logger.js";

// ── Hermetic test environment ─────────────────────────────────────
// Every leak vector for a NON-repo config.yaml is neutralized here, in the
// order the loader consults them (see src/app/paths.ts getDataDir and
// src/app/config.ts loadMergedConfig):
//
// 1. dataDirOverride (highest precedence, set via setDataDir): pinned to a
//    fresh empty temp dir. Everything that resolveDataPath()s (config.yaml,
//    vault, sessions, skill-cache) lands there — nonexistent = pure defaults.
//    This also shields tests from a developer dropping a config.yaml into
//    the checkout root someday: the repo dir is never consulted again.
// 2. BOX_HOME: exported by ai-core/bin/start_ai.sh via dev-opencode.sh into
//    every descendant shell, pointing at a production slot's data dir with a
//    live config.yaml (enabled HA instruction modules, custom filesystem
//    roots). Strip it BEFORE any config code runs, belt and suspenders —
//    with (1) pinning the override it is already dead, but deleting keeps
//    the intent explicit against future precedence changes.
// 3. BOX_HOST / BOX_PORT / BOX_VAULT_KEY_FILE: per-instance env overrides
//    applied inside loadMergedConfig (host/port skew spawn-based tests, the
//    vault key file redirects auth fixtures).
const testHome = mkdtempSync(join(tmpdir(), "lumo-box-test-home-"));
setDataDir(testHome);
delete process.env.BOX_HOME;
delete process.env.BOX_HOST;
delete process.env.BOX_PORT;
delete process.env.BOX_VAULT_KEY_FILE;

// Load config.defaults.yaml (server mode gives us all config sections).
// initConfig reads defaults + (now absent) user yaml and caches the result;
// reloadConfig is NOT needed on this path — it exists for the Save flow.
initConfig("server");
// Guard for the case where some import chain evaluated config code before
// this setup ran (userConfigCache is module-level and immortal otherwise):
// force one clean re-read against the pinned testHome. Cheap (one YAML parse)
// and makes "stale cache" structurally impossible instead of relying on
// import-order luck.
reloadConfig();

// Sanity gate: if isolation failed, tests would silently validate a
// production config instead of repo defaults — fail loud and early with the
// offending data dir rather than letting dozens of unrelated suites fail
// with confusing symptom assertions (e.g. native-module-instructions).
if (!isUsingConfigDefaults()) {
  throw new Error(
    `Test config isolation failed: expected pure config.defaults.yaml, ` +
      `but a user config.yaml was loaded (data dir: ${testHome}). ` +
      `Check getDataDir() precedence in src/app/paths.ts.`,
  );
}

// Silent logger - only fatal errors show up in test output
initLogger(
  { level: "fatal", target: "stdout", filePath: "", messageContent: false },
  { consoleShim: false },
);
