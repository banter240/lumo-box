/**
 * Resolution and loading of the native addon built from
 * crates/lumo-tools-core-napi (connectors engine + privacy guard).
 */
import { createRequire } from "module";
import { join } from "path";

export const NATIVE_ADDON_FILE = "lumo-tools-core-napi.node";

export function nativeAddonPath(addonDir?: string): string {
  return join(addonDir ?? join(process.cwd(), "build", "Release"), NATIVE_ADDON_FILE);
}

/** Load the addon module. ESM-safe dynamic require (the compiled dist is
 * ESM where bare `require` is undefined). Throws when the file is missing. */
export function loadNativeAddon(addonDir?: string): Record<string, unknown> {
  const require = createRequire(import.meta.url);
  return require(nativeAddonPath(addonDir)) as Record<string, unknown>;
}
