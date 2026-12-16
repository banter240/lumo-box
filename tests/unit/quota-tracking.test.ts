import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { QuotaTracker } from "../../src/auth/accounts/quota-tracker.js";
import {
  QuotaReprobeScanner,
  jittered,
  type ProbeAccount,
} from "../../src/auth/accounts/quota-reprobe.js";
import { decideFailover } from "../../src/auth/accounts/failover.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTracker(): QuotaTracker {
  const dir = mkdtempSync(join(tmpdir(), "lumo-quota-"));
  dirs.push(dir);
  return new QuotaTracker({
    manifestPath: join(dir, "accounts.json"),
    accountsDir: dir,
    legacyVaultPath: join(dir, "vault.enc"),
  });
}

describe("QuotaTracker", () => {
  it("records observations and reports remaining per bucket", () => {
    const t = makeTracker();
    t.observe("a1", { lite: 1000, max: 869, images: 200 });
    const snap = t.snapshot("a1");
    expect(snap.buckets.max.remaining).toBe(869);
    expect(snap.buckets.lite.remaining).toBe(1000);
    expect(snap.buckets.max.updatedAt).toBeGreaterThan(0);
  });

  it("marks depletion and learns a recovery cycle into the ETA", () => {
    const t = makeTracker();
    t.observe("a1", { max: 1 });
    t.markDepleted("a1", "max");
    // ETA before any observed cycle: 24h assumption, learned=false
    const before = t.eta("a1", "max");
    expect(before.readyAt).not.toBeNull();
    expect(before.learned).toBe(false);
    const depletedAt = t.snapshot("a1").buckets.max.updatedAt;

    // Instant recovery (<60s) is treated as noise: no cycle learned
    t.observe("a1", { max: 500 });
    t.markDepleted("a1", "max");
    const stillAssumed = t.eta("a1", "max");
    expect(stillAssumed.learned).toBe(false);
    // depletedAt is re-stamped on each markDepleted call; allow a couple
    // of ms of Date.now() skew rather than asserting the exact 24h.
    expect((stillAssumed.readyAt ?? 0) - depletedAt).toBeGreaterThanOrEqual(
      24 * 60 * 60 * 1000,
    );
    expect((stillAssumed.readyAt ?? 0) - depletedAt).toBeLessThan(
      24 * 60 * 60 * 1000 + 60_000,
    );

    // The images bucket assumes a WEEKLY window (its upstream entitlement
    // is `lumo-weekly-images`), lite/max daily ones assume 24h.
    t.observe("a1", { images: 0 });
    const imgAssumed = t.eta("a1", "images");
    expect(imgAssumed.learned).toBe(false);
    expect(
      (imgAssumed.readyAt ?? 0) -
        (t.snapshot("a1").buckets.images.updatedAt ?? 0),
    ).toBeGreaterThanOrEqual(7 * 24 * 60 * 60 * 1000 - 5_000);

    // Bucket recovered — no ETA while not depleted
    t.observe("a1", { max: 500 });
    expect(t.eta("a1", "max").readyAt).toBeNull();
  });

  it("survives restart (persistence)", () => {
    const dir = mkdtempSync(join(tmpdir(), "lumo-quota-"));
    dirs.push(dir);
    const paths = {
      manifestPath: join(dir, "accounts.json"),
      accountsDir: dir,
      legacyVaultPath: join(dir, "vault.enc"),
    };
    const t1 = new QuotaTracker(paths);
    t1.observe("a1", { max: 42 });
    const t2 = new QuotaTracker(paths);
    expect(t2.snapshot("a1").buckets.max.remaining).toBe(42);
  });

  it("ignores unknown bucket keys and null values", () => {
    const t = makeTracker();
    t.observe("a1", { lite: 5, max: null, weird: 3 } as never);
    const snap = t.snapshot("a1");
    expect(snap.buckets.lite.remaining).toBe(5);
    expect(snap.buckets.max.remaining).toBeNull();
  });
});

describe("decideFailover with depleted candidates", () => {
  const config = { enabled: true, failoverOnQuota: true };
  const accs = [{ id: "a1" }, { id: "a2" }, { id: "a3" }];

  it("skips known-depleted accounts in the round", () => {
    const next = decideFailover(true, {
      config,
      accounts: accs,
      currentId: "a1",
      candidates: [
        { id: "a1", depleted: true },
        { id: "a2", depleted: true },
        { id: "a3", depleted: false },
      ],
    });
    expect(next).toBe("a3");
  });

  it("returns null when everyone is depleted", () => {
    const next = decideFailover(true, {
      config,
      accounts: accs,
      currentId: "a1",
      candidates: accs.map((a) => ({ id: a.id, depleted: true })),
    });
    expect(next).toBeNull();
  });

  it("falls back to plain round-robin without candidates", () => {
    const next = decideFailover(true, {
      config,
      accounts: accs,
      currentId: "a1",
    });
    expect(next).toBe("a2");
  });
});

describe("QuotaReprobeScanner", () => {
  function makeScanner(
    accounts: ProbeAccount[],
    opts: Partial<ConstructorParameters<typeof QuotaReprobeScanner>[0]> = {},
  ) {
    const scanner = new QuotaReprobeScanner({
      intervalMs: 10,
      idleMinutesMin: 1,
      idleMinutesMax: 1,
      idlePollMinutes: 0,
      ...opts,
    });
    scanner.getAccounts = () => accounts;
    return scanner;
  }

  it("stops hunting when a probe finds recovered quota", async () => {
    let recoveredId = "";
    const scanner = makeScanner([
      {
        meta: { id: "a1" } as never,
        probe: async () => ({ max: 5, lite: 10 }),
      },
    ]);
    scanner.onRecovered = (id) => {
      recoveredId = id;
    };
    scanner.startHunt("test");
    await new Promise((r) => setTimeout(r, 80));
    expect(recoveredId).toBe("a1");
    expect(scanner.currentPhase).toBe("idle");
  });

  it("locks after a full failed rotation (cooldown)", async () => {
    let probes = 0;
    const scanner = makeScanner([
      {
        meta: { id: "a1" } as never,
        probe: async () => {
          probes++;
          return { max: 0, lite: 0 };
        },
      },
    ]);
    scanner.startHunt("test");
    await new Promise((r) => setTimeout(r, 80));
    // One probe per rotation with a 1-minute cooldown after: the second
    // probe may not fire within the test window.
    expect(probes).toBe(1);
    expect(scanner.currentPhase).toBe("cooldown");
  });

  it("stands down when the roster empties mid-hunt", async () => {
    let roster: ProbeAccount[] = [
      { meta: { id: "a1" } as never, probe: async () => null },
    ];
    const scanner = makeScanner([]);
    scanner.getAccounts = () => roster;
    scanner.startHunt("test");
    roster = [];
    await new Promise((r) => setTimeout(r, 80));
    expect(scanner.currentPhase).toBe("idle");
  });

  it("startHunt is idempotent (no cursor reset while running)", async () => {
    let probes = 0;
    const scanner = makeScanner([
      {
        meta: { id: "a1" } as never,
        probe: async () => {
          probes++;
          return { max: 0, lite: 0 };
        },
      },
    ]);
    scanner.startHunt("first");
    scanner.startHunt("second"); // must not restart the walk
    await new Promise((r) => setTimeout(r, 100));
    expect(probes).toBe(1);
  });

  it("jittered() stays within human-ish bounds", () => {
    for (let i = 0; i < 200; i++) {
      const v = jittered(60_000);
      expect(v).toBeGreaterThanOrEqual(30_000);
      expect(v).toBeLessThanOrEqual(84_000);
    }
  });
});

import {
  PLAN_SIZES_UNITS,
  PLAN_MULTIPLIERS,
  PLAN_BASE_BASIC_UNITS,
  inferPlan,
} from "../../src/auth/accounts/quota-tracker.js";

describe("plan constants and inference", () => {
  it("derives tier sizes from multipliers, no magic numbers", () => {
    expect(PLAN_BASE_BASIC_UNITS).toBe(100);
    expect(PLAN_MULTIPLIERS.plus).toBe(2 * PLAN_MULTIPLIERS.basic);
    expect(PLAN_MULTIPLIERS.ultra).toBe(5 * PLAN_MULTIPLIERS.plus);
    expect(PLAN_SIZES_UNITS.basic).toBe(100);
    expect(PLAN_SIZES_UNITS.plus).toBe(200);
    expect(PLAN_SIZES_UNITS.ultra).toBe(1000);
  });

  it("infers the largest fitting plan from an observed maximum", () => {
    expect(inferPlan(1000)).toBe("ultra");
    expect(inferPlan(500)).toBe("plus"); // at or above the plus total
    // Mid-window observations sit BELOW the real plan total: 150 on a plus
    // account cannot prove plus — the honest answer is basic (largest plan
    // whose total fits). Exactly the case the manual plan dropdown covers.
    expect(inferPlan(150)).toBe("basic");
    expect(inferPlan(100)).toBe("basic");
    expect(inferPlan(42)).toBe(null); // nothing fits yet (mid-window)
  });

  it("uses the declared plan as the percent denominator before learning", () => {
    const t = makeTracker();
    // Fresh account, no observations: declared ultra gives a denominator.
    const snap = t.snapshot("a1", "ultra");
    expect(snap.buckets.max.denominator).toBe(PLAN_SIZES_UNITS.ultra);
    expect(snap.buckets.max.plan).toBe("ultra");
    // Observations then take over (learned high-water mark > declared floor).
    t.observe("a1", { max: 100 });
    const after = t.snapshot("a1", "basic");
    expect(after.buckets.max.percent).toBe(100);
    expect(after.buckets.max.plan).toBe("basic"); // declared wins over inferred
  });
});

describe("official totals and plan-aware denominators", () => {
  it("official totals from the entitlements explorer beat estimates", () => {
    const t = makeTracker();
    // Fresh account, no observations, no declared plan: unknown.
    expect(t.snapshot("a1").buckets.max.percent).toBeNull();
    // The explorer feeds the OFFICIAL plan total (say Plus max-messages):
    t.observeOfficialTotals("a1", { max: 1000, lite: 1000, images: 200 });
    // ...and a probe observed current remaining (usage elsewhere included):
    t.observe("a1", { max: 335, lite: 999, images: 137 });
    const snap = t.snapshot("a1");
    expect(snap.buckets.max.officialTotal).toBe(1000);
    expect(snap.buckets.max.percent).toBe(34); // 335/1000
    expect(snap.buckets.lite.percent).toBe(100); // 999/1000
    expect(snap.buckets.images.percent).toBe(69); // 137/200
    // The official total also raised the high-water floor:
    expect(snap.buckets.max.maxObserved).toBe(1000);
  });

  it("declared plan floors lite/max but never the weekly image bucket", () => {
    const t = makeTracker();
    t.observe("a1", { max: 335, lite: 999, images: 137 });
    // WITHOUT the plan the denominator is the learned max (the 62% bug):
    const buggy = t.snapshot("a1");
    expect(buggy.buckets.max.percent).toBe(100); // 335/335 observed
    // WITH declared ultra: 335/1000 = 34%
    const fixed = t.snapshot("a1", "ultra");
    expect(fixed.buckets.max.percent).toBe(34);
    expect(fixed.buckets.lite.percent).toBe(100); // 999/1000
    // Images must NOT use the chat plan size as denominator: ultra is
    // 1000 chat units but the weekly image allowance is separate.
    expect(fixed.buckets.images.denominator).toBe(137); // observed only
  });

  it("supports the visionary tier (ultra buckets, smaller API credit)", () => {
    const t = makeTracker();
    t.observe("a1", { max: 900 });
    const snap = t.snapshot("a1", "visionary");
    expect(snap.buckets.max.percent).toBe(90); // 900/1000, same as ultra
    expect(snap.buckets.max.plan).toBe("visionary");
  });

  it("official total survives in the persisted ledger shape", () => {
    const t = makeTracker();
    t.observeOfficialTotals("a1", { max: 1000 });
    t.observe("a1", { max: 100 });
    const snap = t.snapshot("a1");
    expect(snap.buckets.max.officialTotal).toBe(1000);
    expect(snap.buckets.max.percent).toBe(10);
  });
});

import { detectPlanFromEntitlements } from "../../src/auth/accounts/quota-tracker.js";

describe("plan auto-detection from official entitlements", () => {
  it("maps the verified live catalog quantities to tiers", () => {
    // lumoultra2026 standalone: 1000/1000/200, no other products
    expect(
      detectPlanFromEntitlements({
        lite: 1000,
        max: 1000,
        images: 200,
        hasOtherProducts: false,
      }),
    ).toBe("ultra");
    // Visionary bundle: same Lumo quantities PLUS VPN/Pass/Drive switches
    expect(
      detectPlanFromEntitlements({
        lite: 1000,
        max: 1000,
        images: 200,
        hasOtherProducts: true,
      }),
    ).toBe("visionary");
    // lumo2024 plus: 200/200/150
    expect(
      detectPlanFromEntitlements({
        lite: 200,
        max: 200,
        images: 150,
        hasOtherProducts: false,
      }),
    ).toBe("plus");
    // lumobasic2026: 100/100/100
    expect(
      detectPlanFromEntitlements({
        lite: 100,
        max: 100,
        images: 100,
        hasOtherProducts: false,
      }),
    ).toBe("basic");
  });

  it("returns null without the message quantities (free or unknown)", () => {
    expect(
      detectPlanFromEntitlements({
        lite: undefined,
        max: undefined,
        images: undefined,
        hasOtherProducts: false,
      }),
    ).toBeNull();
  });
});
