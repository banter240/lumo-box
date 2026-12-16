/**
 * Quota re-probe rotation (multi-account, human-paced). When every
 * stored account hit its quota wall, the box walks the roster on a
 * jittered ~minute cadence looking for recovered quota. Probes are FREE
 * GET ai/v1/limits calls through a throwaway ProtonApi built from the
 * account's stored tokens — no completion, no quota spent, the active
 * session untouched. Probes feed the QuotaTracker so the roster stays
 * fresh. A failed full rotation locks probing for a randomized cooldown.
 * All timings are jittered: humans do not poll at exact intervals.
 */

import { logger } from "../../app/logger.js";
import type { AccountMeta } from "./manifest.js";
import type { QuotaBucketName } from "./plans.js";
import { isAccountUsableNow } from "./plans.js";

export interface ProbeAccount {
  meta: AccountMeta;
  /** GET ai/v1/limits on this account's stored tokens. Resolves with
   * remaining_limits, null on failure (indistinguishable by design). */
  probe: () => Promise<Record<string, number | null> | null>;
  /** Reservation floors for THIS account: quota at or below a floor is
   * NOT "recovered" — the hunt continues. Omitted/0 keeps the classic
   * any-recovery behavior. */
  floors?: Partial<Record<QuotaBucketName, number>>;
  /** Resume-locked buckets do not count as recovered while the lock
   * stands (the trickle belongs to other clients until the resume
   * target is reached). Optional: without it, locks are not consulted
   * here (the floor logic still applies). */
  isLocked?: (bucket: QuotaBucketName) => boolean;
}

export interface ReprobeConfig {
  intervalMs: number;
  idleMinutesMin: number;
  idleMinutesMax: number;
  /** Periodic all-accounts quota refresh while nobody hunts (minutes;
   * 0 = off). Free GETs keep the roster UI fresh across boxes sharing
   * the same accounts. */
  idlePollMinutes: number;
}

export type ScanPhase = "idle" | "hunting" | "cooldown";

/** Human-ish randomization: uniform base +/- 40%, never below half. */
export function jittered(baseMs: number): number {
  const factor = 0.6 + Math.random() * 0.8; // 0.6..1.4
  return Math.max(Math.round(baseMs * factor), Math.round(baseMs * 0.5));
}

/** Cooldown for the n-th CONSECUTIVE fruitless rotation: the randomized
 * base window grows ×1.5 per failure, capped — an exhausted roster winds
 * down instead of polling eagerly for hours, but never waits longer than
 * the cap. A find resets the streak. */
export const COOLDOWN_CAP_MS = 15 * 60_000;

export function grownCooldownMs(
  baseMs: number,
  failedRotations: number,
): number {
  const grown = baseMs * Math.pow(1.5, failedRotations - 1);
  return Math.max(baseMs, Math.min(grown, COOLDOWN_CAP_MS));
}

/** Fisher-Yates shuffle, copied (never mutates the input). */
export function shuffle<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export class QuotaReprobeScanner {
  private huntTimer: NodeJS.Timeout | undefined;
  private pollTimer: NodeJS.Timeout | undefined;
  private phase: ScanPhase = "idle";
  /** Probe order for the CURRENT rotation: a fresh shuffle per rotation
   * (a fixed walk order is a behavioral fingerprint). Cursor indexes
   * into it. */
  private rotation: string[] | null = null;
  /** Position in the current rotation (round-robin cursor). */
  private cursor = 0;
  /** Probes fired during the current rotation (lock detection). */
  private probesThisRotation = 0;
  /** Consecutive full rotations WITHOUT a find; each grows the cooldown
   * (×1.5, capped) — endless fruitless hunts space out like a person who
   * checks less often when nothing keeps arriving. */
  private failedRotations = 0;
  /** Account probed last, and when — a same-account back-to-back across a
   * rotation boundary gets one interval of air. */
  private lastProbedId: string | null = null;
  private lastProbedAt = 0;
  private readonly config: ReprobeConfig;

  constructor(config: ReprobeConfig) {
    this.config = config;
    if (config.idlePollMinutes > 0) this.startIdlePolling();
  }

  get currentPhase(): ScanPhase {
    return this.phase;
  }

  /**
   * Begin hunting. Idempotent: an already-running hunt continues with its
   * cursor intact (a second trigger from a different request must not
   * restart the walk or double the cadence).
   */
  startHunt(reason: string): void {
    if (this.phase !== "idle") {
      logger.debug({ reason }, "Re-probe hunt already running");
      return;
    }
    this.phase = "hunting";
    this.cursor = 0;
    this.probesThisRotation = 0;
    logger.info({ reason }, "Quota re-probe hunt started");
    this.scheduleHunt(jittered(this.config.intervalMs));
  }

  /** Cancel hunting/cooldown (an account served again, e.g. a real user
   * request found fresh quota, or the operator switched manually). */
  stop(): void {
    if (this.huntTimer) clearTimeout(this.huntTimer);
    this.huntTimer = undefined;
    this.phase = "idle";
    this.probesThisRotation = 0;
  }

  dispose(): void {
    this.stop();
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = undefined;
  }

  /** Periodic free quota refresh for the whole roster (config-gated). */
  private startIdlePolling(): void {
    const tick = async () => {
      const accounts = this.getAccounts();
      for (const account of accounts) {
        try {
          const limits = await account.probe();
          if (limits) this.onLimits?.(account.meta.id, limits);
        } catch {
          // Free and silent by design; the next tick retries.
        }
      }
      this.pollTimer = setTimeout(() => void tick(), this.pollDelayMs());
      this.pollTimer.unref?.();
    };
    this.pollTimer = setTimeout(() => void tick(), this.pollDelayMs());
    this.pollTimer.unref?.();
  }

  /**
   * One-shot free probe of the whole roster (used at boot): the ledger
   * should show live quota the moment the box is up — without waiting for
   * the first completion, a failover, or an enabled idle poll. All GETs,
   * no quota spent.
   */
  probeAllOnce(reason: string): void {
    void (async () => {
      const accounts = this.getAccounts();
      logger.info(
        { reason, accounts: accounts.length },
        "Seeding quota ledger (free GET ai/v1/limits per account)",
      );
      for (const account of accounts) {
        try {
          const limits = await account.probe();
          if (limits) this.onLimits?.(account.meta.id, limits);
        } catch {
          // Silent: the hunt/idle poll retries later.
        }
      }
    })();
  }

  private pollDelayMs(): number {
    return jittered(this.config.idlePollMinutes * 60_000);
  }

  private scheduleHunt(delayMs: number): void {
    if (this.huntTimer) clearTimeout(this.huntTimer);
    this.huntTimer = setTimeout(() => void this.tick(), delayMs);
    this.huntTimer.unref?.();
  }

  /** One hunt slot: probe the account under the cursor, evaluate, advance.
   * Each rotation walks a fresh shuffle of the roster — a fixed probe
   * order is a behavioral fingerprint. */
  private async tick(): Promise<void> {
    if (this.phase === "cooldown") this.phase = "hunting";
    const accounts = this.getAccounts();
    if (accounts.length === 0) {
      // Roster emptied while hunting (accounts removed): stand down.
      this.stop();
      return;
    }
    // New rotation? Build a shuffled probe order from the live roster.
    if (
      !this.rotation ||
      this.rotation.length !== accounts.length ||
      this.cursor >= this.rotation.length
    ) {
      this.rotation = shuffle(accounts.map((a) => a.meta.id));
      // The account probed last must not lead the fresh rotation — a
      // same-account back-to-back across a rotation boundary keeps one
      // interval of air.
      if (
        this.lastProbedId &&
        this.rotation[0] === this.lastProbedId &&
        this.rotation.length > 1
      ) {
        const swapAt =
          1 + Math.floor(Math.random() * (this.rotation.length - 1));
        [this.rotation[0], this.rotation[swapAt]] = [
          this.rotation[swapAt],
          this.rotation[0],
        ];
      }
      this.cursor = 0;
    }
    const id = this.rotation[this.cursor];
    const account = accounts.find((a) => a.meta.id === id) ?? accounts[0];
    this.cursor++;
    this.probesThisRotation++;
    this.lastProbedId = id;
    this.lastProbedAt = Date.now();

    let limits: Record<string, number | null> | null = null;
    try {
      limits = await account.probe();
    } catch {
      limits = null;
    }
    if (limits) this.onLimits?.(account.meta.id, limits);

    const maxLeft = limits?.max;
    const liteLeft = limits?.lite;
    const floors = account.floors;
    // Usable = above the user's reservation FLOOR, not merely above zero;
    // quota at/below a floor belongs to other clients. A standing
    // resume-lock disqualifies the bucket too: the trickle back does not
    // count until it reaches the resume target.
    const usable = isAccountUsableNow(
      { max: maxLeft ?? null, lite: liteLeft ?? null },
      { isLocked: account.isLocked, floors },
    );
    if (
      usable &&
      (typeof maxLeft === "number" || typeof liteLeft === "number")
    ) {
      logger.info(
        { accountId: account.meta.id, max: maxLeft, lite: liteLeft },
        "Re-probe found recovered quota",
      );
      // A find ends the cooldown growth streak.
      this.failedRotations = 0;
      this.onRecovered?.(account.meta.id);
      this.stop();
      return;
    }

    if (this.probesThisRotation >= accounts.length) {
      // Full rotation, nothing recovered: cool down. The window grows
      // ×1.5 per consecutive fruitless rotation (capped) — an exhausted
      // roster at night winds down instead of polling eagerly for hours.
      this.probesThisRotation = 0;
      this.rotation = null;
      this.failedRotations++;
      const minMs = this.config.idleMinutesMin * 60_000;
      const maxMs = this.config.idleMinutesMax * 60_000;
      const baseMs = minMs + Math.random() * Math.max(0, maxMs - minMs);
      const idleMs = grownCooldownMs(baseMs, this.failedRotations);
      this.phase = "cooldown";
      logger.info(
        {
          idleMinutes: Math.round(idleMs / 60_000),
          failedRotations: this.failedRotations,
        },
        "Re-probe rotation complete, nothing recovered; cooling down",
      );
      this.scheduleHunt(idleMs);
      return;
    }

    this.scheduleHunt(jittered(this.config.intervalMs));
  }

  /** Injected roster source with probe closures (manifest order). */
  getAccounts: () => ProbeAccount[] = () => [];
  /** Every probe result feeds the tracker (roster UI freshness). */
  onLimits:
    | ((accountId: string, limits: Record<string, number | null>) => void)
    | undefined;
  /** Recovery notification (caller may switch the active account). */
  onRecovered: ((accountId: string) => void) | undefined;
}
