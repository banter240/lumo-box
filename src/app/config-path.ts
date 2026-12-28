/**
 * Dot-path helpers on plain config objects. Shared by the config editor,
 * the transfer/import path and deployment locks.
 */

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function splitPath(path: string): string[] {
  if (
    !path ||
    path.includes("..") ||
    path.startsWith(".") ||
    path.endsWith(".")
  ) {
    throw new Error(`Invalid config path: ${path}`);
  }
  return path.split(".");
}

export function getAt(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const part of splitPath(path)) {
    if (!isPlainObject(cur) || !(part in cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

export function setAt(
  obj: Record<string, unknown>,
  path: string,
  value: unknown,
): void {
  const parts = splitPath(path);
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    const next = cur[part];
    if (!isPlainObject(next)) {
      cur[part] = {};
    }
    cur = cur[part] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]] = value;
}

export function deleteAt(obj: Record<string, unknown>, path: string): void {
  const parts = splitPath(path);
  const stack: Array<{ parent: Record<string, unknown>; key: string }> = [];
  let cur: unknown = obj;
  for (const part of parts) {
    if (!isPlainObject(cur) || !(part in cur)) return;
    stack.push({ parent: cur, key: part });
    cur = cur[part];
  }
  const leaf = stack[stack.length - 1];
  delete leaf.parent[leaf.key];
  for (let i = stack.length - 2; i >= 0; i--) {
    const { parent, key } = stack[i];
    const child = parent[key];
    if (isPlainObject(child) && Object.keys(child).length === 0) {
      delete parent[key];
    }
  }
}

/** Split a change map into the paths a predicate accepts and rejects. */
export function partitionChanges(
  changes: Record<string, unknown> | undefined,
  isSkipped: (path: string) => boolean,
): { changes: Record<string, unknown>; skipped: string[] } {
  const kept: Record<string, unknown> = {};
  const skipped: string[] = [];
  for (const [path, value] of Object.entries(changes ?? {})) {
    if (isSkipped(path)) skipped.push(path);
    else kept[path] = value;
  }
  return { changes: kept, skipped };
}
