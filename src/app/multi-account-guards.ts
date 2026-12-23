/**
 * Multi-account config guards (SSOT).
 *
 * Lives in its own module — NOT in config.ts — because it calls the
 * exported getMultiAccountConfig() through the module boundary, so test
 * doubles that vi.mock("../app/config.js") intercept it. That is exactly
 * the seam the routing/auth suites rely on (mutable maConfig binding).
 */
import { getMultiAccountConfig, type MultiAccountConfig } from "./config.js";

/** Multi-account config, or null while config.yaml is unreadable/mid-edit
 * (the /auth and /v1/stats hooks must keep serving with the feature "off"
 * instead of crashing). */
export function getMultiAccountConfigSafe(): MultiAccountConfig | null {
  try {
    return getMultiAccountConfig();
  } catch {
    return null;
  }
}

/** The one multi-account enablement predicate: unreadable config = off. */
export function isMultiAccountEnabled(): boolean {
  return getMultiAccountConfigSafe()?.enabled === true;
}

/** Bucket-routing mode: multi-account on AND routing === "bucket". */
export function isBucketRouting(
  config: MultiAccountConfig | null | undefined,
): boolean {
  return Boolean(config?.enabled) && config?.routing === "bucket";
}
