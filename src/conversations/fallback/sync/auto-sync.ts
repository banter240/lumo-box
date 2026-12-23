/**
 * Auto-Sync Service for conversation persistence
 *
 * Provides smart automatic synchronization with:
 * - Debouncing: Waits for activity to settle before syncing
 * - Throttling: Ensures minimum interval between syncs
 * - Max delay: Forces sync after maximum time regardless of activity
 *
 * Inspired by Proton WebClient's saga-based sync with dirty flags
 * (see ~/WebClients/applications/lumo/src/app/redux/sagas/conversations.ts)
 */

import { AUTO_SYNC } from "../../../app/const.js";
import { logger } from "../../../app/logger.js";
import { getSyncService, type SyncService } from "./sync-service.js";
import { getMetrics } from "../../../app/metrics.js";

const { DEBOUNCE_MS, MIN_INTERVAL_MS, MAX_DELAY_MS } = AUTO_SYNC;

/**
 * Auto-Sync Service
 *
 * Manages automatic synchronization of dirty conversations.
 * Uses a smart scheduling approach:
 * 1. When a conversation is marked dirty, schedule a sync
 * 2. Debounce: If more changes come in, push the sync back
 * 3. Throttle: Don't sync more often than minIntervalMs
 * 4. Max delay: Force sync after maxDelayMs regardless of activity
 */
export class AutoSyncService {
  private enabled: boolean;
  private syncService: SyncService;

  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private maxDelayTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSyncTime = 0;
  private pendingSync = false;
  private isSyncing = false;
  private firstDirtyTime = 0;

  private syncCount = 0;
  private lastError: Error | null = null;

  constructor(syncService: SyncService, enabled = false) {
    this.enabled = enabled;
    this.syncService = syncService;

    if (this.enabled) {
      logger.info(
        {
          debounceMs: DEBOUNCE_MS,
          minIntervalMs: MIN_INTERVAL_MS,
          maxDelayMs: MAX_DELAY_MS,
        },
        "AutoSyncService initialized",
      );
    }
  }

  notifyDirty(): void {
    if (!this.enabled) {
      return;
    }

    // Record first dirty time for max delay calculation
    if (this.firstDirtyTime === 0) {
      this.firstDirtyTime = Date.now();
      this.startMaxDelayTimer();
    }

    this.scheduleSync();
  }

  private scheduleSync(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    // Calculate delay respecting throttle
    const now = Date.now();
    const timeSinceLastSync = now - this.lastSyncTime;
    const throttleDelay = Math.max(0, MIN_INTERVAL_MS - timeSinceLastSync);
    const delay = Math.max(DEBOUNCE_MS, throttleDelay);

    logger.trace(
      {
        delay,
        throttleDelay,
        debounceMs: DEBOUNCE_MS,
        timeSinceLastSync,
      },
      "Scheduling auto-sync",
    );

    this.pendingSync = true;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.executeSync();
    }, delay);
  }

  private startMaxDelayTimer(): void {
    if (this.maxDelayTimer) {
      return;
    }

    this.maxDelayTimer = setTimeout(() => {
      this.maxDelayTimer = null;
      if (this.pendingSync && !this.isSyncing) {
        logger.info("Max delay reached, forcing sync");
        this.executeSync();
      }
    }, MAX_DELAY_MS);
  }

  private async executeSync(): Promise<void> {
    if (this.isSyncing) {
      return;
    }

    this.isSyncing = true;
    this.pendingSync = false;

    if (this.maxDelayTimer) {
      clearTimeout(this.maxDelayTimer);
      this.maxDelayTimer = null;
    }

    try {
      const startTime = Date.now();
      const syncedCount = await this.syncService.sync();
      const duration = Date.now() - startTime;
      const durationSeconds = duration / 1000;

      this.lastSyncTime = Date.now();
      this.firstDirtyTime = 0;
      this.syncCount++;
      this.lastError = null;

      getMetrics()?.syncOperationsTotal.inc({ status: "success" });
      getMetrics()?.syncDuration.observe(durationSeconds);

      if (syncedCount > 0) {
        logger.info(
          {
            syncedCount,
            duration,
            totalSyncs: this.syncCount,
          },
          "Auto-sync completed",
        );
      } else {
        logger.debug("Auto-sync: no dirty conversations");
      }
    } catch (error) {
      this.lastError =
        error instanceof Error ? error : new Error(String(error));
      getMetrics()?.syncOperationsTotal.inc({ status: "failure" });
      logger.error(
        {
          error: this.lastError.message,
        },
        "Auto-sync failed",
      );

      this.scheduleSync();
    } finally {
      this.isSyncing = false;
    }
  }

  private clearTimers(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.maxDelayTimer) {
      clearTimeout(this.maxDelayTimer);
      this.maxDelayTimer = null;
    }
  }

  async syncNow(): Promise<number> {
    this.clearTimers();

    this.pendingSync = false;
    this.firstDirtyTime = 0;

    const syncedCount = await this.syncService.sync();
    this.lastSyncTime = Date.now();
    this.syncCount++;

    return syncedCount;
  }

  stop(): void {
    this.clearTimers();
    this.pendingSync = false;
    logger.info("AutoSyncService stopped");
  }

  getStats(): {
    enabled: boolean;
    syncCount: number;
    lastSyncTime: number;
    pendingSync: boolean;
    isSyncing: boolean;
    lastError: string | null;
  } {
    return {
      enabled: this.enabled,
      syncCount: this.syncCount,
      lastSyncTime: this.lastSyncTime,
      pendingSync: this.pendingSync,
      isSyncing: this.isSyncing,
      lastError: this.lastError?.message ?? null,
    };
  }
}

let autoSyncInstance: AutoSyncService | null = null;

/** The live auto-sync instance when one exists, undefined otherwise.
 * Unlike getAutoSyncService this never constructs (and thus never throws
 * when the sync stack was never initialized). */
export function peekAutoSyncService(): AutoSyncService | undefined {
  return autoSyncInstance ?? undefined;
}

export function getAutoSyncService(
  syncService?: SyncService,
  enabled?: boolean,
): AutoSyncService {
  if (!autoSyncInstance) {
    if (!syncService) {
      syncService = getSyncService();
    }
    autoSyncInstance = new AutoSyncService(syncService, enabled);
  }
  return autoSyncInstance;
}

export function resetAutoSyncService(): void {
  if (autoSyncInstance) {
    autoSyncInstance.stop();
    autoSyncInstance = null;
  }
}
