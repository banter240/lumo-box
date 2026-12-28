/**
 * Quota burn ledger — 5-minute ticks per account and bucket.
 *
 * `box`: completions THIS box sent, counted at the moment the usage chunk
 * names the billed bucket (exact — the box routes the traffic). `drop`:
 * remaining-count decreases seen between two observations. Whatever a tick's
 * observed remaining drop exceeds its box turns by is an ESTIMATE (another
 * client, or an unobserved gap) and is rendered separately — polls never
 * become box burn.
 */

import type { QuotaBucketName } from "./plans.js";
import { QUOTA_BUCKETS } from "./plans.js";

export const BURN_TICK_MS = 5 * 60 * 1000;
/** Plot window = Proton's 24h rolling message window. */
export const BURN_WINDOW_MS = 24 * 60 * 60 * 1000;
const BURN_RETENTION_MS = 2 * BURN_WINDOW_MS;
export const BURN_TICK_COUNT = Math.round(BURN_WINDOW_MS / BURN_TICK_MS);

export interface BurnTickState {
  box?: Partial<Record<QuotaBucketName, number>>;
  drop?: Partial<Record<QuotaBucketName, number>>;
}

export type BurnLedger = Record<string, BurnTickState>;

export interface BurnTickView {
  /** Epoch ms of the tick start. */
  t: number;
  box: Partial<Record<QuotaBucketName, number>>;
  /** Observed drop not explained by box turns (estimated, >= 0). */
  est: Partial<Record<QuotaBucketName, number>>;
}

export interface BurnSeriesView {
  tickMs: number;
  /** First tick start of the trailing window (inclusive). */
  from: number;
  /** Last tick start of the trailing window (inclusive, = the current tick). */
  to: number;
  /** Non-empty ticks inside the window, ascending by time. */
  ticks: BurnTickView[];
}

function tickStart(ts: number): number {
  return Math.floor(ts / BURN_TICK_MS) * BURN_TICK_MS;
}

export function recordBurnTick(
  ledger: BurnLedger,
  ts: number,
  kind: "box" | "drop",
  bucket: QuotaBucketName,
  count = 1,
): void {
  if (!(count > 0)) return;
  const key = String(tickStart(ts));
  const tick = (ledger[key] ??= {});
  const counts = (tick[kind] ??= {});
  counts[bucket] = (counts[bucket] ?? 0) + count;
  pruneBurnLedger(ledger, ts);
}

function pruneBurnLedger(ledger: BurnLedger, now: number): void {
  const cutoff = tickStart(now - BURN_RETENTION_MS);
  for (const key of Object.keys(ledger)) {
    if (Number(key) < cutoff) delete ledger[key];
  }
}

/** First tick start of the trailing window ending at `to` (inclusive). */
export function burnWindowStart(to: number, tickMs = BURN_TICK_MS): number {
  return to - (Math.round(BURN_WINDOW_MS / tickMs) - 1) * tickMs;
}

export function burnSeriesView(
  ledger: BurnLedger | undefined,
  now = Date.now(),
): BurnSeriesView {
  const to = tickStart(now);
  const from = burnWindowStart(to);
  const ticks: BurnTickView[] = [];
  if (ledger) {
    for (const [key, value] of Object.entries(ledger)) {
      const t = Number(key);
      if (t < from || t > to) continue;
      const box = { ...value.box };
      const est: Partial<Record<QuotaBucketName, number>> = {};
      for (const bucket of QUOTA_BUCKETS) {
        const drop = value.drop?.[bucket] ?? 0;
        const unexplained = drop - (box[bucket] ?? 0);
        if (unexplained > 0) est[bucket] = unexplained;
      }
      ticks.push({ t, box, est });
    }
    ticks.sort((a, b) => a.t - b.t);
  }
  return { tickMs: BURN_TICK_MS, from, to, ticks };
}

/** Which quota buckets one completion billed (usage chunk: applied limit
 * category, and image_limit_applied for the image allowance — an image
 * completion can charge both). Empty when the chunk names no bucket: those
 * completions are not attributed to box burn. */
export function boxBurnBuckets(usage: {
  applied_limit_category?: string;
  image_limit_applied?: boolean;
}): QuotaBucketName[] {
  const buckets: QuotaBucketName[] = [];
  const category = usage.applied_limit_category;
  if (category && (QUOTA_BUCKETS as readonly string[]).includes(category)) {
    buckets.push(category as QuotaBucketName);
  }
  if (usage.image_limit_applied === true && !buckets.includes("images")) {
    buckets.push("images");
  }
  return buckets;
}
