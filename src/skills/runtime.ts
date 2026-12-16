/**
 * Skill runtime singleton: the SkillSyncService + SkillCache pair backing
 * the skill tool family on the OpenAI routes.
 *
 * Ownership mirrors the bridge (lumo-bridge.ts owns its own SkillCache
 * instance for the webapp path); the API surface gets its own instance
 * so sign-out/plaintext lifetimes are managed once per mount:
 * - the cache is account-bound ("vault" while authenticated), activating
 *   lazily on first use and on refreshAuthBindings() like the bridge's
 *   skillAccount();
 * - the sync service pulls only when the skills config enables it and a
 *   signed-in session exists (its own guards), started/stopped by the
 *   server lifecycle.
 *
 * Plain-plaintext invariant (skill-cache.ts upstream notes): both the
 * cache activation and the sync service drop to inert when unauthenticated;
 * no plaintext file survives a sign-out.
 */

import { getSkillsConfig } from "../app/config.js";
import { logger } from "../app/logger.js";
import { resolveDataPath } from "../app/paths.js";
import { SkillCache } from "./skill-cache.js";
import { SkillSyncService } from "./skill-sync.js";
import type {
  CachedUserKey,
  CachedMasterKey,
} from "../conversations/key-manager.js";
import type { ProtonApi } from "../lumo-client/types.js";

interface SkillRuntimeDeps {
  isAuthenticated: () => boolean;
  protonApi: () => ProtonApi | undefined;
  /** Session UID (x-pm-uid) for the LumoApi wrapper in the sync service. */
  uid?: () => string | undefined;
  keyPassword: () => string | undefined;
  cachedKeys?: () =>
    { userKeys?: CachedUserKey[]; masterKeys?: CachedMasterKey[] } | undefined;
  /** Connector registry accessor for skill script execution. */
  registry?: () =>
    import("../connectors/registry.js").ConnectorRegistry | undefined;
  /** Active multi-account id (skill-cache scope). Optional and undefined
   * when multi-account is disabled: accountFor() then returns the exact
   * legacy "vault" scope, keeping disabled-server behavior identical. */
  activeAccountId?: () => string | undefined;
}

const accountFor = (deps: SkillRuntimeDeps): string | null => {
  if (!deps.isAuthenticated()) return null;
  // Multi-account: scope plaintext skill bundles per account so they
  // never cross account boundaries. Disabled servers keep the exact
  // legacy scope string ("vault") — byte-identical behavior.
  return deps.activeAccountId?.() ?? "vault";
};

let currentDeps: SkillRuntimeDeps | undefined;

/** SSOT account scope for every skill consumer (cache, sync, loop executor).
 * Mirrors the runtime's own auth binding: "vault" while the session is
 * alive — including mock mode, where isAuthenticated() is stubbed true. */
export const SKILL_ACCOUNT = (): string | null =>
  currentDeps ? accountFor(currentDeps) : null;

export interface SkillRuntime {
  cache: SkillCache;
  sync: SkillSyncService;
  /** Auth scope shared by all skill consumers ("vault" while signed in,
   * null otherwise — mock mode counts as signed in). */
  account: () => string | null;
  /** Connector registry accessor (policy/approval-gated execution). */
  registry: () =>
    import("../connectors/registry.js").ConnectorRegistry | undefined;
  /** Re-read auth bindings (called from refreshAuthBindings()). */
  refresh(deps: SkillRuntimeDeps): void;
  start(): void;
  stop(): void;
}

let runtime: SkillRuntime | undefined;

/** Build (idempotently) the shared skill runtime for the API surface. */
export function getSkillRuntime(deps: SkillRuntimeDeps): SkillRuntime {
  if (runtime) return runtime;
  currentDeps = deps;
  const cache = new SkillCache(resolveDataPath("skill-cache"));
  const sync = new SkillSyncService({
    skillCache: cache,
    account: () => accountFor(deps),
    protonApi: deps.protonApi,
    uid: deps.uid,
    keyPassword: deps.keyPassword,
    cachedKeys: deps.cachedKeys,
    intervalMs: () => {
      const config = getSkillsConfig();
      return config.enabled ? config.syncIntervalSec * 1_000 : 0;
    },
  });
  runtime = {
    cache,
    sync,
    account: SKILL_ACCOUNT,
    registry: () => deps.registry?.(),
    refresh(next: SkillRuntimeDeps) {
      currentDeps = next;
      // Same identity lane as the bridge: activate binds/clears plaintext
      // lifetimes on auth transitions.
      cache.activate(accountFor(next));
    },
    start() {
      if (!getSkillsConfig().enabled) {
        logger.debug("skill runtime: disabled (skills.enabled: false)");
        return;
      }
      cache.activate(accountFor(deps));
      sync.start();
    },
    stop() {
      sync.stop();
      cache.activate(null);
    },
  };
  return runtime;
}

/** Test seam: drop the singleton. */
export function resetSkillRuntime(): void {
  runtime?.stop();
  runtime = undefined;
}
