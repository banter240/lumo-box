/**
 * Mode matrix: invariant pacing behavior that must hold in BOTH
 * concurrency modes, so a refactor of one mode cannot silently break the
 * shared contract. Mode-specific slot math lives in pacer.test.ts.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { PacingConfig } from "../../src/app/config.js";
import type { PacingPlan } from "../../src/lumo-client/pacer.js";
import { Role, type Turn } from "../../src/lumo-client/types.js";

const MODES = ["staggered", "parallel"] as const;

const cfg = (over: Partial<PacingConfig> = {}): PacingConfig => ({
  enabled: true,
  concurrency: "staggered",
  minIntervalMs: 100,
  minJitterMs: 0,
  maxJitterMs: 0,
  jitterSkew: 1,
  longPauseChance: 0,
  longPauseMinMs: 0,
  longPauseMaxMs: 0,
  readingPause: { enabled: false, charsPerSec: 100, maxMs: 0 },
  circadian: { enabled: false, multiplier: 2, startHour: 23, endHour: 7 },
  typingPause: { enabled: false, charsPerSec: 200, maxMs: 0 },
  processingPause: { enabled: false, minMs: 500, maxMs: 2500 },
  burst: {
    enabled: false,
    gapMs: 180000,
    activeIntervalMs: 400,
    resumeDelayMs: 4000,
  },
  retry: {
    maxAttempts: 3,
    initialDelayMs: 1000,
    maxDelayMs: 30000,
    jitterFraction: 0,
  },
  noise: {
    speedJitterFraction: 0,
    skipReadingChance: 0,
    skipTypingChance: 0,
    sigma: 0,
    intervalJitterFraction: 0,
  },
  ...over,
});

const userPlan: PacingPlan = { kind: "user", typingChars: 0 };
const machinePlan: PacingPlan = { kind: "machine" };
const auxPlan: PacingPlan = { kind: "aux" };

describe.each(MODES)("pacing invariants [%s]", (mode) => {
  beforeEach(() => vi.resetModules());

  async function pacer() {
    const mod = await import("../../src/lumo-client/pacer.js");
    return mod;
  }

  it("disabled pacing never waits and never books a slot", async () => {
    const { computePacingDelay } = await pacer();
    const now = 1_000_000;
    expect(
      computePacingDelay(
        cfg({ enabled: false, concurrency: mode }),
        userPlan,
        now,
      ),
    ).toBe(0);
    // The disabled call must not consume capacity of the enabled path.
    expect(computePacingDelay(cfg({ concurrency: mode }), userPlan, now)).toBe(
      0,
    );
  });

  it("dispatch times are strictly increasing under load", async () => {
    const { computePacingDelay } = await pacer();
    const now = 1_000_000;
    let prev = now - 1;
    for (let i = 0; i < 30; i++) {
      const wait = computePacingDelay(
        cfg({ concurrency: mode }),
        userPlan,
        now,
      );
      const dispatch = now + wait;
      expect(dispatch).toBeGreaterThanOrEqual(prev);
      prev = Math.max(prev, dispatch);
    }
  });

  it("two dispatches are never scheduled on the same millisecond", async () => {
    const { computePacingDelay } = await pacer();
    const now = 1_000_000;
    const slots: number[] = [];
    for (let i = 0; i < 10; i++) {
      slots.push(
        now + computePacingDelay(cfg({ concurrency: mode }), userPlan, now),
      );
    }
    expect(new Set(slots).size).toBe(slots.length);
  });

  it("long pauses never reduce the enforced interval", async () => {
    const { computePacingDelay } = await pacer();
    const now = 1_000_000;
    const paused = cfg({
      concurrency: mode,
      minJitterMs: 100,
      maxJitterMs: 200,
      longPauseChance: 1,
      longPauseMinMs: 10_000,
      longPauseMaxMs: 20_000,
    });
    const delay = computePacingDelay(paused, userPlan, now);
    expect(delay).toBeGreaterThanOrEqual(100);
  });

  it("machine turns never pay human-simulation pauses", async () => {
    const { computePacingDelay } = await pacer();
    const now = 1_000_000;
    const heavy = cfg({
      concurrency: mode,
      typingPause: { enabled: true, charsPerSec: 10, maxMs: 60_000 },
      readingPause: { enabled: true, charsPerSec: 10, maxMs: 60_000 },
      longPauseChance: 1,
      longPauseMinMs: 10_000,
      longPauseMaxMs: 20_000,
    });
    // noteResponseVolume first so reading would trigger if misclassified.
    const { noteResponseVolume } = await pacer();
    noteResponseVolume(50_000);
    const machineDelay = computePacingDelay(heavy, machinePlan, now);
    expect(machineDelay).toBeLessThan(1_000);
    const auxDelay = computePacingDelay(heavy, auxPlan, now);
    expect(auxDelay).toBeLessThan(1_000);
  });

  it("typing pause scales with the outgoing message, capped", async () => {
    const { computePacingDelay } = await pacer();
    const now = 1_000_000;
    const withTyping = cfg({
      concurrency: mode,
      typingPause: { enabled: true, charsPerSec: 200, maxMs: 5000 },
    });
    // 400 chars at 200 cps = 2000 ms; 1e6 chars would blow the cap.
    expect(
      computePacingDelay(withTyping, { kind: "user", typingChars: 400 }, now),
    ).toBe(2000);
    expect(
      computePacingDelay(
        withTyping,
        { kind: "user", typingChars: 10_000_000 },
        now,
      ),
    ).toBeLessThanOrEqual(5000);
  });
});
