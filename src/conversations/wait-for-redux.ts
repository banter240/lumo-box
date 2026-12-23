/**
 * Poll until the Redux sagas report IndexedDB state as loaded (or a
 * timeout passes — a fresh IDB legitimately never sets the flag).
 */
import { logger } from "../app/logger.js";
import type { LumoStore } from "@lumo/redux/store.js";

export async function waitForReduxLoaded(
  store: LumoStore,
  options: {
    timeoutMs?: number;
    pollMs?: number;
    timeoutMessage?: string;
  } = {},
): Promise<void> {
  const { timeoutMs = 10_000, pollMs = 100, timeoutMessage } = options;
  const start = Date.now();

  while (Date.now() - start < timeoutMs) {
    const state = store.getState();
    if (state.initialization?.reduxLoadedFromIdb) {
      logger.debug("Redux loaded from IDB");
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }

  // Proceed anyway - fresh IDB has no data to load
  logger.warn(timeoutMessage ?? "Timeout waiting for Redux to load from IDB");
}
