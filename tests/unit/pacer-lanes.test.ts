/**
 * Pacer lanes — per-account pacing state for bucket routing.
 * Pins the mode-collapse contract: pacerLaneKey("account", ...) is the
 * constant DEFAULT lane (single shared timeline, today's behavior);
 * bucket routing keys lanes per account so concurrent serving accounts
 * never interleave each other's burst/reading state.
 */

import { describe, it, expect, beforeEach } from "vitest";
import {
  computePacingDelay,
  noteResponseVolume,
  noteResponseVolumeLane,
  pacerLaneKey,
  PACER_DEFAULT_LANE,
  type PacingPlan,
} from "../../src/lumo-client/pacer.js";
import type { PacingConfig } from "../../src/app/config.js";

const cfg = {
  enabled: true,
  minIntervalMs: 1000,
  maxJitterMs: 50,
  minJitterMs: 10,
  jitterSkew: 1,
  longPauseChance: 0,
  readingPause: { enabled: true, charsPerSec: 1000, maxMs: 5000 },
  typingPause: { enabled: false, charsPerSec: 1000, maxMs: 5000 },
  processingPause: { enabled: false, minMs: 0, maxMs: 0 },
  identitySwitch: { enabled: false, minMs: 3000, maxMs: 8000 },
  burst: {
    enabled: true,
    gapMs: 60_000,
    activeIntervalMs: 500,
    resumeDelayMs: 4000,
  },
  noise: {
    sigma: 0.1,
    skipReadingChance: 0.5,
    skipTypingChance: 0.5,
    speedJitterFraction: 0.1,
    intervalJitterFraction: 0.1,
  },
  concurrency: "parallel",
} as unknown as PacingConfig;

const userPlan: PacingPlan = { kind: "user", typingChars: 0 };

describe("pacerLaneKey", () => {
  it("account mode collapses to the single default lane", () => {
    expect(pacerLaneKey("account", "a1")).toBe(PACER_DEFAULT_LANE);
    expect(pacerLaneKey("account", "a2")).toBe(PACER_DEFAULT_LANE);
  });

  it("bucket mode keys per account", () => {
    expect(pacerLaneKey("bucket", "a1")).toBe("a1");
    expect(pacerLaneKey("bucket", "a2")).toBe("a2");
    expect(pacerLaneKey("bucket", "a1")).not.toBe(PACER_DEFAULT_LANE);
  });
});

describe("lane independence", () => {
  it("two lanes keep separate dispatch slots", () => {
    const t = 1_000_000;
    const waitA = computePacingDelay(cfg, userPlan, t, "lane-a");
    const waitB = computePacingDelay(cfg, userPlan, t, "lane-b");
    // Lane B pays its own human pause, not lane A's residual slot.
    expect(waitB).toBeLessThan(waitA + 2000);
    // Lane A's next dispatch is pushed past the first.
    const waitA2 = computePacingDelay(cfg, userPlan, t + 10, "lane-a");
    expect(waitA2).toBeGreaterThan(0);
  });

  it("reading volume is lane-scoped", () => {
    noteResponseVolumeLane("lane-a", 4000);
    noteResponseVolumeLane("lane-b", 0);
    const waitB = computePacingDelay(cfg, userPlan, 1_000_000, "lane-b");
    // Lane B never saw a reply to read: its wait is just jitter, not a
    // reading pause scaled from lane A's volume.
    expect(waitB).toBeLessThan(2000);
  });

  it("default-lane consumers stay on the default lane", () => {
    // Reading pause can be skipped by chance (skipReadingChance): keep
    // re-feeding until the default lane consumed a volume — proof the
    // classic entry point still lands on PACER_DEFAULT_LANE.
    let sawReading = false;
    for (let i = 0; i < 10 && !sawReading; i++) {
      noteResponseVolume(4000);
      const wait = computePacingDelay(cfg, userPlan, 1_000_000 + i * 100_000);
      if (wait > 2000) sawReading = true;
    }
    expect(sawReading).toBe(true);
  });
});

describe("cross-identity hop delay (identitySwitch)", () => {
  // Quiet base: bursts/reading off, so the ONLY multi-second component
  // measurable here is the hop wait itself (the shared default lane
  // would otherwise pay a legit 4 s burst-resume wait, not a hop).
  const quiet = {
    ...cfg,
    readingPause: { enabled: false, charsPerSec: 1000, maxMs: 5000 },
    burst: {
      enabled: false,
      gapMs: 60_000,
      activeIntervalMs: 500,
      resumeDelayMs: 4000,
    },
  };
  const hopCfg = {
    ...quiet,
    identitySwitch: { enabled: true, minMs: 3000, maxMs: 8000 },
  } as PacingConfig;
  const offCfg = {
    ...quiet,
    identitySwitch: { enabled: false, minMs: 3000, maxMs: 8000 },
  } as PacingConfig;
  // Module-level lane state persists across tests in this file — each
  // test owns fresh lane names and a time base beyond anything earlier
  // suites reserved, so no leaked slot or hop marker bleeds in here.
  const T = 2_000_000_000;

  it("a cold lane pays the hop wait when another identity fired recently", () => {
    const t = T;
    // Identity A dispatches (warms its lane, marks the last cross-lane hop).
    computePacingDelay(hopCfg, userPlan, t, "hop1-a");
    // Identity B is cold: its first dispatch pays the human profile-switch
    // wait — the observable band of the triangular draw.
    const waitB = computePacingDelay(hopCfg, userPlan, t + 100, "hop1-b");
    expect(waitB).toBeGreaterThanOrEqual(3000);
    expect(waitB).toBeLessThanOrEqual(8000);
  });

  it("a warm lane never pays the hop wait (parallel dual-bucket traffic stays unpenalized)", () => {
    const t = T + 1_000_000;
    computePacingDelay(hopCfg, userPlan, t, "hop2-a");
    computePacingDelay(hopCfg, userPlan, t + 100, "hop2-a"); // A warm now
    const waitA2 = computePacingDelay(hopCfg, userPlan, t + 200, "hop2-a");
    // Well below the 3000 ms hop floor — A paid only its own spacing.
    expect(waitA2).toBeLessThan(3000);
  });

  it("the hop window closes: after 180 s the next cold lane dispatches normally", () => {
    const t = T + 2_000_000;
    computePacingDelay(hopCfg, userPlan, t, "hop3-a");
    const waitLate = computePacingDelay(
      hopCfg,
      userPlan,
      t + 181_000,
      "hop3-c",
    );
    expect(waitLate).toBeLessThan(3000);
  });

  it("disabled hop delay leaves the cold-lane wait un-touched", () => {
    const t = T + 3_000_000;
    computePacingDelay(offCfg, userPlan, t, "hop4-a"); // identitySwitch disabled
    const waitB = computePacingDelay(offCfg, userPlan, t + 100, "hop4-b");
    expect(waitB).toBeLessThan(3000);
  });

  it("the default lane never pays the hop wait", () => {
    const t = T + 4_000_000;
    computePacingDelay(hopCfg, userPlan, t, "hop5-a");
    const waitDefault = computePacingDelay(hopCfg, userPlan, t + 100);
    expect(waitDefault).toBeLessThan(3000);
  });
});
