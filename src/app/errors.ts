/**
 * Error → message helper (SSOT).
 *
 * The codebase spelled `error instanceof Error ? error.message : String(error)`
 * (or a per-site fallback string) in ~50 places. One helper keeps the
 * narrowing in one place and gives call sites a fallback they can name.
 */

/** Narrow an unknown thrown value to its message. `fallback` defaults to
 * `String(error)` — the classic non-Error coercion. */
export function errorMessage(error: unknown, fallback?: string): string {
  if (error instanceof Error) return error.message;
  return fallback ?? String(error);
}
