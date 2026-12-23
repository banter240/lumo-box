/**
 * Node/CLI stand-in for React's useSyncExternalStore, imported by the vendored
 * upstream llm/requestCalibration.ts. The box is not a renderer: the snapshot
 * is returned as-is and nobody is notified. Wired via tsconfig path alias
 * "react" in the same way @proton/* aliases are.
 */
export function useSyncExternalStore<T>(
    _subscribe: (listener: () => void) => () => void,
    getSnapshot: () => T,
    _getServerSnapshot?: () => T,
): T {
    return getSnapshot();
}
