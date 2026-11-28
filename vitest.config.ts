import { defineConfig } from "vitest/config";
import { resolve } from "path";

// Tests must run on config.defaults.yaml, never on a production slot.
// Interactive shells here export BOX_HOME/BOX_PORT/etc. pointing at a
// running lumo-box instance (often mode: legacy), which leaks into
// initConfig and flips native-mode tests red for the wrong reason.
// Strip the slot env in the parent process BEFORE workers fork and
// before any module import captures it. Opt back in with
// VITEST_KEEP_BOX_ENV=1 when deliberately testing env overrides.
if (!process.env.VITEST_KEEP_BOX_ENV) {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("BOX_") || key.startsWith("LUMO_")) {
      delete process.env[key];
    }
  }
}

const src = resolve(__dirname, "src");
const packages = resolve(__dirname, "packages");

export default defineConfig({
  resolve: {
    alias: {
      // Specific prefixes BEFORE broad "@lumo" (vite matches first hit)
      "@lumo/lib/lumo-api-client": resolve(packages, "lumo-api-client"),
      "@proton/lumo-api-client": resolve(packages, "lumo-api-client"),
      "@protontech/crypto/subtle/aesGcm.ts": resolve(
        packages,
        "proton/src/crypto/lib/subtle/aesGcm.ts",
      ),
      "@protontech/crypto/subtle/hash.ts": resolve(
        packages,
        "proton/src/crypto/lib/subtle/hash.ts",
      ),
      "@protontech/crypto/utils": resolve(
        packages,
        "proton/src/crypto/lib/utils.ts",
      ),
      "@protontech/crypto": resolve(packages, "proton/src/crypto/index.ts"),
      "@proton/shared/lib/interfaces/Api": resolve(
        src,
        "shims/proton-shared-api.ts",
      ),
      "@proton/shared/lib/api/helpers/apiErrorHelper": resolve(
        src,
        "shims/proton-shared-api-error-helper.ts",
      ),
      react: resolve(src, "shims/react-stub.ts"),
      // @lumo/* - maps to lumo package
      "@lumo": resolve(packages, "lumo/src"),
      "@lumo-webview/src": resolve(packages, "lumo-webview/src"),
      "@tauri-apps/plugin-log": resolve(src, "webapp/log-plugin.ts"),
      // @proton/* deep paths - map to proton, wildcards work with object syntax
      "@proton/crypto/lib/subtle/aesGcm": resolve(
        packages,
        "proton/src/crypto/lib/subtle/aesGcm.ts",
      ),
      "@proton/crypto/lib/subtle/hash": resolve(
        packages,
        "proton/src/crypto/lib/subtle/hash.ts",
      ),
      "@proton/crypto/lib/utils": resolve(
        packages,
        "proton/src/crypto/lib/utils.ts",
      ),
      "@proton/crypto/lib": resolve(packages, "proton/src/crypto/index.ts"),
      "@proton/crypto": resolve(packages, "proton/src/crypto/index.ts"),
      "@proton/shared/lib/apps/helper": resolve(
        packages,
        "proton/src/shared/lib/apps/helper.ts",
      ),
      "@proton/shared/lib/fetch/headers": resolve(
        packages,
        "proton/src/shared/lib/fetch/headers.ts",
      ),
      "@proton/utils/mergeUint8Arrays": resolve(
        packages,
        "proton/src/utils/mergeUint8Arrays.ts",
      ),
      // Library shims (in shims/ directory)
      "lodash/isNil": resolve(src, "shims/lodash-isNil.ts"),
      // Match tsconfig baseUrl=./src for bare imports (e.g. 'app/config.js')
      app: resolve(src, "app"),
    },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    setupFiles: ["tests/setup.ts"],
    testTimeout: 15000,
    coverage: {
      include: ["src/**/*.ts"],
    },
  },
});
