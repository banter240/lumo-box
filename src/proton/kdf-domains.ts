/**
 * HKDF domain parameters for Proton-side key derivations.
 *
 * Single source of truth for the salt/context pairs lumo-box needs outside
 * the vendored upstream tree (packages/lumo keeps its own copies in
 * src/crypto/index.ts — they are deliberately not exported there so the
 * vendored file stays byte-close to upstream applications/lumo for easy
 * re-sync; see docs/upstream.md). When Proton rotates a salt, update it in
 * BOTH places: packages/lumo/src/crypto/index.ts and this file.
 *
 * Changing any of these makes previously stored data unreadable — they must
 * stay byte-identical to whatever client produced the ciphertext.
 */

/** Upstream: applications/lumo/src/app/crypto/index.ts
 * (SPACE_KEY_DERIVATION_SALT). Used to derive a space's data-encryption
 * key from its unwrapped space key. */
export const SPACE_KEY_DERIVATION_SALT =
  "Xd6V94/+5BmLAfc67xIBZcjsBPimm9/j02kHPI7Vsuc=";

/** HKDF `info` for space DEKs (upstream SPACE_DEK_CONTEXT). */
export const SPACE_DEK_CONTEXT = "dek.space.lumo";

/** Upstream: applications/lumo/src/app/crypto/index.ts
 * (SKILL_KEY_DERIVATION_SALT). Used to derive a skill's data-encryption
 * key from its unwrapped skill key. Predates skills in the vendored
 * last-sync-commit — MUST match whatever client encrypted the user's
 * skills. */
export const SKILL_KEY_DERIVATION_SALT =
  "C/ZOK6odiQmPuRbGF794EqkrihH560JlFwBPYnAGfjo=";

/** HKDF `info` for skill DEKs (upstream SKILL_DEK_CONTEXT). */
export const SKILL_DEK_CONTEXT = "dek.skill.lumo";
