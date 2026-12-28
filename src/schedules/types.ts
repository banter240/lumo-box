/**
 * Schedule shapes re-exported from the vendored desktop contract
 * (packages/lumo-webview/src/types/schedules.ts) so upstream renames break
 * our build instead of drifting silently. Server-only storage additions
 * live here; the wire shapes themselves are never duplicated.
 */

export type {
  ScheduleConnection,
  ScheduleDefinition,
  ScheduleRun,
  ScheduleRunStatus,
  ScheduleTiming,
  ScheduleWorkAvailable,
} from "@lumo-webview/src/types/schedules.js";

import type {
  ScheduleDefinition,
  ScheduleRun,
} from "@lumo-webview/src/types/schedules.js";
import type { LumoModelTier } from "../lumo-client/model-tier.js";
import type { ScheduleTask } from "@lumo/services/schedules/types.js";

/**
 * Task-level capability fields, stored server-side only: the desktop wire
 * contract carries timing only. Derived from the vendored upstream
 * ScheduleTask so upstream renames break our build; every field stays
 * optional (wire-created schedules) and modelTier is narrowed to the box's
 * tiers.
 */
export type ScheduleTaskFields = Partial<
  Omit<ScheduleTask, "id" | "timingRevision" | "modelTier">
> & { modelTier?: LumoModelTier };

/** Definition as stored: creation time anchors the first catch-up walk. */
export type StoredSchedule = ScheduleDefinition &
  ScheduleTaskFields & {
    createdAt: number;
  };

/** Run as stored: sparse extras for the history view, never on the wire. */
export type StoredRun = ScheduleRun & {
  result?: string;
  error?: string;
};
