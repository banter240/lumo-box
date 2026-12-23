import { describe, it, expect, vi, beforeEach } from "vitest";
import type { PacingConfig } from "../../src/app/config.js";
import {
  classifyTurnPacing,
  isToolResultTurn,
  type PacingPlan,
} from "../../src/lumo-client/pacer.js";
import { Role, type Turn } from "../../src/lumo-client/types.js";

const userPlan = (typingChars = 0): PacingPlan => ({
  kind: "user",
  typingChars,
});
const machinePlan = (): PacingPlan => ({ kind: "machine" });
const auxPlan = (): PacingPlan => ({ kind: "aux" });

describe("isToolResultTurn (typing-pause gate)", () => {
  it("flags proxy-fed tool-result turns", () => {
    expect(
      isToolResultTurn([
        { role: Role.User, content: "list the files" },
        {
          role: Role.User,
          content: "[Tool Result: read]\nRead directory src, entries 1-9",
        },
      ]),
    ).toBe(true);
  });

  it("passes genuine user messages", () => {
    expect(
      isToolResultTurn([{ role: Role.User, content: "refactor the pacer" }]),
    ).toBe(false);
  });

  it("ignores assistant turns and empty histories", () => {
    expect(
      isToolResultTurn([{ role: Role.Assistant, content: "[Tool Result: x]" }]),
    ).toBe(false);
    expect(isToolResultTurn([])).toBe(false);
  });
});

describe("classifyTurnPacing", () => {
  const t = (content: string): Turn[] => [
    { role: Role.User, content: "list the files" },
    { role: Role.Assistant, content: "here you go" },
    { role: Role.User, content },
  ];

  it("classifies bounces as machine regardless of content", () => {
    expect(classifyTurnPacing(t("refactor the pacer"), true)).toEqual({
      kind: "machine",
    });
  });

  it("classifies tool-result continuations as machine", () => {
    expect(
      classifyTurnPacing(t("[Tool Result: read]\nfile contents"), false),
    ).toEqual({
      kind: "machine",
    });
  });

  it("measures typing on genuine user input only", () => {
    expect(classifyTurnPacing(t("short prompt"), false)).toEqual({
      kind: "user",
      typingChars: "short prompt".length,
    });
  });

  it("tolerates empty histories", () => {
    expect(classifyTurnPacing([], false)).toEqual({
      kind: "user",
      typingChars: 0,
    });
  });
});

describe("request pacing (computePacingDelay)", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  async function freshPacer() {
    return import("../../src/lumo-client/pacer.js");
  }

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
    typingPause: { enabled: false, charsPerSec: 200, maxMs: 0 },
    processingPause: { enabled: false, minMs: 500, maxMs: 2500 },
    identitySwitch: { enabled: false, minMs: 3000, maxMs: 8000 },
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

  it("returns 0 and reserves no slot when disabled", async () => {
    const { computePacingDelay } = await freshPacer();
    const now = 1_000_000;
    expect(computePacingDelay(cfg({ enabled: false }), userPlan(), now)).toBe(
      0,
    );
    // Disabled call must not push the slot for later enabled calls.
    expect(computePacingDelay(cfg(), userPlan(), now)).toBe(0);
  });

  it("spaces consecutive dispatches by at least minIntervalMs", async () => {
    const { computePacingDelay } = await freshPacer();
    const now = 1_000_000;
    const first = computePacingDelay(cfg(), userPlan(), now);
    expect(first).toBe(0); // idle start, zero jitter

    const second = computePacingDelay(cfg(), machinePlan(), now);
    expect(second).toBeGreaterThanOrEqual(100);

    const third = computePacingDelay(cfg(), machinePlan(), now + second);
    expect(third).toBeGreaterThanOrEqual(100);
  });

  it("delays the first request by random jitter within bounds", async () => {
    const now = 1_000_000;
    for (let i = 0; i < 50; i++) {
      vi.resetModules();
      const fresh = await freshPacer();
      const delay = fresh.computePacingDelay(
        cfg({ minJitterMs: 50, maxJitterMs: 150 }),
        auxPlan(),
        now,
      );
      expect(delay).toBeGreaterThanOrEqual(50);
      expect(delay).toBeLessThanOrEqual(150);
    }
  });

  it("machine turns skip the human jitter", async () => {
    const { computePacingDelay } = await freshPacer();
    const now = 1_000_000;
    expect(
      computePacingDelay(
        cfg({ minJitterMs: 50, maxJitterMs: 150 }),
        machinePlan(),
        now,
      ),
    ).toBe(0);
  });

  it("biases skewed jitter toward short waits", async () => {
    const now = 1_000_000;
    let short = 0;
    for (let i = 0; i < 100; i++) {
      vi.resetModules();
      const fresh = await freshPacer();
      const delay = fresh.computePacingDelay(
        cfg({ minJitterMs: 250, maxJitterMs: 2000, jitterSkew: 1.6 }),
        auxPlan(),
        now,
      );
      if (delay < 700) short++;
    }
    // With skew 1.6, P(delay < 700) ≈ 0.43 — clearly above the ~0.26 a
    // uniform draw would give. Generous bound to stay flake-free.
    expect(short).toBeGreaterThan(30);
  });

  it("gives concurrent callers distinct slots", async () => {
    const { computePacingDelay } = await freshPacer();
    const now = 1_000_000;
    const a = computePacingDelay(cfg(), machinePlan(), now);
    const b = computePacingDelay(cfg(), machinePlan(), now);
    const c = computePacingDelay(cfg(), machinePlan(), now);
    expect(a).toBe(0);
    expect(b).toBe(100);
    expect(c).toBe(200);
  });

  it("(parallel) charges each concurrent caller only its own pause", async () => {
    const { computePacingDelay } = await freshPacer();
    const now = 1_000_000;
    const p = cfg({ concurrency: "parallel" });
    // Three agents fire simultaneously: each gets one pace, plus a small
    // member offset (interval/4) — NOT 0/100/200 of full intervals.
    const a = computePacingDelay(p, machinePlan(), now);
    const b = computePacingDelay(p, machinePlan(), now);
    const c = computePacingDelay(p, machinePlan(), now);
    expect(a).toBe(0);
    expect(b).toBe(25); // memberSpacing = max(1, 100/4)
    expect(c).toBe(50);
    // Distinct, ordered, far below the stacked 0/100/200 in wide configs.
  });

  it("(parallel) charges the interval when the batch window has passed but the interval owes", async () => {
    const { computePacingDelay } = await freshPacer();
    const now = 1_000_000;
    const p = cfg({ concurrency: "parallel", minIntervalMs: 400 });
    expect(computePacingDelay(p, userPlan(), now)).toBe(0);
    // Past the batch window (500ms) but inside the owed interval (400ms
    // since dispatch): a fresh batch anchors behind the interval floor.
    const arrival = computePacingDelay(p, machinePlan(), now + 350);
    expect(arrival).toBe(50); // floor = lastDispatchAt + 400 = now + 400
  });

  it("(parallel) member arrivals inside the batch pay no interval stack", async () => {
    const { computePacingDelay } = await freshPacer();
    const now = 1_000_000;
    const p = cfg({ concurrency: "parallel" });
    computePacingDelay(p, machinePlan(), now); // anchor, member 0
    const b = computePacingDelay(p, machinePlan(), now + 5); // member 1
    const c = computePacingDelay(p, machinePlan(), now + 10); // member 2
    expect(b).toBe(20); // anchor+25 minus arrival 5
    expect(c).toBe(40); // anchor+50 minus arrival 10
  });

  it("(parallel) batches arrivals within the window but not after it", async () => {
    const { computePacingDelay } = await freshPacer();
    const now = 1_000_000;
    const p = cfg({ concurrency: "parallel", minIntervalMs: 400 });
    computePacingDelay(p, machinePlan(), now); // anchor 1, members=1
    const inside = computePacingDelay(p, machinePlan(), now + 50); // window join
    expect(inside).toBeLessThan(400); // member offset only, no interval stack
    // Long after: fresh batch, nothing owed (idle human).
    const idleArrival = computePacingDelay(p, machinePlan(), now + 10_000);
    expect(idleArrival).toBe(0);
  });

  it("never produces the same delay for identical inputs (noise layer)", async () => {
    const now = 1_000_000;
    const loud = cfg({
      minJitterMs: 250,
      maxJitterMs: 2000,
      noise: {
        speedJitterFraction: 0,
        skipReadingChance: 0,
        skipTypingChance: 0,
        sigma: 0.12,
        intervalJitterFraction: 0,
      },
    });
    const seen = new Set<number>();
    for (let i = 0; i < 20; i++) {
      vi.resetModules();
      const fresh = await freshPacer();
      seen.add(fresh.computePacingDelay(loud, auxPlan(), now));
    }
    // With sigma wobble, identical situations must not repeat bit-for-bit.
    expect(seen.size).toBeGreaterThan(10);
  });

  it("user turns pay only the userTurnGapMs between the user's own messages", async () => {
    const { computePacingDelay } = await freshPacer();
    const now = 1_000_000;
    const withGap = cfg({
      userTurnGapMs: 2000,
      minJitterMs: 0,
      maxJitterMs: 0,
    });
    // Cold start: the very first prompt goes out immediately.
    expect(computePacingDelay(withGap, userPlan(), now)).toBe(0);
    // A queued message right after waits the remaining user gap.
    expect(computePacingDelay(withGap, userPlan(), now + 100)).toBe(1900);
  });

  it("user turns pay reading/typing/long-pause simulation, cold start pays nothing", async () => {
    const { computePacingDelay, noteResponseVolume } = await freshPacer();
    const now = 1_000_000;
    noteResponseVolume(100_000);
    const heavy = cfg({
      userTurnGapMs: 0,
      readingPause: { enabled: true, charsPerSec: 300, maxMs: 8000 },
      typingPause: { enabled: true, charsPerSec: 200, maxMs: 10000 },
      longPauseChance: 1,
      longPauseMinMs: 15000,
      longPauseMaxMs: 60000,
      burst: {
        enabled: true,
        gapMs: 180000,
        activeIntervalMs: 400,
        resumeDelayMs: 4000,
      },
    });
    // Cold start: nothing despite every simulation knob being maximal.
    expect(computePacingDelay(heavy, userPlan(400), now)).toBe(0);
    // Warm lane, no burst (after gap): reading cap + typing cap + long pause min.
    const later = computePacingDelay(heavy, userPlan(400), now + 200_000);
    expect(later).toBeGreaterThanOrEqual(15000);
  });

  it("applies a bounded processing pause to machine-fed continuations", async () => {
    const now = 1_000_000;
    for (let i = 0; i < 20; i++) {
      vi.resetModules();
      const fresh = await freshPacer();
      const delay = fresh.computePacingDelay(
        cfg({ processingPause: { enabled: true, minMs: 500, maxMs: 2500 } }),
        machinePlan(),
        now,
      );
      expect(delay).toBeGreaterThanOrEqual(500);
      expect(delay).toBeLessThanOrEqual(2500);
    }
  });

  it("charges no processing pause to machine turns when disabled", async () => {
    const { computePacingDelay } = await freshPacer();
    const now = 1_000_000;
    expect(computePacingDelay(cfg(), machinePlan(), now)).toBe(0);
  });

  it("skips reading and typing simulation for aux requests", async () => {
    const { computePacingDelay, noteResponseVolume } = await freshPacer();
    const now = 1_000_000;
    noteResponseVolume(100_000);
    const heavy = cfg({
      readingPause: { enabled: true, charsPerSec: 300, maxMs: 8000 },
      typingPause: { enabled: true, charsPerSec: 200, maxMs: 10000 },
      longPauseChance: 1,
      longPauseMinMs: 15000,
      longPauseMaxMs: 60000,
    });
    expect(computePacingDelay(heavy, auxPlan(), now)).toBe(0);
  });
});

describe("burst-aware spacing", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  const base: PacingConfig = {
    enabled: true,
    concurrency: "staggered",
    minIntervalMs: 1000,
    minJitterMs: 0,
    maxJitterMs: 0,
    jitterSkew: 1,
    longPauseChance: 0,
    longPauseMinMs: 0,
    longPauseMaxMs: 0,
    readingPause: { enabled: false, charsPerSec: 100, maxMs: 0 },
    typingPause: { enabled: false, charsPerSec: 200, maxMs: 0 },
    processingPause: { enabled: false, minMs: 500, maxMs: 2500 },
    identitySwitch: { enabled: false, minMs: 3000, maxMs: 8000 },
    burst: {
      enabled: true,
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
  };

  it("relaxes the interval inside an active burst", async () => {
    const { computePacingDelay } =
      await import("../../src/lumo-client/pacer.js");
    const now = 1_000_000;
    expect(computePacingDelay(base, machinePlan(), now)).toBe(0);
    // Arrived 100ms after the first dispatch: held to the active interval
    // (400ms after that dispatch), not the full minIntervalMs.
    const second = computePacingDelay(base, machinePlan(), now + 100);
    expect(second).toBe(300);
  });

  it("pays a resume delay after the burst gap elapsed", async () => {
    const { computePacingDelay } =
      await import("../../src/lumo-client/pacer.js");
    const now = 1_000_000;
    computePacingDelay(base, machinePlan(), now);
    // Far past the gap: fresh session, resumeDelay applies.
    const delay = computePacingDelay(
      base,
      machinePlan(),
      now + base.burst.gapMs + 10_000,
    );
    expect(delay).toBe(base.burst.resumeDelayMs);
  });

  it("restores full spacing after a burst ended", async () => {
    const { computePacingDelay } =
      await import("../../src/lumo-client/pacer.js");
    const now = 1_000_000;
    computePacingDelay(base, machinePlan(), now);
    // After the gap the old slot must not leak into the new session.
    const first = computePacingDelay(
      base,
      machinePlan(),
      now + base.burst.gapMs + 10_000,
    );
    expect(first).toBe(base.burst.resumeDelayMs);
    const second = computePacingDelay(
      base,
      machinePlan(),
      now + base.burst.gapMs + 10_000 + first,
    );
    // We are in a new burst (resume delay < gap): second request inside it.
    // But full minInterval? No — new burst is active, so 400 applies.
    expect(second).toBe(400);
  });
});

describe("post-reply minimum delay (minReplyDelayMs)", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  const base = (over: Partial<PacingConfig> = {}): PacingConfig => ({
    enabled: true,
    concurrency: "staggered",
    minIntervalMs: 750,
    minReplyDelayMs: 1000,
    minJitterMs: 0,
    maxJitterMs: 0,
    jitterSkew: 1,
    longPauseChance: 0,
    longPauseMinMs: 0,
    longPauseMaxMs: 0,
    readingPause: { enabled: false, charsPerSec: 100, maxMs: 0 },
    typingPause: { enabled: false, charsPerSec: 200, maxMs: 0 },
    processingPause: { enabled: false, minMs: 500, maxMs: 2500 },
    identitySwitch: { enabled: false, minMs: 3000, maxMs: 8000 },
    burst: {
      enabled: true,
      gapMs: 180000,
      activeIntervalMs: 1500,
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

  it("waits the floor after a long thinking phase even though the interval is satisfied", async () => {
    const { computePacingDelay } =
      await import("../../src/lumo-client/pacer.js");
    const now = 1_000_000;
    // Cold start: the very first dispatch has no reply behind it — no floor.
    const first = computePacingDelay(base(), machinePlan(), now);
    expect(first).toBe(0);
    // 30s later: the dispatch-to-dispatch interval is long gone, but the
    // next request must still wait minReplyDelayMs from now.
    const second = computePacingDelay(base(), machinePlan(), now + 30_000);
    expect(second).toBe(1000);
  });

  it("keeps the full in-burst interval for instant back-to-back rounds", async () => {
    const { computePacingDelay } =
      await import("../../src/lumo-client/pacer.js");
    const cfg = base({ minIntervalMs: 100 });
    const now = 1_000_000;
    computePacingDelay(cfg, machinePlan(), now); // dispatch at now+1000
    const second = computePacingDelay(cfg, machinePlan(), now + 1000);
    expect(second).toBe(1000); // floor from now
    // Third round, instantly after the second dispatch: the burst interval
    // (1500ms dispatch-to-dispatch) is now the binding floor.
    const third = computePacingDelay(cfg, machinePlan(), now + 2000);
    expect(third).toBe(1500);
  });

  it("is off when set to 0", async () => {
    const { computePacingDelay } =
      await import("../../src/lumo-client/pacer.js");
    const now = 1_000_000;
    computePacingDelay(base({ minReplyDelayMs: 0 }), machinePlan(), now);
    const second = computePacingDelay(
      base({ minReplyDelayMs: 0 }),
      machinePlan(),
      now + 30_000,
    );
    expect(second).toBe(0);
  });
});

describe("retry backoff (computeRetryDelay)", () => {
  const retryCfg = (over: Partial<PacingConfig["retry"]> = {}) => ({
    maxAttempts: 3,
    initialDelayMs: 1000,
    maxDelayMs: 30000,
    jitterFraction: 0,
    ...over,
  });

  it("doubles the base delay per attempt", async () => {
    const { computeRetryDelay } =
      await import("../../src/lumo-client/pacer.js");
    expect(computeRetryDelay(retryCfg(), 1)).toBe(1000);
    expect(computeRetryDelay(retryCfg(), 2)).toBe(2000);
    expect(computeRetryDelay(retryCfg(), 3)).toBe(4000);
  });

  it("caps the delay at maxDelayMs", async () => {
    const { computeRetryDelay } =
      await import("../../src/lumo-client/pacer.js");
    expect(computeRetryDelay(retryCfg(), 10)).toBe(30000);
  });

  it("applies symmetric jitter within the fraction", async () => {
    const { computeRetryDelay } =
      await import("../../src/lumo-client/pacer.js");
    const cfg = retryCfg({ jitterFraction: 0.5 });
    const draws = new Set<number>();
    for (let i = 0; i < 40; i++) draws.add(computeRetryDelay(cfg, 1));
    const min = Math.min(...draws);
    const max = Math.max(...draws);
    expect(min).toBeGreaterThanOrEqual(500);
    expect(max).toBeLessThanOrEqual(1500);
    expect(draws.size).toBeGreaterThan(1);
  });

  it("stays within bounds even at attempt 0 overflow", async () => {
    const { computeRetryDelay } =
      await import("../../src/lumo-client/pacer.js");
    const delay = computeRetryDelay(
      retryCfg({ maxDelayMs: 2000, jitterFraction: 0.1 }),
      30,
    );
    expect(delay).toBeGreaterThanOrEqual(1800);
    expect(delay).toBeLessThanOrEqual(2200);
  });
});
