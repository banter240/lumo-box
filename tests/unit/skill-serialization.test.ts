/**
 * Tests for src/proton/skill-serialization.ts — the decrypt-only mirror of
 * Proton's skill serialization (WebClients applications/lumo).
 *
 * The TEST plays the part of the upstream web client: it wraps a skill key
 * with a master key, derives the DEK with the same HKDF domain separation,
 * encrypts metadata and msgpack-encoded assets with the exact upstream ADs,
 * and asserts that decryptSkill() reconstructs the bundle.
 */

import { describe, it, expect } from "vitest";
import { encode as msgpackEncode } from "@msgpack/msgpack";
import stableStringify from "json-stable-stringify";
import {
  bytesToAesGcmCryptoKey,
  bytesToAesWrapKey,
  encryptString,
  encryptUint8Array,
  wrapAesKey,
} from "@lumo/crypto/index.js";
import { deriveKey } from "@proton/crypto/lib/subtle/aesGcm";
import { utf8StringToUint8Array } from "@proton/crypto/lib/utils";
import {
  decryptSkill,
  getSkillBundleRevision,
  type SkillPriv,
} from "../../src/proton/skill-serialization.js";
import type { Base64 } from "@lumo/types.js";
import type { RemoteSkill, RemoteSkillFile } from "@lumo/remote/skills.js";

// Same upstream constants as the module under test.
const SKILL_KEY_DERIVATION_SALT =
  "C/ZOK6odiQmPuRbGF794EqkrihH560JlFwBPYnAGfjo=";
const SKILL_DEK_CONTEXT = "dek.skill.lumo";

const randomBytes = (length: number) =>
  crypto.getRandomValues(new Uint8Array(length));

/** Key material the (simulated) client holds for one skill. */
interface ClientKeys {
  masterKeyBase64: string;
  skillKeyBytes: Uint8Array<ArrayBuffer>;
}

async function deriveClientDek(keys: ClientKeys) {
  const encryptKey = await deriveKey(
    keys.skillKeyBytes,
    Uint8Array.fromBase64(SKILL_KEY_DERIVATION_SALT),
    utf8StringToUint8Array(SKILL_DEK_CONTEXT),
  );
  return { type: "AesGcmCryptoKey", encryptKey };
}

/** Wrap the skill key with the master key, exactly as the web client does. */
async function wrappedSkillKeyBase64(keys: ClientKeys): Promise<Base64> {
  const masterKey = await bytesToAesWrapKey(
    Uint8Array.fromBase64(keys.masterKeyBase64),
  );
  const skillKey = await bytesToAesGcmCryptoKey(keys.skillKeyBytes, true);
  return (await wrapAesKey(skillKey, masterKey)).toBase64();
}

const PRIV: SkillPriv = {
  name: "Test Skill",
  description: "does things",
  instructions: "# My skill\nDo stuff",
  enabled: true,
  source: "builtin",
};

const SKILL_ID = "skill-123";

interface Asset {
  tag: string;
  path: string;
  mimeType: string;
  data: Uint8Array<ArrayBuffer>;
}

/** Encrypt metadata + assets and assemble the RemoteSkill like the API would return it. */
async function buildRemoteSkill(
  keys: ClientKeys,
  assets: Asset[],
): Promise<{
  remote: RemoteSkill;
  encryptedAssets: Map<string, Base64>;
}> {
  const dek = await deriveClientDek(keys);

  const encrypted = await encryptString(
    JSON.stringify(PRIV),
    dek,
    stableStringify({ app: "lumo", type: "skill", id: SKILL_ID }),
  );

  const encryptedAssets = new Map<string, Base64>();
  const files: RemoteSkillFile[] = [];
  for (const asset of assets) {
    const packed = msgpackEncode({
      path: asset.path,
      mimeType: asset.mimeType,
      data: asset.data,
    });
    encryptedAssets.set(
      asset.tag,
      await encryptUint8Array(
        packed,
        dek,
        stableStringify({
          app: "lumo",
          type: "skill-asset",
          id: asset.tag,
          skillId: SKILL_ID,
        }),
      ),
    );
    files.push({
      remoteId: `sf-${asset.tag}`,
      tag: asset.tag,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
  }

  const remote: RemoteSkill = {
    remoteId: "rs-1",
    tag: SKILL_ID,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    wrappedSkillKey: await wrappedSkillKeyBase64(keys),
    encrypted,
    files,
  };

  return { remote, encryptedAssets };
}

const makeFetchFile =
  (encryptedAssets: Map<string, Base64>, denyTags: string[] = []) =>
  async (file: RemoteSkillFile): Promise<Base64 | null> =>
    denyTags.includes(file.tag)
      ? null
      : (encryptedAssets.get(file.tag) ?? null);

describe("decryptSkill (full encrypt→decrypt round-trip)", () => {
  const scriptBytes = utf8StringToUint8Array("#!/bin/sh\necho hi\n");

  async function setup(script: Asset[]) {
    const keys: ClientKeys = {
      masterKeyBase64: randomBytes(32).toBase64(),
      skillKeyBytes: randomBytes(32),
    };
    const { remote, encryptedAssets } = await buildRemoteSkill(keys, script);
    const result = await decryptSkill(
      remote,
      keys.masterKeyBase64,
      makeFetchFile(encryptedAssets),
    );
    return { result, keys, remote, encryptedAssets };
  }

  it("decrypts a skill like the web client encrypted it", async () => {
    const { result } = await setup([
      {
        tag: "asset-1",
        path: "scripts/run.sh",
        mimeType: "text/x-shellscript",
        data: scriptBytes,
      },
    ]);
    expect(result).not.toBeNull();
    expect(result!.skillId).toBe(SKILL_ID);
    expect(result!.priv).toEqual(PRIV);
    // SKILL.md is reconstructed from metadata and comes first.
    expect(result!.files).toHaveLength(2);
    expect(result!.files[0]!.path).toBe("SKILL.md");
    expect(result!.files[0]!.data).toEqual(
      utf8StringToUint8Array(PRIV.instructions),
    );
    expect(result!.files[1]).toEqual({
      path: "scripts/run.sh",
      data: scriptBytes,
    });
    // Revision is a SHA-256 hex digest.
    expect(result!.revision).toMatch(/^[0-9a-f]{64}$/);
  });

  it("returns null for a wrong master key", async () => {
    const { remote, encryptedAssets } = await buildRemoteSkill(
      {
        masterKeyBase64: randomBytes(32).toBase64(),
        skillKeyBytes: randomBytes(32),
      },
      [],
    );
    const wrongMaster = randomBytes(32).toBase64();
    expect(
      await decryptSkill(remote, wrongMaster, makeFetchFile(encryptedAssets)),
    ).toBeNull();
  });

  it("returns null for corrupted metadata ciphertext", async () => {
    const { result, keys, remote, encryptedAssets } = await setup([]);
    expect(result).not.toBeNull();
    const mid = Math.floor(remote.encrypted.length / 2);
    const flipped = remote.encrypted[mid] === "A" ? "B" : "A";
    const corrupted =
      remote.encrypted.slice(0, mid) +
      flipped +
      remote.encrypted.slice(mid + 1);
    expect(
      await decryptSkill(
        { ...remote, encrypted: corrupted },
        keys.masterKeyBase64,
        makeFetchFile(encryptedAssets),
      ),
    ).toBeNull();
  });

  it("skips assets the server reports as deleted (fetchFile → null)", async () => {
    const keys: ClientKeys = {
      masterKeyBase64: randomBytes(32).toBase64(),
      skillKeyBytes: randomBytes(32),
    };
    const asset: Asset = {
      tag: "asset-deleted",
      path: "scripts/gone.sh",
      mimeType: "text/x-shellscript",
      data: scriptBytes,
    };
    const { remote, encryptedAssets } = await buildRemoteSkill(keys, [asset]);
    // Asset encryption context is present, but fetchFile reports deletion.
    const result = await decryptSkill(
      remote,
      keys.masterKeyBase64,
      makeFetchFile(encryptedAssets, [asset.tag]),
    );
    expect(result).not.toBeNull();
    // The skill still decrypts; only the missing asset is dropped.
    expect(result!.files).toHaveLength(1);
    expect(result!.files[0]!.path).toBe("SKILL.md");
    expect(result!.files[0]!.data).toEqual(
      utf8StringToUint8Array(PRIV.instructions),
    );
  });

  it("replaces a bundled SKILL.md asset with the metadata instructions", async () => {
    const { result } = await setup([
      {
        tag: "asset-md",
        path: "SKILL.md",
        mimeType: "text/markdown",
        data: utf8StringToUint8Array("# STALE bundled instructions"),
      },
      {
        tag: "asset-other",
        path: "data/notes.txt",
        mimeType: "text/plain",
        data: utf8StringToUint8Array("notes"),
      },
    ]);
    expect(result).not.toBeNull();
    const mdFiles = result!.files.filter((f) => f.path === "SKILL.md");
    expect(mdFiles).toHaveLength(1);
    expect(mdFiles[0]!.data).toEqual(utf8StringToUint8Array(PRIV.instructions));
    // Non-SKILL.md assets survive untouched.
    expect(result!.files.map((f) => f.path)).toEqual([
      "SKILL.md",
      "data/notes.txt",
    ]);
  });
});

describe("getSkillBundleRevision", () => {
  const bytes = (s: string) => utf8StringToUint8Array(s);
  const files = () => [
    { path: "SKILL.md", data: bytes("body") },
    { path: "scripts/run.sh", data: bytes("echo hi") },
  ];

  it("is order-independent (same files shuffled → same revision)", async () => {
    const a = await getSkillBundleRevision(files());
    const b = await getSkillBundleRevision([...files()].reverse());
    expect(a).toBe(b);
  });

  it("changes when content changes", async () => {
    const a = await getSkillBundleRevision(files());
    const b = await getSkillBundleRevision([
      { path: "SKILL.md", data: bytes("different body") },
      { path: "scripts/run.sh", data: bytes("echo hi") },
    ]);
    expect(a).not.toBe(b);
  });

  it("changes when a path changes", async () => {
    const a = await getSkillBundleRevision(files());
    const b = await getSkillBundleRevision([
      { path: "SKILL.md", data: bytes("body") },
      { path: "scripts/renamed.sh", data: bytes("echo hi") },
    ]);
    expect(a).not.toBe(b);
  });

  it("returns 64 lowercase hex chars", async () => {
    const revision = await getSkillBundleRevision(files());
    expect(revision).toMatch(/^[0-9a-f]{64}$/);
  });
});
