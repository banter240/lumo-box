/**
 * Outgoing-request pacing. Keeps a minimum interval between consecutive
 * Proton completions and adds human-like timing: skewed jitter, rare long
 * pauses, simulated reading/typing waits sized by the raw turn, burst-aware
 * spacing. Tool-result continuations and bounces
 * are machine-fed and pay a short processing pause instead.
 */
import { logger } from "../app/logger.js";
import { getMetrics } from "../app/metrics.js";
import { getPacingConfig, type PacingConfig } from "../app/config.js";
import { isToolResultContent, Role, type Turn } from "./types.js";

/** Per-lane pacing state. Account routing paces every account as its own
 * identity (one timeline per human): the module-global timeline of the
 * classic single-active mode becomes the DEFAULT_LANE. */
interface PacerLane {
  /** Earliest allowed dispatch time for the next request. */
  nextSlot: number;
  /** Scheduled dispatch time of the previous request. */
  lastDispatchAt: number;
  /** Length of the last Lumo reply, for the simulated reading pause. */
  lastResponseChars: number;
  /** Start of the current parallel batch (pacing.concurrency: parallel). */
  batchAnchor: number;
  batchMembers: number;
}

/** The lane of the classic single-active mode — constant key, so its
 * state (incl. swap survival) behaves exactly as the former globals. */
export const PACER_DEFAULT_LANE = "default";

/** Post-throttle cooldown, per lane (OPT-IN). When Proton's server-side
 * throttle fires (the canned "repeated errors" abort), this lane pauses
 * ALL dispatches for the configured window. `pacing.throttleCooldownMs`
 * (default 0) gates it: 0 = detection only, no blocking — the cooldown
 * is reactive, so it mainly prevents the agent's immediate blind retry,
 * never the first hit. */

/** Lane → epoch until which dispatches are blocked by a throttle hit. */
const throttleUntil = new Map<string, number>();

/** Mark a lane as throttled: block its dispatches for the cooldown. */
/** Skewed jitter shared by every pacing branch: exponent > 1 yields mostly
 * short delays with rare long ones. */
function jitterOf(cfg: {
  minJitterMs: number;
  maxJitterMs: number;
  jitterSkew: number;
}): number {
  const jitterRange = Math.max(0, cfg.maxJitterMs - cfg.minJitterMs);
  return cfg.minJitterMs + jitterRange * Math.random() ** cfg.jitterSkew;
}

/** Lane bookkeeping after a dispatch: the default lane's timestamps are
 * read directly (lane.lastDispatchAt), so only aux lanes mirror into the
 * cross-lane hop window. */
function noteLaneDispatch(laneKey: string, earliest: number): void {
  if (laneKey === PACER_DEFAULT_LANE) return;
  lastAnyLaneDispatchAt = Math.max(lastAnyLaneDispatchAt, earliest);
}

export function markThrottled(laneKey = PACER_DEFAULT_LANE): void {
  const cooldownMs = getPacingConfig().throttleCooldownMs ?? 0;
  if (cooldownMs <= 0) {
    logger.warn(
      { laneKey },
      "Server-side throttle suspected: detection only (throttleCooldownMs=0)",
    );
    return;
  }
  const until = Date.now() + cooldownMs;
  throttleUntil.set(laneKey, until);
  logger.warn(
    { laneKey, cooldownMs, until: new Date(until).toISOString() },
    "Server-side throttle suspected: pausing this lane's dispatches",
  );
}

/** Earliest allowed dispatch considering an active throttle cooldown. */
function throttleFloor(laneKey: string, now: number): number {
  const until = throttleUntil.get(laneKey);
  if (until === undefined || until <= now) {
    if (until !== undefined) throttleUntil.delete(laneKey);
    return 0;
  }
  return until;
}

const lanes = new Map<string, PacerLane>();

/** Cross-identity hop bookkeeping: the most recent dispatch time across
 * ALL non-default lanes. A cold lane hopping in checks this to realize
 * another identity just posted — the hop delay must fire no matter which
 * mechanism moved the serving pointer. */
let lastAnyLaneDispatchAt = 0;

/** Within this window after another identity's dispatch, a cold lane's
 * first request pays the identitySwitch wait. Tuned to the burst gap:
 * accounts alternating across a wall are one continuous human session
 * from Proton's vantage point, so the hop must stay visibly paced. */
const HOP_WINDOW_MS = 180_000;

function laneState(key: string): PacerLane {
  let s = lanes.get(key);
  if (!s) {
    s = {
      nextSlot: 0,
      lastDispatchAt: 0,
      lastResponseChars: 0,
      batchAnchor: 0,
      batchMembers: 0,
    };
    lanes.set(key, s);
  }
  return s;
}

/**
 * Lane key for a dispatch — ONE mode-aware helper, not inline branches.
 * "account" routing: constant key (single shared timeline, today's
 * behavior). "bucket" routing: per-account lanes so each Proton identity
 * carries its own burst/batch/reading state and two concurrent serving
 * accounts never interleave each other's pacing.
 */
export function pacerLaneKey(
  routing: "account" | "bucket",
  accountId: string,
): string {
  return routing === "account" ? PACER_DEFAULT_LANE : accountId;
}

/** Calls arriving within this window of the batch anchor join it. A
 * fan-out dispatches within milliseconds; later arrivals are sequential
 * requests and owe pairwise spacing. 250 ms is a tuned default, not an
 * upstream observation: comfortably above inter-process fan-out jitter
 * (~tens of ms) while still clearly separating deliberate consecutive
 * requests. Batch behavior is covered by pacer unit tests — retune freely. */
const BATCH_WINDOW_MS = 250;

/** Symmetric triangular draw in [-1, 1]: two uniforms minus one. */
const triangular = () => Math.random() + Math.random() - 1;

/** Fraction of the pairwise minimum interval between batch members
 * (see the member-spacing comment in computeDispatchDelay). */
const BATCH_MEMBER_SPACING_DIVISOR = 4;

/** How a completion is paced. Classified from the RAW turns before any
 *  instruction injection: the injected block would break the
 *  [Tool Result: prefix and inflate the typing measurement. */
export type PacingPlan =
  { kind: "user"; typingChars: number } | { kind: "machine" } | { kind: "aux" };

/** True when the last turn is a machine-fed continuation nobody typed:
 *  - legacy mode: a user turn with the [Tool Result: prefix.
 *  - native mode: ToolResult / ToolCall wire turns (the official client
 *    roles; they never carry typed text). Length-proportional typing
 *    pauses there would correlate wait time perfectly with tool-output
 *    size — a machine signature (and minute-long "typing" farces). */
export function isToolResultTurn(turns: Turn[]): boolean {
  const last = turns[turns.length - 1];
  if (!last) return false;
  if (last.role === Role.ToolResult || last.role === Role.ToolCall) {
    return true;
  }
  return isToolResultContent(last);
}

/** Classify a completion by who authored its last turn:
 *  - machine: bounces and tool-result continuations (short processing pause)
 *  - aux: title generations (jitter only — background machine traffic)
 *  - user: genuine input (reading + typing simulation on the raw text) */
export function classifyTurnPacing(
  turns: Turn[],
  isBounce: boolean,
): PacingPlan {
  if (isBounce || isToolResultTurn(turns)) return { kind: "machine" };
  const last = turns[turns.length - 1];
  return { kind: "user", typingChars: last?.content?.length ?? 0 };
}

/** Feed the length of the latest reply; consumed by the next paced request.
 * Feeds the default lane — pooled serving accounts feed their own lane via
 * the client-internal bookkeeping (v1: the booted client owns the default
 * lane; a pooled client calls the lane-scoped variant below). */
export function noteResponseVolume(chars: number): void {
  noteResponseVolumeLane(PACER_DEFAULT_LANE, chars);
}

/** Lane-scoped reply-volume feed; undefined key feeds the default lane. */
export function noteResponseVolumeLane(
  laneKey: string | undefined,
  chars: number,
): void {
  laneState(laneKey ?? PACER_DEFAULT_LANE).lastResponseChars = Math.max(
    0,
    Math.round(chars),
  );
}

/**
 * Reserve the next dispatch slot and return how long to wait.
 * Pure bookkeeping; the caller does the sleeping. Concurrent callers get
 * distinct slots because nextSlot advances on every call.
 */
export function computePacingDelay(
  cfg: PacingConfig,
  plan: PacingPlan,
  now = Date.now(),
  laneKey = PACER_DEFAULT_LANE,
): number {
  if (!cfg.enabled) return 0;
  const lane = laneState(laneKey);

  // Active throttle cooldown: block unconditionally (even with pacing
  // disabled the intervention window must hold — pacing.off means "no
  // human simulation", not "hammer the server during a cooldown").
  const throttled = throttleFloor(laneKey, now);
  if (throttled > now) return throttled - now;

  // Cross-identity hop delay: the FIRST dispatch on a cold lane (an
  // identity that has never served this process) pays a randomized
  // human wait when another identity fired recently — a profile switch
  // takes seconds, not milliseconds. Warm/resumed lanes never pay it
  // (their own burst-resume pacing already separates them), and a lone
  // cold lane dispatches immediately. Wall migrations, balanced drains,
  // failbacks and manual switches all land here without call-site wiring.
  if (
    cfg.identitySwitch.enabled &&
    lane.lastDispatchAt === 0 &&
    laneKey !== PACER_DEFAULT_LANE &&
    lastAnyLaneDispatchAt > 0 &&
    now - lastAnyLaneDispatchAt < HOP_WINDOW_MS
  ) {
    const range = Math.max(
      0,
      cfg.identitySwitch.maxMs - cfg.identitySwitch.minMs,
    );
    // Triangular draw around the middle: most waits sit near the
    // center of the band, extremes are rare — closer to a human
    // "orienting in the new profile" than a uniform die roll.
    const delay = Math.round(
      cfg.identitySwitch.minMs + (range * (1 + triangular())) / 2,
    );

    lane.lastDispatchAt = now + delay;
    lane.nextSlot = Math.round(lane.lastDispatchAt + cfg.minIntervalMs);
    lastAnyLaneDispatchAt = lane.lastDispatchAt;
    return Math.max(0, delay);
  }

  // Burst detection: quick back-and-forth means an active exchange; a gap
  // beyond burst.gapMs ends it and the next request starts a fresh session.
  const idleMs = lane.lastDispatchAt > 0 ? now - lane.lastDispatchAt : Infinity;
  const inBurst = cfg.burst.enabled && idleMs < cfg.burst.gapMs;
  // Only burst tracking may retire a stale slot; with bursts off the
  // serialized minimum interval must hold unconditionally.
  if (cfg.burst.enabled && lane.lastDispatchAt > 0 && !inBurst)
    lane.nextSlot = 0;

  // User-authored turns (a prompt, a queued message): the user drives the
  // timing, so no human-simulation theater — only the skewed jitter plus a
  // simple minimum gap between the user's own messages. A cold lane (new
  // chat, box start) pays nothing at all: the prompt goes out immediately.
  const jitter = jitterOf(cfg);

  if (plan.kind === "user") {
    if (lane.lastDispatchAt === 0) {
      lane.lastDispatchAt = now;
      lane.nextSlot = now + cfg.minIntervalMs;
      noteLaneDispatch(laneKey, now);
      return 0;
    }
    let userDelay = jitter;
    // Rare "got distracted" pause.
    if (Math.random() < cfg.longPauseChance) {
      const pauseRange = Math.max(0, cfg.longPauseMaxMs - cfg.longPauseMinMs);
      userDelay += cfg.longPauseMinMs + Math.random() * pauseRange;
    }
    // Simulated reading: a human skims the previous reply before continuing
    // — at varying speed, and sometimes just glances past it.
    if (cfg.readingPause.enabled && lane.lastResponseChars > 0) {
      if (Math.random() >= cfg.noise.skipReadingChance) {
        const speed =
          cfg.readingPause.charsPerSec *
          (1 + triangular() * cfg.noise.speedJitterFraction);
        userDelay += Math.min(
          (lane.lastResponseChars / speed) * 1000,
          cfg.readingPause.maxMs,
        );
      }
      lane.lastResponseChars = 0; // consumed either way
    }
    // Simulated typing: the outgoing message is typed before it is sent,
    // occasionally pasted instead.
    if (cfg.typingPause.enabled && plan.typingChars > 0) {
      if (Math.random() >= cfg.noise.skipTypingChance) {
        const speed =
          cfg.typingPause.charsPerSec *
          (1 + triangular() * cfg.noise.speedJitterFraction);
        userDelay += Math.min(
          (plan.typingChars / speed) * 1000,
          cfg.typingPause.maxMs,
        );
      }
    }
    userDelay = Math.max(0, userDelay * (1 + triangular() * cfg.noise.sigma));
    const gap = cfg.userTurnGapMs ?? 0;
    const earliest = Math.max(
      lane.nextSlot,
      Math.round(lane.lastDispatchAt + gap),
      Math.round(now + userDelay),
    );
    lane.lastDispatchAt = earliest;
    lane.nextSlot = earliest + cfg.minIntervalMs;
    noteLaneDispatch(laneKey, earliest);
    return Math.max(0, earliest - now);
  }

  // Skewed jitter: exponent > 1 yields mostly short delays with rare long
  // ones, closer to human reaction times than a uniform spread. Human and
  // aux (title) requests only — machine-fed turns use the processing pause.
  let delay = plan.kind === "machine" ? 0 : jitter;

  if (plan.kind === "machine" && cfg.processingPause.enabled) {
    // Machine-fed continuations: glance at the tool result / bounce feedback,
    // then continue. Short uniform pause — real reasoning happens server-side
    // (Lumo's own latency), so proportional scaling would be pure theater.
    const range = Math.max(
      0,
      cfg.processingPause.maxMs - cfg.processingPause.minMs,
    );
    delay += cfg.processingPause.minMs + Math.random() * range;
  }
  // "aux" (title generation): jitter only — background machine traffic.

  // A fresh session after idle starts with a "sat back down" wait.
  if (cfg.burst.enabled && lane.lastDispatchAt > 0 && !inBurst) {
    delay += cfg.burst.resumeDelayMs;
  }

  // Multiplicative wobble over the summed delay, so the composition never
  // reproduces identical timing patterns across sessions.
  delay = Math.max(0, delay * (1 + triangular() * cfg.noise.sigma));

  // Jitter the enforced interval itself: under sustained load the observed
  // gaps would otherwise pile up on one exact value, which no human does.
  const intervalJitter = 1 + triangular() * cfg.noise.intervalJitterFraction;

  // Hard floor from "reply/tool result arrived" (now) to the next dispatch:
  // the dispatch-to-dispatch interval can be satisfied long ago (a thinking
  // phase of 30s), so an instant tool round would otherwise fire right after
  // the reply lands. Never wait less than minReplyDelayMs from now.
  // Cold start exempt: the lane's very first dispatch has no reply behind
  // it — the user's prompt goes out without an artificial head-start wait.
  const minReplyDelay = cfg.minReplyDelayMs ?? 0;
  if (minReplyDelay > 0 && lane.lastDispatchAt > 0)
    delay = Math.max(delay, Math.round(minReplyDelay * intervalJitter));

  const minInterval = Math.max(
    1,
    Math.round(
      (inBurst ? cfg.burst.activeIntervalMs : cfg.minIntervalMs) *
        intervalJitter,
    ),
  );
  if (cfg.concurrency === "parallel") {
    // Batch model: near-simultaneous arrivals share one anchor slot; each
    // pays only its own human pause plus its member index, so N concurrent
    // agents cost N paces once, not N stacked intervals of queue position.
    // Solo arrivals (no fresh batch) anchor a new batch and keep pairwise
    // spacing against the previous dispatch.
    const joinsBatch =
      lane.batchMembers > 0 && now - lane.batchAnchor <= BATCH_WINDOW_MS;
    if (!joinsBatch) {
      // Fresh batch: anchor behind the pairwise floor, never before it —
      // a solo arrival still honors the interval since the last dispatch.
      lane.batchAnchor = Math.max(
        lane.nextSlot,
        lane.lastDispatchAt + minInterval,
        now,
      );
      lane.batchMembers = 0;
    }
    const memberIndex = lane.batchMembers++;
    // Member spacing: one sub-interval between batch members, so dispatches
    // inside a batch stay visibly ordered but never stack full intervals.
    // The 1/4 divisor is a tuned default (not upstream behavior): keeps a
    // burst of N inside roughly a quarter-interval ladder, which reads as
    // "typed near-simultaneously" on the wire. Retune with the pacer tests.
    const memberSpacing = Math.max(
      1,
      Math.round(minInterval / BATCH_MEMBER_SPACING_DIVISOR),
    );
    const earliest = Math.max(
      lane.batchAnchor + memberIndex * memberSpacing,
      Math.round(now + delay),
    );
    lane.lastDispatchAt = Math.max(lane.lastDispatchAt, earliest);
    lane.nextSlot = Math.max(lane.nextSlot, earliest + minInterval);
    noteLaneDispatch(laneKey, earliest);
    return Math.max(0, earliest - now);
  }

  let floor = lane.nextSlot;
  if (inBurst) {
    // The previous dispatch happened inside this burst; relax its spacing
    // to the active interval instead of the full minimum.
    floor = Math.min(floor, lane.lastDispatchAt + minInterval);
  }
  const earliest = Math.max(floor, Math.round(now + delay));
  lane.nextSlot = earliest + minInterval;
  lane.lastDispatchAt = earliest;
  noteLaneDispatch(laneKey, earliest);
  return Math.max(0, earliest - now);
}

/** Exponential backoff for retryable Proton errors, with ±jitterFraction.
 * Base 2 doubling per attempt is the standard backoff convention (and the
 * upstream client's), so attempt n waits initial·2^(n-1), capped. */
export function computeRetryDelay(
  retry: PacingConfig["retry"],
  attempt: number,
): number {
  const base = Math.min(
    retry.initialDelayMs * 2 ** (attempt - 1),
    retry.maxDelayMs,
  );
  const jitter = 1 + (Math.random() * 2 - 1) * retry.jitterFraction;
  return Math.max(0, Math.round(base * jitter));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function sleepUnlessTesting(ms: number): Promise<void> {
  // Delays are unit-tested via the pure compute* functions; keep suites fast.
  if (process.env.VITEST) return;
  await sleep(ms);
}

/** Block until the next request may go out. Call right before dispatching. */
export async function paceOutgoingRequest(
  plan: PacingPlan,
  laneKey = PACER_DEFAULT_LANE,
): Promise<void> {
  const waitMs = computePacingDelay(
    getPacingConfig(),
    plan,
    Date.now(),
    laneKey,
  );
  const metrics = getMetrics();
  metrics?.pacingWaitMs.observe(waitMs);
  metrics?.pacingWaitsTotal.inc({
    outcome: waitMs > 0 ? "paced" : "immediate",
  });
  if (waitMs > 0) {
    logger.debug({ waitMs, kind: plan.kind }, "Pacing outgoing request");
    await sleepUnlessTesting(waitMs);
  }
}

/** Backoff sleep between retry attempts. */
export async function backoffSleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  logger.debug({ ms }, "Backing off before retry");
  await sleepUnlessTesting(ms);
}

/** Standard retry-backoff step shared by the API and completion retry
 * loops: warn, count the retry against the backoff metric, sleep. */
export async function backoffThenRetry(
  attempt: number,
  reason: string,
  message: string,
): Promise<void> {
  const delayMs = computeRetryDelay(getPacingConfig().retry, attempt);
  logger.warn({ attempt, delayMs, reason }, message);
  getMetrics()?.backoffRetriesTotal.inc({ reason });
  await backoffSleep(delayMs);
}
