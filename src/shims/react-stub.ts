/**
 * Minimal react stub for the lumo-api-client mirror.
 *
 * Upstream core/desktop-tools.ts and integrations/react.ts use hooks only
 * inside UI-facing helpers the box never invokes (useDesktopManifests etc.),
 * but the imports must resolve for the mirror to typecheck. Signatures mirror
 * the real hooks loosely (updater functions supported) so upstream call sites
 * typecheck. Install real react (+ @types/react) if those codepaths ever
 * become live here.
 */
type StateSetter<T> = (value: T | ((prev: T) => T)) => void;

export function useState<T>(initial: T): [T, StateSetter<T>] {
  return [initial, () => undefined];
}

export function useEffect(_effect: unknown, _deps?: unknown): void {}

export function useMemo<T>(factory: () => T, _deps?: unknown): T {
  return factory();
}

export function useCallback<T>(fn: T, _deps?: unknown): T {
  return fn;
}

export function useRef<T>(initial: T): { current: T } {
  return { current: initial };
}
