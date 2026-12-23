import { defineConfig } from "vitest/config";
import { resolve } from "path";

const src = resolve(__dirname, "src");
const packages = resolve(__dirname, "packages");

export default defineConfig({
  resolve: {
    alias: {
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
      "@proton/shared/lib/api/helpers/apiErrorHelper": resolve(
        packages,
        "proton/src/shared/lib/api/helpers/apiErrorHelper.ts",
      ),
      "@proton/shared/lib/interfaces/Api": resolve(
        packages,
        "proton/src/shared/lib/interfaces/Api.ts",
      ),
      "@proton/shared/lib/apps/helper": resolve(
        packages,
        "proton/src/shared/lib/apps/helper.ts",
      ),
      "@proton/shared/lib/fetch/headers": resolve(
        packages,
        "proton/src/shared/lib/fetch/headers.ts",
      ),
      "@proton/lumo-usage/nativeMobileApp": resolve(
        packages,
        "proton/src/lumo-usage/nativeMobileApp.ts",
      ),
      "@proton/shared/lib/constants": resolve(
        packages,
        "proton/src/shared/lib/constants.ts",
      ),
      "@proton/shared/lib/helpers/sentry": resolve(
        packages,
        "proton/src/shared/lib/helpers/sentry.ts",
      ),
      "@proton/shared/lib/eventManager/eventManager": resolve(
        packages,
        "proton/src/shared/lib/eventManager/eventManager.ts",
      ),
      "@proton/shared/lib/interfaces/Lumo": resolve(
        packages,
        "proton/src/shared/lib/interfaces/Lumo.ts",
      ),
      "@proton/redux-shared-store-types/interface": resolve(
        packages,
        "proton/src/redux-shared-store-types/interface.ts",
      ),
      "@proton/utils/mergeUint8Arrays": resolve(
        packages,
        "proton/src/utils/mergeUint8Arrays.ts",
      ),
      // Library shims (in shims/ directory)
      react: resolve(src, "shims/react.ts"),
      ttag: resolve(src, "shims/ttag.ts"),
      "date-fns": resolve(src, "shims/date-fns.ts"),
      "react-redux": resolve(src, "shims/react-redux.ts"),
      "lodash/isNil": resolve(src, "shims/lodash-isNil.ts"),
      // keytar: in-memory stub — tests must never touch the real OS
      // keychain (host-state leaks caused cross-run test failures)
      keytar: resolve(src, "shims/keytar.ts"),
      // Match tsconfig baseUrl=./src for bare imports (e.g. 'app/config.js')
      app: resolve(src, "app"),
    },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    setupFiles: ["tests/setup-env.ts", "tests/setup.ts"],
    testTimeout: 15000,
    coverage: {
      include: ["src/**/*.ts"],
    },
  },
});
