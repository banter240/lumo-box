/**
 * Regression tests for the IndexedDB transaction healing added after the
 * slot-3020 production crash:
 *
 *   TransactionInactiveError: update message failed — a push saga used a
 *   shared tx that indexeddbshim had already auto-committed during the
 *   2501 space-deletion cascade; the error escaped the saga, became an
 *   unhandled rejection (box.ts handleFatalError) and killed the process.
 *
 * StoreOperations must (a) swap shim-flagged dead transactions for fresh
 * ones and (b) retry add/update on a fresh tx when TransactionInactiveError
 * slips through (browsers / fake-indexeddb expose no shim flags).
 */

import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, afterEach } from "vitest";

import {
  DbApi,
  MESSAGE_STORE,
  SPACE_STORE,
} from "@lumo/indexedDb/db.js";
import { getIndexedDB } from "@lumo/indexedDb/util.js";
import type {
  SerializedConversation,
  SerializedMessage,
  SerializedSpace,
} from "@lumo/types.js";

let dbApi: DbApi;
let dbName = "";

beforeEach(async () => {
  const userId = `tx-heal-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  dbApi = new DbApi(userId);
  await dbApi.initialize();
  dbName = (await (dbApi as unknown as { db: Promise<IDBDatabase> }).db).name;
});

afterEach(async () => {
  await new Promise<void>((resolve) => {
    const req = getIndexedDB().deleteDatabase(dbName);
    req.onsuccess = () => resolve();
    req.onerror = () => resolve();
    req.onblocked = () => resolve();
  });
});

async function seed(): Promise<{
  space: SerializedSpace;
  message: SerializedMessage;
}> {
  const space = {
    id: "space-1",
    name: "test-space",
    createdAt: "2026-12-11T00:00:00.000Z",
    updatedAt: "2026-12-11T00:00:00.000Z",
  } as unknown as SerializedSpace;
  const conversation = {
    id: "conv-1",
    spaceId: "space-1",
    title: "Test",
    createdAt: "2026-12-11T00:00:00.000Z",
    updatedAt: "2026-12-11T00:00:00.000Z",
  } as unknown as SerializedConversation;
  const message = {
    id: "msg-1",
    conversationId: "conv-1",
    role: "user",
    content: "hello",
    createdAt: "2026-12-11T00:00:00.000Z",
    status: "succeeded",
  } as unknown as SerializedMessage;

  await dbApi.addSpace(space, { dirty: false });
  await dbApi.addConversation(conversation, { dirty: false });
  await dbApi.addMessage(message, { dirty: false });
  return { space, message };
}

/** A dead shared tx, as indexeddbshim leaves it after an auto-commit: the
 * engine-level flags say inactive/committed, and any store request throws
 * TransactionInactiveError. Covers both healing mechanisms in one object:
 * the flag check (healTx) and the error-driven retry (fallback engines). */
function deadTx(): IDBTransaction {
  const boom = () => {
    const e = new Error(
      "A request was placed against a transaction which is currently not active, or which is finished",
    );
    e.name = "TransactionInactiveError";
    throw e;
  };
  return {
    __active: false,
    __handlerActive: false,
    __committed: true,
    objectStore: boom,
  } as unknown as IDBTransaction;
}

/** Same, but without shim flags — models browsers / fake-indexeddb, where
 * only the thrown TransactionInactiveError reveals the dead tx. */
function deadTxNoFlags(): IDBTransaction {
  const boom = () => {
    const e = new Error(
      "A request was placed against a transaction which is currently not active, or which is finished",
    );
    e.name = "TransactionInactiveError";
    throw e;
  };
  return { objectStore: boom } as unknown as IDBTransaction;
}

describe("StoreOperations transaction healing (slot-3020 crash)", () => {
  it("updateMessage recovers from a shim-flagged dead shared tx", async () => {
    const { message } = await seed();
    await expect(
      dbApi.updateMessage(
        { ...message, encrypted: "upd" },
        { dirty: true },
        deadTx(),
      ),
    ).resolves.toBeUndefined();
    expect((await dbApi.getMessageById(message.id))?.encrypted).toBe("upd");
  });

  it("updateMessage recovers from a dead tx without shim flags (browser path)", async () => {
    const { message } = await seed();
    await expect(
      dbApi.updateMessage(
        { ...message, encrypted: "upd2" },
        { dirty: true },
        deadTxNoFlags(),
      ),
    ).resolves.toBeUndefined();
    expect((await dbApi.getMessageById(message.id))?.encrypted).toBe("upd2");
  });

  it("addMessage recovers from a dead shared tx", async () => {
    const { message } = await seed();
    const second = { ...message, id: "msg-2", encrypted: "sec" };
    await expect(
      dbApi.addMessage(second, { dirty: true }, deadTx()),
    ).resolves.toBeUndefined();
    expect((await dbApi.getMessageById("msg-2"))?.encrypted).toBe("sec");
  });

  it("executeWithRetry retries an operation throwing TransactionInactiveError", async () => {
    const { message } = await seed();
    // updateMessage routes through executeWithRetry; a tx that dies BETWEEN
    // the heal check and the request is modeled by an engine whose every tx
    // dies on first use — the retry then succeeds with a healthy store.
    let calls = 0;
    const flakyTx = {
      get objectStore() {
        calls++;
        if (calls === 1) return deadTx().objectStore(SPACE_STORE);
        throw new Error("should not get here — retry must open fresh tx");
      },
    };
    // The real DB is healthy, so after the first failed attempt the retry
    // uses a fresh tx and must succeed:
    await expect(
      dbApi.updateMessage({ ...message, encrypted: "tri" }, { dirty: true }, flakyTx as unknown as IDBTransaction),
    ).resolves.toBeUndefined();
    expect((await dbApi.getMessageById(message.id))?.encrypted).toBe("tri");
  });

  it("softDeleteSpaceCascade completes and tombstones the space", async () => {
    const { space } = await seed();
    // Under the shim this cascade shares one tx across many awaits; under
    // fake-indexeddb tx lifetime follows the spec. Either way it must not
    // throw, and the space must be marked deleted afterwards.
    await expect(
      dbApi.softDeleteSpaceCascade(space.id, { dirty: false }),
    ).resolves.toBeUndefined();
    expect((await dbApi.getSpaceById(space.id))?.deleted).toBe(true);
  });
});
