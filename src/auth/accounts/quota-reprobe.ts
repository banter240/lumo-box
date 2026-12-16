/**
 * Quota re-probe rotation (multi-account, human-paced).
 *
 * When every stored account has hit its quota wall, the box walks the
 * roster on a jittered ~minute cadence ("hunting") looking for recovered
 * quota. Probes are FREE: GET ai/v1/limits through a throwaway ProtonApi
 * built from that account's STORED tokens — the same read-only snapshot
 * the webapp polls. No completion is fired, no quota is spent, and the
 * active session is never touched (no identity flicker, no re-boot).
 *
 * Every probe also feeds the QuotaTracker, so the roster UI stays fresh
 * during a hunt even when other boxes share the account (staleness fix
 * for multi-server setups).
 *
 * When a full rotation finds nothing, probing locks for a randomized
 * cooldown (idleMinutesMin..Max) so the box never looks like a bot
 * hammering exhausted buckets. When an account shows recovered quota,
 * the scanner notifies the caller and stands down.
 *
 * All timings are jittered: humans do not poll at exact intervals.
 */

import { logger } from "../../app/logger.js";
import type { AccountMeta } from "./manifest.js";

export interface ProbeAccount {
  meta: AccountMeta;
  /** Free probe: GET ai/v1/limits on this account's stored tokens.
   * Resolves with remaining_limits, null on failure (dead token, network,
   * HTTP error — indistinguishable by design). */
  probe: () => Promise<Record<string, number | null> | null>;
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
   * (a fixed walk order is a behavioral fingerprint just like an exact
   * interval is; humans do not probe three accounts in the same order
   * every hour). Cursor indexes into it. */
  private rotation: string[] | null = null;
  /** Position in the current rotation (round-robin cursor). */
  private cursor = 0;
  /** Probes fired during the current rotation (lock detection). */
  private probesThisRotation = 0;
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
   * Each rotation walks a FRESH SHUFFLE of the roster — a fixed probe
   * order is a behavioral fingerprint just like an exact interval is. */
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
      this.cursor = 0;
    }
    const id = this.rotation[this.cursor];
    const account = accounts.find((a) => a.meta.id === id) ?? accounts[0];
    this.cursor++;
    this.probesThisRotation++;

    let limits: Record<string, number | null> | null = null;
    try {
      limits = await account.probe();
    } catch {
      limits = null;
    }
    if (limits) this.onLimits?.(account.meta.id, limits);

    const maxLeft = limits?.max;
    const liteLeft = limits?.lite;
    const usable =
      (typeof maxLeft === "number" && maxLeft > 0) ||
      (typeof liteLeft === "number" && liteLeft > 0);
    if (usable) {
      logger.info(
        { accountId: account.meta.id, max: maxLeft, lite: liteLeft },
        "Re-probe found recovered quota",
      );
      // Found something: the hunt's job is done. Callback decides the rest
      // (switch home, or leave it — real requests may simply succeed now).
      this.onRecovered?.(account.meta.id);
      this.stop();
      return;
    }

    if (this.probesThisRotation >= accounts.length) {
      // Full rotation, nothing recovered: cool down with a randomized window.
      this.probesThisRotation = 0;
      this.rotation = null;
      const minMs = this.config.idleMinutesMin * 60_000;
      const maxMs = this.config.idleMinutesMax * 60_000;
      const idleMs = minMs + Math.random() * Math.max(0, maxMs - minMs);
      this.phase = "cooldown";
      logger.info(
        { idleMinutes: Math.round(idleMs / 60_000) },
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
