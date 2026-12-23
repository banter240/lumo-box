/**
 * Mock Store Initialization
 *
 * Initializes ConversationStore with fake-indexeddb for:
 * - Mock mode (manual testing without auth)
 * - Unit tests (automated testing)
 *
 * IMPORTANT: This module imports fake-indexeddb/auto which polyfills
 * IndexedDB globals. It must be imported BEFORE any code that uses IndexedDB.
 */

// Polyfill IndexedDB globals BEFORE any other imports
import "fake-indexeddb/auto";

import { logger } from "../app/logger.js";
import { ConversationStore } from "../conversations/store.js";
import {
  bootstrapConversationStack,
  stopConversationStack,
} from "../conversations/bootstrap.js";

import { DbApi } from "@lumo/indexedDb/db.js";
import { LumoApi } from "@lumo/remote/api.js";
import { generateSpaceKeyBase64 } from "@lumo/crypto/index.js";
import type { LumoStore } from "@lumo/redux/store.js";
import { addSpace } from "@lumo/redux/slices/core/spaces.js";
import { SpaceType, type Space } from "@lumo/types.js";

export interface MockStoreOptions {
  /** Unique user ID for IDB database naming (default: mock-user-{timestamp}) */
  userId?: string;
  /** Space ID for conversations (default: mock-space-id) */
  spaceId?: string;
}

export interface MockStoreResult {
  store: LumoStore;
  conversationStore: ConversationStore;
  dbApi: DbApi;
  cleanup: () => Promise<void>;
}

/**
 * Initialize ConversationStore with fake-indexeddb.
 *
 * Creates a fully functional Redux + IndexedDB store without
 * requiring authentication. Sagas run but API calls fail gracefully.
 */
export async function initializeMockStore(
  options: MockStoreOptions = {},
): Promise<MockStoreResult> {
  const { userId = "mock-user-" + Date.now(), spaceId = "mock-space-id" } =
    options;

  logger.debug(
    { userId, spaceId },
    "Initializing mock store with fake-indexeddb",
  );

  // Create DbApi (uses fake-indexeddb via globals)
  const dbApi = new DbApi(userId);
  await dbApi.initialize();

  // Create LumoApi (won't make real API calls - sagas handle errors gracefully)
  const lumoApi = new LumoApi("mock-session-uid");

  // Use a valid 32-byte key for AES-256
  const mockMasterKey = Buffer.from(
    "mock-master-key-32bytes!12345678",
  ).toString("base64");
  const { store, tasks } = await bootstrapConversationStack({
    dbApi,
    lumoApi,
    masterKeyId: "mock-primary",
    masterKey: mockMasterKey,
    waitOptions: {
      timeoutMs: 3000,
      pollMs: 50,
      timeoutMessage: "Redux IDB load timeout (fresh database)",
    },
  });

  // Create space with spaceKey (enables encryption in sagas)
  const now = new Date().toISOString();
  const mockSpace: Space = {
    id: spaceId,
    spaceType: SpaceType.Default,
    createdAt: now,
    updatedAt: now,
    spaceKey: generateSpaceKeyBase64(),
    isProject: false,
  };
  store.dispatch(addSpace(mockSpace));

  // Create ConversationStore adapter
  const conversationStore = new ConversationStore(store, spaceId);

  // Cleanup function to cancel sagas
  const cleanup = async () => {
    const running = [...tasks];
    stopConversationStack(tasks);
    await Promise.all(running.map((t) => t.toPromise().catch(() => {})));
  };

  logger.info(
    { userId: userId.slice(0, 20) + "...", spaceId },
    "Mock store initialized",
  );

  return { store, conversationStore, dbApi, cleanup };
}
