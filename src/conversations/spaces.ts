/**
 * Project-space resolution shared by store init and per-request routing.
 *
 * Agent clients (OpenCode) work per project directory; with the
 * `x-lumo-project` header each project gets its own Lumo space, so the
 * account's chat list groups agent sessions like desktop project chats.
 *
 * After the initial remote-spaces pull, all spaces are decrypted in Redux
 * state, so we can search directly without manual decryption.
 */

import { logger } from "../app/logger.js";
import type { SpaceId } from "./types.js";

import { generateSpaceKeyBase64 } from "@lumo/crypto/index.js";
import { addSpace, pushSpaceRequest } from "@lumo/redux/slices/core/spaces.js";
import type { LumoStore } from "@lumo/redux/store.js";
import { SpaceType, type Space } from "@lumo/types.js";

/** Find existing space by projectName or create a new one. */
export function findOrCreateSpace(store: LumoStore, projectName: string): SpaceId {
  const state = store.getState();
  const spaces = Object.values(state.spaces);

  logger.info(
    {
      projectName,
      totalSpaces: spaces.length,
    },
    "Finding space by name...",
  );

  for (const space of spaces) {
    if (space.spaceType === SpaceType.Project && space.projectName === projectName) {
      logger.info(
        {
          spaceId: space.id,
          projectName: space.projectName,
        },
        "Found existing project by name",
      );
      return space.id;
    }
  }

  const spaceId = crypto.randomUUID();
  logger.info({ spaceId, projectName }, "Creating new project space");

  const now = new Date().toISOString();
  const spaceKey = generateSpaceKeyBase64();

  const newSpace: Space = {
    id: spaceId,
    spaceType: SpaceType.Project,
    createdAt: now,
    updatedAt: now,
    spaceKey,
    projectName,
  };

  store.dispatch(addSpace(newSpace));
  store.dispatch(pushSpaceRequest({ id: spaceId, priority: "urgent" }));

  return spaceId;
}
