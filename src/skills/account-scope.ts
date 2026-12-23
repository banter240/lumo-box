/**
 * Skill cache account scope (SSOT): the one tri-state policy shared by the
 * bridge's SkillCache and the API skill runtime.
 *
 * - signed out → null (plaintext never survives a sign-out);
 * - signed in, multi-account off → the legacy "vault" scope (byte-identical
 *   single-account behavior, including mock mode where isAuthenticated() is
 *   stubbed true);
 * - signed in, multi-account on → the active account id so plaintext skill
 *   bundles never cross account boundaries.
 */

/** Legacy scope id used while authenticated on single-account servers. */
export const VAULT_SKILL_SCOPE = "vault";

export function skillAccountScope(
  isAuthenticated: () => boolean,
  activeAccountId?: () => string | undefined,
): string | null {
  if (!isAuthenticated()) return null;
  return activeAccountId?.() ?? VAULT_SKILL_SCOPE;
}
