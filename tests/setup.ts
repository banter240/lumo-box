/**
 * Vitest global setup - runs before all test files.
 *
 * Initializes config and logger so modules that depend on them
 * (most of src/) can be imported without errors.
 */

// Polyfill ES2024 Uint8Array.fromBase64/toBase64 (native in Node.js 25+)
import "../src/shims/uint8array-base64-polyfill.js";

import { initConfig } from "../src/app/config.js";
import { initLogger } from "../src/app/logger.js";

// Load config.defaults.yaml (server mode gives us all config sections)
// NOTE: the authoritative env strip lives in vitest.config.ts (parent
// process, before worker fork). This repeat is belt-and-suspenders for
// direct node-based setups; it cannot undo imports that already captured
// env at module-evaluation time.
if (!process.env.VITEST_KEEP_BOX_ENV) {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("BOX_") || key.startsWith("LUMO_")) {
      delete process.env[key];
    }
  }
}

initConfig("server");

// Silent logger - only fatal errors show up in test output
initLogger({
  level: "fatal",
  target: "stdout",
  filePath: "",
  messageContent: false,
  dumpApiPath: "",
});
