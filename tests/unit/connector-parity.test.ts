/**
 * Connector parity: our filesystem/bash tool texts are ported verbatim from
 * the desktop Rust sources. These strings ARE the wire contract the Lumo
 * model was trained on — silent drift changes model behavior.
 *
 * Two layers:
 *   1. Always-on: our crate (crates/lumo-tools-core, in git) must ship the
 *      exact fragments — this runs in CI everywhere.
 *   2. Optional: when the pinned reference clone (dev/workspace/filebox)
 *      is present, upstream must still contain the same fragments —
 *      early warning that a refresh would need attention. Skips silently
 *      otherwise (fresh machines without filebox).
 */

import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "fs";
import { join } from "path";

const OUR_CRATE = join(
  __dirname,
  "..",
  "..",
  "crates",
  "lumo-tools-core",
  "src",
  "connectors",
);

const DESKTOP_REF = join(
  __dirname,
  "..",
  "..",
  "dev",
  "workspace",
  "filebox",
  "lumo-desktop",
  "src-tauri",
  "src",
  "tools",
  "connectors",
);

const refAvailable = existsSync(join(DESKTOP_REF, "bash.rs"));

/**
 * Each entry: a fragment our TS connector ships. The match key pins where
 * it must live upstream so a copy between files is caught too.
 */
const BASH_FRAGMENTS: Array<[file: string, needle: string]> = [
  ["bash.rs", "Run a shell command on this device."],
  [
    "bash.rs",
    "Use `workdir` to choose a starting directory under an allowed root; defaults to the first allowed root.",
  ],
  ["bash.rs", "Returns exit code, stdout, and stderr."],
  ["bash.rs", "Commands may only run with a working directory under:"],
  [
    "bash.rs",
    "Configure allowed folders under Filesystem before enabling shell commands.",
  ],
];

const FILESYSTEM_FRAGMENTS: Array<[file: string, needle: string]> = [
  ["filesystem.rs", "Search for files by name pattern or content."],
  [
    "filesystem.rs",
    "Use `root` to limit the search to a subdirectory of one allowed root.",
  ],
  [
    "filesystem.rs",
    "Open and read a local file on the user's computer, including files found by fs_search.",
  ],
  [
    "filesystem.rs",
    "Supports text, code, PDF, documents, CSV, spreadsheets and images, up to 5 MiB per file.",
  ],
  [
    "filesystem.rs",
    "Local files do not need to be uploaded to the chat first.",
  ],
  [
    "filesystem.rs",
    "The `path` must be absolute under one of these roots, or relative to the first allowed root.",
  ],
  [
    "filesystem.rs",
    "Create or overwrite a text file under an allowed directory.",
  ],
  [
    "filesystem.rs",
    "Existing files are replaced entirely. Parent directories must already exist.",
  ],
  ["filesystem.rs", "Edit a text file by replacing strings."],
  [
    "filesystem.rs",
    "Fails if `old_string` is not found unless `replace_all` is true and every occurrence is replaced.",
  ],
  ["filesystem.rs", "No allowed directories are configured yet."],
];

describe("connector text parity — our crate", () => {
  const read = (file: string): string =>
    readFileSync(join(OUR_CRATE, file), "utf8");

  it("bash descriptions match the pinned rust source", () => {
    for (const [file, needle] of BASH_FRAGMENTS) {
      expect(
        read(file).includes(needle),
        `${file} no longer contains: ${needle}`,
      ).toBe(true);
    }
  });

  it("filesystem descriptions match the pinned rust source", () => {
    for (const [file, needle] of FILESYSTEM_FRAGMENTS) {
      expect(
        read(file).includes(needle),
        `${file} no longer contains: ${needle}`,
      ).toBe(true);
    }
  });
});

describe.skipIf(!refAvailable)(
  "connector text parity — upstream reference",
  () => {
    const read = (file: string): string =>
      readFileSync(join(DESKTOP_REF, file), "utf8");

    it("bash fragments still exist upstream", () => {
      for (const [file, needle] of BASH_FRAGMENTS) {
        expect(
          read(file).includes(needle),
          `upstream ${file} was reworded: ${needle}`,
        ).toBe(true);
      }
    });

    it("filesystem fragments still exist upstream", () => {
      for (const [file, needle] of FILESYSTEM_FRAGMENTS) {
        expect(
          read(file).includes(needle),
          `upstream ${file} was reworded: ${needle}`,
        ).toBe(true);
      }
    });
  },
);
