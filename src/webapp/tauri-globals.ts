/**
 * Assembly of the Tauri IPC globals the vendored upstream code expects.
 * One shape in one place: window.__TAURI_INTERNALS__ carries the raw
 * transport (invoke + event.listen), window.__TAURI__ mirrors it as the
 * public API surface (core.invoke / event.listen).
 */

export type TauriListener = (event: {
  event: string;
  payload?: unknown;
}) => void;

export function installTauriGlobals(
  invoke: <T = unknown>(
    cmd: string,
    args?: Record<string, unknown>,
  ) => Promise<T>,
  listen: (name: string, handler: TauriListener) => Promise<() => void>,
): void {
  window.__TAURI_INTERNALS__ = {
    invoke,
    event: { listen },
  };
  window.__TAURI__ = {
    core: { invoke },
    event: { listen },
  };
}
