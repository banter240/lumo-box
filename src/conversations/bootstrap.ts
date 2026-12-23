/**
 * Shared Redux + saga + IndexedDB bootstrap used by the production
 * conversation store (init.ts) and the mock store (mock-store.ts).
 */

import createSagaMiddleware from "redux-saga";

import { logger } from "../app/logger.js";
import { addMasterKey } from "@lumo/redux/slices/core/credentials.js";
import { setupStore, type LumoStore } from "@lumo/redux/store.js";
import type { DbApi } from "@lumo/indexedDb/db.js";
import type { LumoApi } from "@lumo/remote/api.js";
import { waitForReduxLoaded } from "./wait-for-redux.js";

export interface SagaTaskLike {
  cancel: () => void;
  toPromise: () => Promise<unknown>;
}

export interface BootstrapOptions {
  dbApi: DbApi;
  lumoApi: LumoApi;
  masterKeyId: string;
  masterKey: string;
  /** Restart the root saga on abnormal exit (production). The mock store
   * runs the saga once and owns the task directly. */
  supervise?: boolean;
  /** Called after the master key dispatch, when the store's master-key
   * bundle is readable. */
  onMasterKeyDispatched?: (store: LumoStore) => void;
  waitOptions?: Parameters<typeof waitForReduxLoaded>[1];
}

export interface ConversationStack {
  store: LumoStore;
  tasks: Set<SagaTaskLike>;
}

/**
 * Create the Redux store with saga middleware, start the root saga,
 * dispatch the master key and wait for the IndexedDB load to finish.
 */
export async function bootstrapConversationStack(
  opts: BootstrapOptions,
): Promise<ConversationStack> {
  const { dbApi, lumoApi, masterKeyId, masterKey } = opts;
  const sagaMiddleware = createSagaMiddleware({
    context: { dbApi, lumoApi },
    // Saga errors must never kill the process: without onError,
    // redux-saga's default lets the error surface as an unhandled
    // rejection, which src/box.ts routes into handleFatalError →
    // process.exit(1).
    onError: (error, { sagaStack }) => {
      logger.error(
        { error, sagaStack: String(sagaStack).slice(0, 2000) },
        "Root saga crashed — logging and continuing (bridge must survive)",
      );
    },
  });

  const store = setupStore({ sagaMiddleware });
  logger.debug("Redux store created");

  const tasks = new Set<SagaTaskLike>();
  let sagaDead = false;
  // Lazy: the sagas must load after the IndexedDB polyfill is installed.
  const { rootSaga } = await import("@lumo/redux/sagas/index.js");
  const runRootSaga = (): void => {
    if (sagaDead) return;
    const task = sagaMiddleware.run(rootSaga);
    tasks.add(task);
    task.toPromise().catch((error: unknown) => {
      tasks.delete(task);
      if (sagaDead) return; // disposed: no zombie restarts
      if (!opts.supervise) return;
      logger.error(
        { error },
        "Root saga task ended with error — restarting in 5s",
      );
      setTimeout(runRootSaga, 5000).unref?.();
    });
  };
  runRootSaga();
  logger.debug("Root saga started");

  // Dispatch master key to Redux (triggers initAppSaga which loads from IDB)
  store.dispatch(
    addMasterKey({
      primaryMasterKeyId: masterKeyId,
      primaryMasterKey: masterKey,
      masterKeys: { [masterKeyId]: masterKey },
    }),
  );
  opts.onMasterKeyDispatched?.(store);

  // Wait for Redux to load from IndexedDB
  await waitForReduxLoaded(store, opts.waitOptions);

  return { store, tasks };
}

/** Stop every supervised saga task (dispose / cleanup path). */
export function stopConversationStack(tasks: Set<SagaTaskLike>): void {
  tasks.forEach((task) => task.cancel());
  tasks.clear();
}
