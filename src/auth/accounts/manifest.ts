/**
 * Accounts manifest — typed read/write of accounts.json.
 *
 * Plaintext JSON, contains NO secrets: ids, labels, timestamps only.
 * Written atomically (temp file + rename) so a crash never leaves a
 * half-written manifest behind.
 */

import {
  existsSync,
  readFileSync,
  writeFileSync,
  renameSync,
  mkdirSync,
} from "fs";
import { dirname } from "path";
import { logger } from "../../app/logger.js";
import type { AuthMethod } from "../types.js";

export interface AccountMeta {
  id: string;
  label: string;
  userId: string;
  method: AuthMethod;
  createdAt: string;
  lastRefreshAt: string;
  lastRefreshFailure?: string;
  /** User-declared Proton plan ("free"|"basic"|"plus"|"ultra"). Powers the
   * percent denominator in the quota UI before the ledger's learned
   * high-water mark has seen a reset. Pure metadata — never auth-relevant. */
  plan?: "free" | "basic" | "plus" | "ultra" | "visionary";
}

export interface AccountsManifest {
  version: 1;
  activeId: string | null;
  accounts: AccountMeta[];
}

export const MANIFEST_VERSION = 1;

export function emptyManifest(): AccountsManifest {
  return { version: MANIFEST_VERSION, activeId: null, accounts: [] };
}

/**
 * Read the manifest. Returns null when the file does not exist so
 * callers can distinguish "fresh install" from corruption.
 */
export function readManifest(manifestPath: string): AccountsManifest | null {
  if (!existsSync(manifestPath)) return null;
  const raw = JSON.parse(
    readFileSync(manifestPath, "utf8"),
  ) as AccountsManifest;
  if (raw.version !== MANIFEST_VERSION) {
    throw new Error(`Unsupported accounts manifest version: ${raw.version}`);
  }
  return raw;
}

/**
 * Atomic manifest write: temp file + rename. The manifest is written
 * LAST during migrations on purpose — its presence is the "migration
 * done" marker.
 */
export function writeManifest(
  manifestPath: string,
  manifest: AccountsManifest,
): void {
  const dir = dirname(manifestPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const tempPath = `${manifestPath}.tmp`;
  writeFileSync(tempPath, JSON.stringify(manifest, null, 2), { mode: 0o600 });
  renameSync(tempPath, manifestPath);
  logger.debug(
    { manifestPath, accounts: manifest.accounts.length },
    "Accounts manifest written",
  );
}
