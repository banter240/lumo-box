/**
 * Skill bundle decryption — protocol mirror of Proton's skill serialization.
 *
 * Upstream reference: ProtonMail/WebClients applications/lumo/src/app/
 *   - features/skills/skillSerialization.ts (deserializeSkill,
 *     deserializeSkillAsset, getSkillAd, getSkillAssetAd, getSkillDek)
 *   - features/skills/skillRuntime.ts (getSkillBundleRevision)
 *   - crypto/index.ts (SKILL_KEY_DERIVATION_SALT, 'dek.skill.lumo' context,
 *     deriveSkillDataEncryptionKey)
 * Verified against WebClients main as of 2026-11-30 (last-sync-commit
 * 95849e79cbba9fb86a9f9e8a91b5a31ad7a1dff8 predates skills upstream; the
 * constants below MUST match whatever client encrypted the user's skills —
 * re-check upstream on AD/HKDF format drift if decryption fails).
 *
 * Intentionally scoped as a decrypt-only mirror (upstream also serializes;
 * lumo-box never writes skills). Kept in src/proton/ — like the other
 * adapters here — instead of editing the vendored packages/lumo so a future
 * `npm run sync-upstream` can land upstream's own skill crypto (probably as
 * extensions of crypto/index.ts) without patch conflicts with this file.
 * When upstream lands in the vendored tree, this file should shrink to a
 * thin re-export.
 *
 * Divergences from upstream (documented, intentional):
 * - Input types are the vendored RemoteSkill / RemoteSkillFile
 *   (packages/lumo/src/remote/skills.ts) instead of SerializedSkill /
 *   SerializedSkillAsset; the mapping is field-for-field the same
 *   (RemoteSkill.tag == SerializedSkill.id, likewise for asset tags).
 * - unwrapAesKeyWithMasterKeys(primary, legacy, extractable) is replaced by
 *   the vendored unwrapAesKey(bytes, masterKey, true): lumo-box has a single
 *   active master key (KeyManager picks IsLatest/highest Version), no legacy
 *   rotation chain.
 */

import { decode as msgpackDecode } from "@msgpack/msgpack";
import stableStringify from "json-stable-stringify";
import {
  cryptoKeyToBase64,
  decryptString,
  decryptUint8Array,
  unwrapAesKey,
  bytesToAesWrapKey,
} from "@lumo/crypto/index.js";
import { deriveKey } from "@proton/crypto/lib/subtle/aesGcm";
import { utf8StringToUint8Array } from "@proton/crypto/lib/utils";
import { computeSHA256 } from "@proton/crypto/lib/subtle/hash";
import type { AesGcmCryptoKey } from "@lumo/crypto/types.js";
import type { Base64 } from "@lumo/types.js";
import type { RemoteSkill, RemoteSkillFile } from "@lumo/remote/skills.js";

const APP_NAME = "lumo";

// Upstream SKILL_KEY_DERIVATION_SALT / SKILL_DEK_CONTEXT
// (applications/lumo/src/app/crypto/index.ts).
const SKILL_KEY_DERIVATION_SALT =
  "C/ZOK6odiQmPuRbGF794EqkrihH560JlFwBPYnAGfjo=";
const SKILL_DEK_CONTEXT = "dek.skill.lumo";

/** Derive the skill data-encryption key from the unwrapped skill key bytes
 * (upstream deriveSkillDataEncryptionKey + getSkillDek, same HKDF domain
 * separation as spaces/search-index). */
async function deriveSkillDataEncryptionKey(
  skillKeyBytes: Uint8Array<ArrayBuffer>,
): Promise<AesGcmCryptoKey> {
  const encryptKey = await deriveKey(
    skillKeyBytes,
    Uint8Array.fromBase64(SKILL_KEY_DERIVATION_SALT),
    utf8StringToUint8Array(SKILL_DEK_CONTEXT),
  );
  return { type: "AesGcmCryptoKey", encryptKey };
}

// Warning: changing the AD makes previously stored skills unreadable.
// Byte-identical to upstream: json-stable-stringify, alphabetical keys.
function getSkillAd(skillId: string): string {
  const ad = stableStringify({ app: APP_NAME, type: "skill", id: skillId });
  if (!ad) throw new Error("Could not get AD for skill");
  return ad;
}

// Warning: changing the AD makes previously stored skill assets unreadable.
function getSkillAssetAd(assetTag: string, skillTag: string): string {
  const ad = stableStringify({
    app: APP_NAME,
    type: "skill-asset",
    id: assetTag,
    skillId: skillTag,
  });
  if (!ad) throw new Error("Could not get AD for skill asset");
  return ad;
}

/** Decrypted skill metadata (upstream SkillPriv subset we care about). */
export interface SkillPriv {
  name: string;
  description: string;
  /** Root SKILL.md body (upstream buildSkillMarkdown output). */
  instructions: string;
  enabled: boolean;
  source: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isSkillPriv = (value: unknown): value is SkillPriv =>
  isRecord(value) &&
  typeof value.name === "string" &&
  typeof value.description === "string" &&
  typeof value.instructions === "string" &&
  typeof value.enabled === "boolean" &&
  typeof value.source === "string";

/** A decrypted bundle file, ready for SkillCache.materialize. */
export interface SkillBundleFile {
  path: string;
  data: Uint8Array<ArrayBuffer>;
}

export interface DecryptedSkill {
  /** Local skill id (RemoteSkill.tag, upstream SkillPub.id). */
  skillId: string;
  /** Bundle content revision (upstream getSkillBundleRevision). */
  revision: string;
  priv: SkillPriv;
  files: SkillBundleFile[];
}

/** Unwrap the skill key with the master key and derive its DEK.
 * Upstream deserializeSkill: unwrapAesKeyWithMasterKeys(..., true) then
 * getSkillDek. `masterKeyBase64` is KeyManager.getMasterKeyBase64(). */
async function getSkillDek(
  wrappedSkillKey: Base64,
  masterKeyBase64: string,
): Promise<AesGcmCryptoKey> {
  const masterKey = await bytesToAesWrapKey(
    Uint8Array.fromBase64(masterKeyBase64),
  );
  const skillKey = await unwrapAesKey(
    Uint8Array.fromBase64(wrappedSkillKey),
    masterKey,
    true,
  );
  // Extractable unwrap (upstream passes true) so the raw bytes can feed HKDF.
  const skillKeyBase64 = await cryptoKeyToBase64(skillKey.encryptKey);
  return deriveSkillDataEncryptionKey(Uint8Array.fromBase64(skillKeyBase64));
}

/**
 * Decrypt one remote skill (metadata + every bundle file) into the plaintext
 * shape SkillCache.materialize expects. `fetchFile` supplies the encrypted
 * asset blob for a file (RemoteApi.getSkillFile(file.remoteId)).
 *
 * Mirrors upstream deserializeSkill + skillsThunks.decryptSkillFiles,
 * including the SKILL.md reconstruction rule: the root instructions from
 * the metadata replace/precede any bundled SKILL.md asset.
 */
export async function decryptSkill(
  remote: RemoteSkill,
  masterKeyBase64: string,
  fetchFile: (file: RemoteSkillFile) => Promise<Base64 | null>,
): Promise<DecryptedSkill | null> {
  let dek: AesGcmCryptoKey;
  try {
    dek = await getSkillDek(remote.wrappedSkillKey, masterKeyBase64);
  } catch (error) {
    // Upstream deserializeSkill swallows per-skill failures (warn + null):
    // one undecryptable skill must not break the whole sync.
    return null;
  }

  let priv: SkillPriv;
  try {
    const parsed: unknown = JSON.parse(
      await decryptString(remote.encrypted, dek, getSkillAd(remote.tag)),
    );
    if (!isSkillPriv(parsed)) {
      throw new Error("Deserialized object is not a SkillPriv");
    }
    priv = parsed;
  } catch {
    return null;
  }

  const files: SkillBundleFile[] = [];
  for (const file of remote.files) {
    try {
      const encrypted = await fetchFile(file);
      if (encrypted === null) continue; // deleted mid-sync: skip the asset
      const packed = await decryptUint8Array(
        encrypted,
        dek,
        getSkillAssetAd(file.tag, remote.tag),
      );
      const decoded = msgpackDecode(packed) as unknown;
      if (
        !isRecord(decoded) ||
        typeof decoded.path !== "string" ||
        !(decoded.data instanceof Uint8Array)
      ) {
        throw new Error("Deserialized object is not a SkillAssetPriv");
      }
      files.push({
        path: decoded.path,
        data: new Uint8Array(decoded.data),
      });
    } catch {
      // Upstream deserializeSkillAsset: warn + null per asset.
      return null;
    }
  }

  // Upstream skillsThunks.decryptSkillFiles: the rebuilt root SKILL.md from
  // the metadata replaces any bundled one; other files keep their paths.
  const bundleFiles: SkillBundleFile[] = [
    { path: "SKILL.md", data: utf8StringToUint8Array(priv.instructions) },
    ...files.filter((f) => f.path !== "SKILL.md"),
  ];

  return {
    skillId: remote.tag,
    revision: await getSkillBundleRevision(bundleFiles),
    priv,
    files: bundleFiles,
  };
}

/** Upstream skillRuntime.getSkillBundleRevision: SHA-256 hex of the sorted
 * [path, sha256(data)] manifest, hashed again over its JSON encoding. */
export async function getSkillBundleRevision(
  files: SkillBundleFile[],
): Promise<string> {
  const hash = async (data: Uint8Array<ArrayBuffer>) =>
    Array.from(await computeSHA256(data), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
  const ordered = [...files].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  const manifest = await Promise.all(
    ordered.map(async ({ path, data }) => [path, await hash(data)]),
  );
  return hash(new TextEncoder().encode(JSON.stringify(manifest)));
}
