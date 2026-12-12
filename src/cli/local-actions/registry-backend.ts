/**
 * Registry-backed execution for CLI local-action blocks.
 *
 *   ```bash / ```python ...  ->  bash__run        (config.executors maps the
 *                                               language to a command)
 *   ```read                  ->  filesystem__fs_read
 *   ```create                ->  filesystem__fs_write
 *   ```edit                  ->  filesystem__fs_edit
 *
 * The CLI confirmation prompts stay — they are the human gate. The registry
 * adds the policy gate on top (so `connectors.filesystem.write: disable`
 * actually stops ```create/```edit blocks).
 */

import type { ConnectorRegistry } from "../../connectors/registry.js";
import type { CodeBlock } from "./types.js";

/** Uniform failure result when the registry refuses or errors. */
function refused<K extends string>(
  kind: K,
  message: string,
): { type: K; success: boolean; output: string; files: string[] } {
  return { type: kind, success: false, output: message, files: [] };
}

/** Human-readable error from a ConnectorError-ish rejection. */
function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return `${error.message}`;
  }
  return String(error);
}

/**
 * Execute a code block through the bash connector.
 * Non-shell languages (python, node, ...) are wrapped so the executor config
 * decides the interpreter — exactly like the old spawn() path, but gated.
 */
export async function runCodeViaRegistry(
  registry: ConnectorRegistry,
  block: CodeBlock,
): Promise<{
  type: "execution";
  success: boolean;
  output: string;
  exitCode: number | null;
}> {
  const { executors } = (await import("../../app/config.js")).getLocalActionsConfig();
  const executor = block.language ? executors[block.language] : undefined;
  if (!executor) {
    return {
      type: "execution",
      success: false,
      output: `Unsupported language: ${block.language}`,
      exitCode: null,
    };
  }
  // Wrap non-shell interpreters through the configured executor command.
  // For bash/sh the executor IS the shell, so the command runs verbatim;
  // for other languages (python, node, ...) the code is fed via a quoted
  // heredoc — the CLI already confirmed the exact content with the user,
  // and the registry's bash tool enforces roots/protected-path gating on
  // top. A literal "LUMO_EOF" line inside the code would terminate the
  // heredoc early; that marker is vanishingly rare and visible in the
  // confirm prompt.
  const [cmd, ...rest] = executor;
  const isShell = cmd === "bash" || cmd === "sh" || cmd === "zsh";
  const command = isShell
    ? block.content
    : rest.length > 0
      ? `${cmd} ${rest.join(" ")} - <<'LUMO_EOF'\n${block.content}\nLUMO_EOF`
      : `${cmd} <<'LUMO_EOF'\n${block.content}\nLUMO_EOF`;

  try {
    const value = await registry.invoke("bash", "run", { command });
    const r = value as {
      exit_code?: number | null;
      stdout?: string;
      stderr?: string;
    };
    const output = [r.stdout, r.stderr].filter(Boolean).join("\n");
    return {
      type: "execution",
      success: (r.exit_code ?? 1) === 0,
      output,
      exitCode: r.exit_code ?? null,
    };
  } catch (error) {
    return {
      type: "execution",
      success: false,
      output: errorMessage(error),
      exitCode: null,
    };
  }
}

/**
 * Read the files listed in a ```read block through filesystem__fs_read.
 */
export async function runReadViaRegistry(
  registry: ConnectorRegistry,
  block: CodeBlock,
): Promise<{
  type: "read";
  success: boolean;
  output: string;
  files: string[];
}> {
  const { FILE_PREFIX } = await import("./types.js");
  const { getLocalActionsConfig } = await import("../../app/config.js");
  const bytes = (await import("bytes")).default;
  const { fileReads } = getLocalActionsConfig();
  const maxFileSize = bytes.parse(fileReads.maxFileSize);

  const paths = block.content.split("\n").map((l) => l.trim()).filter(Boolean);
  if (paths.length === 0) {
    return refused("read", "No file paths found in read block");
  }

  const sections: string[] = [];
  const files: string[] = [];
  let allSuccess = true;

  for (const path of paths) {
    files.push(path);
    try {
      const value = await registry.invoke("filesystem", "fs_read", {
        path,
        format: "raw",
      });
      // Raw envelope (crates/lumo-tools-core filesystem.rs fs_read):
      // { path, size, start, end, binary, content: { encoding, content } }
      const r = value as {
        path?: string;
        size?: number;
        binary?: boolean;
        content?: { encoding?: string; content?: string };
      };

      // Guard: file size (local cap on top of the engine's 5 MiB ceiling —
      // keeps the read-block token budget from config).
      if (maxFileSize !== null && (r.size ?? 0) > maxFileSize) {
        allSuccess = false;
        sections.push(
          `${FILE_PREFIX} ${path}\nError: File too large (${bytes(r.size ?? 0)}). Maximum allowed size is ${fileReads.maxFileSize}.`,
        );
        continue;
      }

      // Guard: binary detection (engine's flag replaces the old local
      // 8KB null-byte heuristic — same verdict, computed at the source).
      if (r.binary) {
        allSuccess = false;
        sections.push(
          `${FILE_PREFIX} ${path}\nError: File appears to be binary. Only text files can be read.`,
        );
        continue;
      }

      const content = r.content?.content;
      if (typeof content !== "string") {
        allSuccess = false;
        sections.push(
          `${FILE_PREFIX} ${path}\nError: unexpected fs_read envelope (no text content)`,
        );
        continue;
      }
      sections.push(`${FILE_PREFIX} ${path}\n${content}`);
    } catch (error) {
      allSuccess = false;
      sections.push(`${FILE_PREFIX} ${path}\nError: ${errorMessage(error)}`);
    }
  }

  return {
    type: "read",
    success: allSuccess,
    output: sections.join("\n\n"),
    files,
  };
}

/**
 * Create a file from a ```create block through filesystem__fs_write.
 * NOTE: the registry's fs_write requires the parent directory to exist
 * (matching desktop semantics); the model is told to mkdir first via the
 * block-instructions when a create fails because of a missing directory.
 */
export async function runCreateViaRegistry(
  registry: ConnectorRegistry,
  block: CodeBlock,
): Promise<{
  type: "create";
  success: boolean;
  output: string;
  files: string[];
}> {
  const { FILE_PREFIX } = await import("./types.js");
  const lines = block.content.split("\n");
  const firstLine = lines[0] ?? "";
  if (!firstLine.startsWith(FILE_PREFIX)) {
    return refused("create", "Missing === FILE: header");
  }
  const filename = firstLine.slice(FILE_PREFIX.length).trim();
  if (!filename) {
    return refused("create", "Empty filename in === FILE: header");
  }
  const fileContent = lines.slice(1).join("\n");

  try {
    const value = await registry.invoke("filesystem", "fs_write", {
      path: filename,
      content: fileContent,
    });
    const r = value as { path?: string; created?: boolean };
    const action = r.created === false ? "overwritten" : "created";
    return {
      type: "create",
      success: true,
      output: `${r.path ?? filename}: ${action} successfully`,
      files: [r.path ?? filename],
    };
  } catch (error) {
    return {
      type: "create",
      success: false,
      output: `${filename}: ${errorMessage(error)}`,
      files: [filename],
    };
  }
}

/**
 * Apply a ```edit block through filesystem__fs_edit, one operation at a
 * time so each gets the gate's verdict (ask-policy approval happens once
 * per registry session turn — the CLI already confirmed the block itself).
 */
export async function runEditViaRegistry(
  registry: ConnectorRegistry,
  block: CodeBlock,
  parseEditOperations: (content: string) => Array<{
    filename: string;
    search: string;
    replace: string;
  }>,
): Promise<{
  type: "edit";
  success: boolean;
  output: string;
  files: string[];
}> {
  let operations;
  try {
    operations = parseEditOperations(block.content);
  } catch (err) {
    return refused(
      "edit",
      `Failed to parse edit block: ${errorMessage(err)}`,
    );
  }
  if (operations.length === 0) {
    return refused("edit", "No edit operations found in block");
  }
  const uniqueFiles = [...new Set(operations.map((op) => op.filename))];
  if (uniqueFiles.length > 1) {
    return refused(
      "edit",
      `Edit block contains multiple files (${uniqueFiles.join(",")}). Use one edit block per file.`,
    );
  }

  const results: string[] = [];
  const files: string[] = uniqueFiles;
  let allSuccess = true;

  for (const op of operations) {
    try {
      await registry.invoke("filesystem", "fs_edit", {
        path: op.filename,
        old_string: op.search,
        new_string: op.replace,
      });
      results.push(`${op.filename}: edited successfully`);
    } catch (error) {
      allSuccess = false;
      results.push(`${op.filename}: ${errorMessage(error)}`);
    }
  }

  return {
    type: "edit",
    success: allSuccess,
    output: results.join("\n"),
    files,
  };
}
