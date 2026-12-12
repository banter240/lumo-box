/**
 * Server-side skill sync: pull the signed-in user's skills from Proton and
 * feed them to the desktop-parity SkillCache as plaintext bundles.
 *
 * Upstream reference (gold standard, decrypted-before-sync rule):
 * - ProtonMail/WebClients applications/lumo/src/app/features/skills/
 *   skillsThunks.ts (`decryptSkillFiles` + `syncBundle`: rebuilt root SKILL.md
 *   from metadata instructions, per-file assets, revision from the manifest).
 * - ProtonLumo/lumo-desktop src-tauri/src/skills.rs (the runtime contract we
 *   feed: materialize/retain, see src/skills/skill-cache.ts).
 *
 * Key handling mirrors `themeSession()` in lumo-bridge.ts: one KeyManager per
 * sync, initialized from the live auth provider; the master-key unwrap and
 * decryption live in src/proton/skill-serialization.ts (upstream
 * skillSerialization.ts port).
 *
 * Transport note: LumoApi (vendored) speaks relative /api/... URLs through the
 * global fetch adapter installed at Application level (app/index.ts,
 * installFetchAdapter) — the same path conversation sync uses. Constructing
 * it here reuses that adapter; no second HTTP client.
 *
 * Desktop only syncs when the web app signals availability; we poll. The
 * list endpoint returns newest-first (upstream callListJson), so a bounded
 * slice + revision-equality skip keeps cycles cheap.
 */

import { logger } from "../app/logger.js";
import { LumoApi } from "@lumo/remote/api.js";
import type { RemoteSkill, RemoteSkillFile } from "@lumo/remote/skills.js";
import { KeyManager } from "../conversations/key-manager.js";
import type {
  CachedUserKey,
  CachedMasterKey,
} from "../conversations/key-manager.js";
import type { ProtonApi } from "../lumo-client/types.js";
import {
  decryptSkill,
  getSkillBundleRevision,
  type DecryptedSkill,
  type SkillBundleFile,
  type SkillPriv,
} from "../proton/skill-serialization.js";
import type { SkillCache } from "../skills/skill-cache.js";

/** Upper bound per sync cycle (endpoint default page is 100).
 * NOTE: the vendored listSkills() sends no PageSize and the endpoint does
 * not paginate server-side (desktop parity — the web client renders the
 * full list). Accounts beyond 100 skills silently truncate at the newest
 * 100 until Proton adds pagination; retain() then drops stale bundles,
 * which is the correct degradation (old skills vanish, nothing breaks). */
const MAX_SKILLS_PER_SYNC = 50;

export interface SkillSyncOptions {
  /** Proton transport for the LumoApi wrapper (lumo/v1/skills endpoints). */
  protonApi: () => ProtonApi | undefined;
  /** Session UID (x-pm-uid) for the LumoApi wrapper; without it every
   * LumoApi call throws (upstream requires the UID before any call). */
  uid?: () => string | undefined;
  keyPassword: () => string | undefined;
  cachedKeys?: () =>
    { userKeys?: CachedUserKey[]; masterKeys?: CachedMasterKey[] } | undefined;
  /** The runtime cache to materialize plaintext bundles into. */
  skillCache: SkillCache;
  /** Account scope for the cache (lumo-bridge uses "vault" when signed in). */
  account: () => string | null;
  /** Poll interval in ms — number, or a getter read at start() (default 60s; 0 disables the timer). */
  intervalMs?: number | (() => number);
}

export interface SyncedSkill {
  skillId: string;
  revision: string;
  name: string;
  description: string;
  /** Upstream enabled flag — disabled skills stay syncable but hidden. */
  enabled: boolean;
  /** Root SKILL.md body (upstream SkillPriv.instructions) for use_skill. */
  instructions: string;
  /** Bundle file paths (upstream decryptSkillFiles listing, SKILL.md first). */
  files: string[];
}

export class SkillSyncService {
  private readonly options: SkillSyncOptions;
  private timer?: NodeJS.Timeout;
  private syncing = false;
  /** Last synced revision per skill id: skip unchanged skills across polls. */
  private lastRevisions = new Map<string, string>();
  private lastInfo: SyncedSkill[] = [];

  constructor(options: SkillSyncOptions) {
    this.options = options;
  }

  start(): void {
    const raw = this.options.intervalMs ?? 60_000;
    const interval = typeof raw === "function" ? raw() : raw;
    if (interval <= 0 || this.timer) return;
    this.timer = setInterval(() => {
      void this.syncOnce();
    }, interval);
    void this.syncOnce();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** Current plaintext skill inventory (for tool advertisement). */
  listSkills(): SyncedSkill[] {
    return this.lastInfo;
  }

  /**
   * Materialize a specific skill into the cache on demand (execution path
   * for a skill whose revision the cache does not hold yet). Returns the
   * decrypted bundle or null.
   */
  async syncSkill(skillId: string): Promise<DecryptedSkill | null> {
    const account = this.options.account();
    const protonApi = this.options.protonApi();
    const keyPassword = this.options.keyPassword();
    if (!account || !protonApi || !keyPassword) return null;
    const session = await this.session(protonApi, keyPassword);
    const remote = (await session.api.listSkills()).find(
      (s) => s.tag === skillId && s.files !== undefined,
    );
    if (!remote) return null;
    return this.decryptAndMaterialize(
      session.api,
      session.masterKeyBase64,
      account,
      remote,
    );
  }

  /** One sync cycle. Concurrent calls no-op (later ones drop). */
  async syncOnce(): Promise<void> {
    const account = this.options.account();
    const protonApi = this.options.protonApi();
    const keyPassword = this.options.keyPassword();
    if (!account || !protonApi || !keyPassword) return;
    if (this.syncing) return;
    this.syncing = true;
    try {
      const session = await this.session(protonApi, keyPassword);
      const remote = await session.api.listSkills();
      const fresh: SyncedSkill[] = [];
      let skipped = 0;
      for (const skill of remote.slice(0, MAX_SKILLS_PER_SYNC)) {
        // Deleted skills convert to null (convertSkillsFromApi); their
        // bundles are dropped by retain() below.
        const decrypted = await this.decryptAndMaterialize(
          session.api,
          session.masterKeyBase64,
          account,
          skill,
        );
        if (!decrypted) continue;
        const info: SyncedSkill = {
          skillId: decrypted.skillId,
          revision: decrypted.revision,
          name: decrypted.priv.name,
          description: decrypted.priv.description,
          enabled: decrypted.priv.enabled,
          instructions: decrypted.priv.instructions,
          files: decrypted.files.map((f) => f.path),
        };
        if (this.lastRevisions.get(info.skillId) === info.revision) {
          skipped++;
        }
        fresh.push(info);
      }
      // Desktop retain() semantics: bundles not in the live set are removed
      // (covers deletes and remote disablement pruning).
      this.options.skillCache.retain(
        account,
        fresh.map((s) => ({ skillId: s.skillId })),
      );
      for (const gone of [...this.lastRevisions.keys()]) {
        if (!fresh.some((s) => s.skillId === gone)) {
          this.lastRevisions.delete(gone);
        }
      }
      this.lastInfo = fresh;
      logger.debug(
        { total: remote.length, synced: fresh.length, skipped },
        "skill-sync: cycle complete",
      );
    } catch (error) {
      logger.warn(
        { error: error instanceof Error ? error.message : error },
        "skill-sync: cycle failed",
      );
    } finally {
      this.syncing = false;
    }
  }

  /** Decrypt one remote skill and materialize it when its revision changed. */
  private async decryptAndMaterialize(
    api: LumoApi,
    masterKeyBase64: string,
    account: string,
    remote: RemoteSkill,
  ): Promise<DecryptedSkill | null> {
    const decrypted = await decryptSkill(
      remote,
      masterKeyBase64,
      (file: RemoteSkillFile) => api.getSkillFile(file.remoteId),
    );
    if (!decrypted) return null;
    if (this.lastRevisions.get(decrypted.skillId) === decrypted.revision) {
      // Already materialized at this revision; keep info fresh without I/O.
      return decrypted;
    }
    const files: SkillBundleFile[] = decrypted.files;
    // Manifest sanity (upstream getSkillBundleRevision invariants) — recompute
    // defensively: the revision identifies exactly what we materialize.
    const revision = await getSkillBundleRevision(files);
    if (revision !== decrypted.revision) {
      logger.warn(
        { skillId: decrypted.skillId },
        "skill-sync: revision drift between decrypt and materialize",
      );
    }
    await this.options.skillCache.materialize(
      account,
      { skillId: decrypted.skillId, revision },
      files.map((f) => ({
        path: f.path,
        data: Buffer.from(f.data).toString("base64"),
      })),
    );
    this.lastRevisions.set(decrypted.skillId, revision);
    return decrypted;
  }

  private async session(
    protonApi: ProtonApi,
    keyPassword: string,
  ): Promise<{ api: LumoApi; masterKeyBase64: string }> {
    const cached = this.options.cachedKeys?.();
    const keyManager = new KeyManager({
      protonApi,
      cachedUserKeys: cached?.userKeys,
      cachedMasterKeys: cached?.masterKeys,
    });
    await keyManager.initialize(keyPassword);
    const uid = this.options.uid?.();
    if (!uid) {
      throw new Error("Skill sync requires a session UID (not signed in).");
    }
    return {
      // The session UID rides every API call as x-pm-uid (upstream builds
      // LumoApi the same way — conversations init.ts parity).
      api: new LumoApi(uid),
      masterKeyBase64: keyManager.getMasterKeyBase64(),
    };
  }
}

export type { SkillPriv };
