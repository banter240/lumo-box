/**
 * Conversation Store Initialization
 *
 * Sets up the Redux store with saga middleware, IndexedDB persistence,
 * and returns a ConversationStore.
 *
 * This module handles:
 * 1. IndexedDB polyfill initialization (must happen first)
 * 2. DbApi creation for local persistence
 * 3. Redux store setup with saga middleware
 * 4. Root saga startup
 * 5. Waiting for IDB data to load into Redux
 */

import createSagaMiddleware from "redux-saga";

import { logger } from "../app/logger.js";
import type { SpaceId } from "./types.js";

import { DbApi } from "@lumo/indexedDb/db.js";
import { generateSpaceKeyBase64 } from "@lumo/crypto/index.js";
import { addMasterKey } from "@lumo/redux/slices/core/credentials.js";
import { selectMasterKeysBundle } from "@lumo/redux/selectors.js";
import type { MasterKeysBundle } from "@lumo/types.js";
import {
  addSpace,
  pushSpaceRequest,
  pullSpacesSuccess,
  pullSpacesFailure,
} from "@lumo/redux/slices/core/spaces.js";
import {
  setupStore,
  type LumoSagaContext,
  type LumoStore,
} from "@lumo/redux/store.js";
import { LumoApi } from "@lumo/remote/api.js";
import { SpaceType, type Space } from "@lumo/types.js";

import { ConversationStore } from "./store.js";
import {
  pullSpacesRequest,
  locallyDeleteSpaceFromRemoteRequest,
} from "@lumo/redux/slices/core/spaces.js";
import { registerSpaceReconcile } from "./space-reconcile.js";

/** Periodic space pull: repairs spaces deleted remotely while the
 * bridge runs headless. The webapp reconciles on every app open; an
 * hour cadence matches how stale a mapping can realistically get. */
const SPACE_RECONCILE_INTERVAL_MS = 60 * 60 * 1000;

export interface StoreConfig {
  /** Session UID for API authentication (x-pm-uid header) */
  sessionUid: string;
  /** Stable user ID for database naming (userKeys[0].ID) */
  userId: string;
  masterKey: string; // Base64-encoded master key
  /** Project name for finding/creating the space */
  projectName: string;
}

export interface StoreResult {
  store: LumoStore;
  conversationStore: ConversationStore;
  dbApi: DbApi;
  spaceId: SpaceId;
  /** Tear the whole machinery down: stop the reconcile timer, cancel the
   * root saga, deregister the reconcile hook, detach from the upstream
   * fetch path. Called on account switches — a live store bound to
   * account A must never keep pushing while globalThis.fetch already
   * speaks account B. Local data survives (IndexedDB is keyed by userId,
   * so each account's archive stays its own). */
  dispose: () => void;
}

/**
 * Initialize the upstream storage system
 *
 * This sets up:
 * - IndexedDB (via indexeddbshim) for local persistence
 * - Redux store for in-memory state
 * - Saga middleware for async operations
 * - ConversationStore adapter for compatibility
 *
 * Space resolution (after remote spaces are fetched):
 * 1. Find existing space by projectName in Redux state
 * 2. Create new space with projectName if no match
 */
export async function initializeStore(
  config: StoreConfig,
): Promise<StoreResult> {
  const { sessionUid, userId, masterKey, projectName } = config;

  logger.info(
    { userId: userId.slice(0, 8) + "..." },
    "Initializing upstream storage",
  );

  // 1. Import indexeddb polyfill (must happen before DbApi)
  // This is done at module level in the polyfill file
  await import("../shims/indexeddb-polyfill.js");

  // 2. Create DbApi for IndexedDB operations (uses stable userId for db naming)
  // generationRecoveryDb needs the master keys at recovery time, which only
  // exist once the master key has been dispatched below; a lazy holder keeps
  // the closure honest without reordering the boot sequence.
  const masterKeys: { get: () => MasterKeysBundle | undefined } = {
    get: () => undefined,
  };
  const dbApi = new DbApi(userId, () => masterKeys.get());
  await dbApi.initialize();
  logger.debug("DbApi initialized");

  // 3. Create LumoApi for server communication (uses sessionUid for x-pm-uid header)
  // Note: fetch adapter is installed at Application level (app/index.ts)
  const lumoApi = new LumoApi(sessionUid);

  // 4. Create saga middleware with context
  const sagaContext: LumoSagaContext = {
    dbApi,
    lumoApi,
  };

  const sagaMiddleware = createSagaMiddleware({
    context: sagaContext,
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

  // 5. Setup Redux store
  const store = setupStore({
    sagaMiddleware,
  });

  logger.debug("Redux store created");

  // 6. Start root saga, supervised: restarting it on abnormal exit keeps
  // sync alive instead of a zombie store dropping all pushes/pulls.
  // Watchers re-arm on restart via takeEvery.
  const { rootSaga } = await import("@lumo/redux/sagas/index.js");

  let sagaDead = false; // set by dispose: crash-restarts stop, permanently
  const superviseRootSaga = (): void => {
    if (sagaDead) return;
    const task = sagaMiddleware.run(rootSaga);
    sagaTasks.add(task);
    task.toPromise().catch((error: unknown) => {
      sagaTasks.delete(task);
      if (sagaDead) return; // disposed: no zombie restarts
      logger.error(
        { error },
        "Root saga task ended with error — restarting in 5s",
      );
      setTimeout(() => superviseRootSaga(), 5000).unref?.();
    });
  };
  superviseRootSaga();
  logger.debug("Root saga started (supervised)");

  // 7. Dispatch master key to Redux (triggers initAppSaga which loads from IDB)
  // lumo-box has a single primary master key, so the bundle is trivial: the key is its
  // own primary, with no legacy envelopes.
  store.dispatch(
    addMasterKey({
      primaryMasterKeyId: `primary-${userId}`,
      primaryMasterKey: masterKey,
      masterKeys: { [`primary-${userId}`]: masterKey },
    }),
  );
  masterKeys.get = () => selectMasterKeysBundle(store.getState());

  // 8. Wait for Redux to load from IndexedDB
  // The initAppSaga (triggered by addMasterKey) handles loading from IDB
  await waitForReduxLoaded(store);

  // 9. Wait for remote spaces to be fetched (or fail/timeout)
  // This ensures we don't create a space locally if it already exists remotely
  await waitForRemoteSpaces(store);

  // 9b. Periodic space reconcile. The webapp relies on the user opening the
  // app (initAppSaga pulls spaces); a long-running bridge never re-pulls,
  // so a remotely DELETED space (e.g. user cleaned it up in the webapp)
  // keeps a stale remote-id mapping forever and every push 2501-loops
  // ("Space not found"). Re-pulling reconciles: the pull saga deletes
  // locally-missing spaces and repairs the id map; the next
  // findOrCreateSpace then re-creates the project space fresh.
  // Unref'd interval keeps the node process alive only while the store lives.
  const reconcileTimer = setInterval(() => {
    if ((store.getState() as { masterKeys?: unknown }).masterKeys) {
      store.dispatch(pullSpacesRequest());
    }
  }, SPACE_RECONCILE_INTERVAL_MS);
  reconcileTimer.unref?.();

  // Immediate reconcile on Proton 2501 ("Space not found") from the fetch
  // adapter — e.g. the user deleted the project space in the webapp.
  // remoteId → localId through the id map, then the same cascade the
  // upstream tombstone path uses; findOrCreateSpace re-creates the
  // project space fresh on the next request. (Upstream's pullSpaces only
  // deletes on server tombstones — deleting in the webapp mid-session
  // would otherwise leave a dead mapping looping 2501 forever.)
  registerSpaceReconcile((remoteSpaceId) => {
    const state = store.getState() as unknown as {
      idmap?: { remote2local?: { space?: Record<string, string> } };
    };
    const localId = state.idmap?.remote2local?.space?.[remoteSpaceId];
    if (!localId) {
      // Unknown to us: pull to at least refresh state (covers restart races).
      logger.info({ remoteSpaceId }, "2501 for unmapped space: pulling");
      store.dispatch(pullSpacesRequest());
      return;
    }
    logger.info(
      { remoteSpaceId, localId },
      "2501: deleting stale space locally",
    );
    store.dispatch(locallyDeleteSpaceFromRemoteRequest(localId));
  });

  // 10. Find or create space by projectName
  // Spaces are now decrypted in Redux state, so we can search directly
  const spaceId = findOrCreateSpace(store, projectName);

  // 11. Create adapter
  const conversationStore = new ConversationStore(store, spaceId);

  logger.info({ spaceId }, "Upstream storage initialized successfully");

  // 12. Dispose: everything the store keeps alive that must STOP when the
  // owning session dies (account switch, logout). One idempotent closure,
  // returned to the caller — never registered globally, never implicit.
  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    sagaDead = true;
    clearInterval(reconcileTimer);
    registerSpaceReconcile(undefined);
    sagaTasks.forEach((task) => task.cancel());
    sagaTasks.clear();
    logger.info({ spaceId }, "Conversation store disposed");
  };
  // Supervise every (re)started root saga so dispose reaches them all. The
  // task type is inferred; redux-saga's Task is structurally compatible.
  type SagaTask = { cancel: () => void; toPromise: () => Promise<unknown> };
  const sagaTasks = new Set<SagaTask>();

  return {
    store,
    conversationStore,
    dbApi,
    spaceId,
    dispose,
  };
}

/**
 * Wait for Redux state to be loaded from IndexedDB
 */
async function waitForReduxLoaded(
  store: LumoStore,
  timeoutMs: number = 10000,
): Promise<void> {
  const start = Date.now();

  while (Date.now() - start < timeoutMs) {
    const state = store.getState();
    if (state.initialization?.reduxLoadedFromIdb) {
      logger.debug("Redux loaded from IDB via saga");
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  logger.warn("Timeout waiting for Redux to load from IDB");
}

/**
 * Wait for remote spaces to be fetched (or fail/timeout)
 *
 * The initAppSaga triggers pullSpacesRequest after loading from IDB.
 * We need to wait for that to complete before checking if our space exists,
 * otherwise we might create a local space that conflicts with a remote one.
 * TODO: this looks like a good thing to have on a generic level
 */
async function waitForRemoteSpaces(
  store: LumoStore,
  timeoutMs: number = 15000,
): Promise<void> {
  return new Promise((resolve) => {
    const start = Date.now();

    const unsubscribe = store.subscribe(() => {
      // Check timeout
      if (Date.now() - start > timeoutMs) {
        logger.warn("Timeout waiting for remote spaces fetch");
        unsubscribe();
        resolve();
        return;
      }
    });

    // Listen for pullSpacesSuccess or pullSpacesFailure actions
    // We use a middleware-like approach by checking action types
    const checkAction = (action: { type: string }) => {
      if (action.type === pullSpacesSuccess.type) {
        logger.debug("Remote spaces fetched successfully");
        unsubscribe();
        resolve();
        return true;
      }
      if (action.type === pullSpacesFailure.type) {
        logger.debug("Remote spaces fetch failed (sync may be disabled)");
        unsubscribe();
        resolve();
        return true;
      }
      return false;
    };

    // Wrap the store's dispatch to intercept actions
    const originalDispatch = store.dispatch;
    store.dispatch = ((action: { type: string }) => {
      checkAction(action);
      return originalDispatch(action);
    }) as typeof store.dispatch;

    // Restore original dispatch after timeout
    setTimeout(() => {
      store.dispatch = originalDispatch;
      unsubscribe();
      resolve();
    }, timeoutMs);
  });
}

// Moved to ./spaces.js (shared with per-request project routing)
export { findOrCreateSpace } from "./spaces.js";
import { findOrCreateSpace } from "./spaces.js";
