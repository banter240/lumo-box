import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { QuotaTracker } from "../../src/auth/accounts/quota-tracker.js";
import {
  QuotaReprobeScanner,
  grownCooldownMs,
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

  it("arms a resume-lock at the floor and unlocks at the resume target", () => {
    const t = makeTracker();
    // officialTotal 1000 fed by the entitlements explorer; resume 40%
    t.observeOfficialTotals("a1", { lite: 1000 });
    t.observe(
      "a1",
      { lite: 500 },
      { floors: { lite: 2 }, resumePercent: { lite: 40 } },
    );
    expect(t.isBucketLocked("a1", "lite")).toBe(false);
    // sink to the floor -> lock arms, target = ceil(40% of 1000) = 400
    t.observe(
      "a1",
      { lite: 2 },
      { floors: { lite: 2 }, resumePercent: { lite: 40 } },
    );
    expect(t.isBucketLocked("a1", "lite")).toBe(true);
    expect(t.snapshot("a1").buckets.lite.resumeTarget).toBe(400);
    // trickle does not unlock
    t.observe(
      "a1",
      { lite: 50 },
      { floors: { lite: 2 }, resumePercent: { lite: 40 } },
    );
    expect(t.isBucketLocked("a1", "lite")).toBe(true);
    // reaching the target unlocks
    t.observe(
      "a1",
      { lite: 400 },
      { floors: { lite: 2 }, resumePercent: { lite: 40 } },
    );
    expect(t.isBucketLocked("a1", "lite")).toBe(false);
    expect(t.snapshot("a1").buckets.lite.resumeTarget).toBeNull();
  });

  it("recomputes a lock armed before the official total was known (fresh depleted Visionary)", () => {
    const t = makeTracker();
    // Fresh account added already depleted: first probe sees max=0 and
    // arms the lock BEFORE the entitlements explorer has fed a total.
    t.observe("a1", { max: 0 }, { resumePercent: { max: 40 } });
    expect(t.isBucketLocked("a1", "max")).toBe(true);
    expect(t.snapshot("a1").buckets.max.resumeTarget).toBe(1);
    // Explorer arrives with the Visionary total: target must follow to
    // 40% of 1000 = 400, not stay stuck at floor+1.
    t.observeOfficialTotals("a1", { max: 1000, lite: 1000, images: 200 });
    expect(t.snapshot("a1").buckets.max.resumeTarget).toBe(400);
    // A later observation's floor/pct change also retargets a standing lock.
    t.observe(
      "a1",
      { max: 0 },
      { floors: { max: 5 }, resumePercent: { max: 50 } },
    );
    expect(t.snapshot("a1").buckets.max.resumeTarget).toBe(500);
  });

  it("recomputes from the high-water mark when the lock armed before it was set", () => {
    const t = makeTracker();
    t.markDepleted("a1", "max", { resumePercent: 40 });
    expect(t.snapshot("a1").buckets.max.resumeTarget).toBe(1);
    t.observeOfficialTotals("a1", { max: 869 });
    expect(t.snapshot("a1").buckets.max.resumeTarget).toBe(348);
  });

  it("locks on real 429 depletion even without a floor", () => {
    const t = makeTracker();
    t.observeOfficialTotals("a1", { max: 869 });
    t.markDepleted("a1", "max", { resumePercent: 40 });
    expect(t.isBucketLocked("a1", "max")).toBe(true);
    // fallback unlock just above the floor when no total is known
    expect(t.snapshot("a1").buckets.max.resumeTarget).toBe(348);
  });

  it("unlocks just above the floor when no official total was ever seen", () => {
    const t = makeTracker();
    t.observe(
      "a1",
      { lite: 1 },
      { floors: { lite: 1 }, resumePercent: { lite: 40 } },
    );
    expect(t.isBucketLocked("a1", "lite")).toBe(true);
    expect(t.snapshot("a1").buckets.lite.resumeTarget).toBe(2);
    t.observe(
      "a1",
      { lite: 2 },
      { floors: { lite: 1 }, resumePercent: { lite: 40 } },
    );
    expect(t.isBucketLocked("a1", "lite")).toBe(false);
  });

  it("keeps each bucket's lock independent", () => {
    const t = makeTracker();
    t.observeOfficialTotals("a1", { lite: 1000, max: 800 });
    t.observe(
      "a1",
      { lite: 0, max: 0 },
      { floors: { lite: 1, max: 1 }, resumePercent: { lite: 40, max: 40 } },
    );
    expect(t.isBucketLocked("a1", "lite")).toBe(true);
    expect(t.isBucketLocked("a1", "max")).toBe(true);
    // lite recovers via trickle to 400; max stays locked at 1
    t.observe(
      "a1",
      { lite: 400, max: 1 },
      { floors: { lite: 1, max: 1 }, resumePercent: { lite: 40, max: 40 } },
    );
    expect(t.isBucketLocked("a1", "lite")).toBe(false);
    expect(t.isBucketLocked("a1", "max")).toBe(true);
  });

  it("marks depletion and stamps recovery", () => {
    const t = makeTracker();
    t.observe("a1", { max: 1 });
    t.markDepleted("a1", "max");
    // Depleted bucket is stamped; recovery clears the depletion stamp
    // (quota trickles back per-message — there is no single "ready"
    // moment worth predicting, so no ETA exists anymore).
    t.observe("a1", { max: 500 });
    expect(t.isBucketLocked("a1", "max")).toBe(false);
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

  it("cooldowns grow on consecutive fruitless rotations, capped at 15 min", () => {
    const d = (n: number) => grownCooldownMs(60_000, n);
    expect(d(1)).toBe(60_000);
    expect(d(2)).toBe(90_000);
    expect(d(3)).toBe(135_000);
    expect(d(10)).toBe(15 * 60_000); // capped
    // monotonic non-decreasing
    for (let n = 1; n < 10; n++) expect(d(n + 1)).toBeGreaterThanOrEqual(d(n));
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

import { inferPlan } from "../../src/auth/accounts/quota-tracker.js";
import {
  PLAN_BUCKET_TOTALS,
  extractCatalogTotals,
} from "../../src/auth/accounts/plans.js";
import { feedPlanCatalogTotals } from "../../src/auth/accounts/quota-tracker.js";

describe("plan constants and inference", () => {
  it("carries the verified live plan matrix", () => {
    // Verified against payments/v6/plans/entitlements — anonymous dump,
    // 2026-12-17: basic(lumobasic2026)=100/100/100, plus(lumo2024)=
    // 200/200/150, ultra(lumoultra2026)=1000/1000/200, visionary=
    // 1000/1000/200. Chat buckets follow the multiplier chain from
    // PLAN_BASE_TOTALS; images stay explicit catalog observations.
    expect(PLAN_BUCKET_TOTALS.basic).toEqual({
      lite: 100,
      max: 100,
      images: 100,
    });
    expect(PLAN_BUCKET_TOTALS.plus).toEqual({
      lite: 200,
      max: 200,
      images: 150,
    });
    expect(PLAN_BUCKET_TOTALS.ultra).toEqual({
      lite: 1000,
      max: 1000,
      images: 200,
    });
    // Visionary shares Ultra's usage buckets (only API credits differ).
    expect(PLAN_BUCKET_TOTALS.visionary).toEqual(PLAN_BUCKET_TOTALS.ultra);
    // The STATIC snapshot is fallback-only now; a live catalog feed
    // overrides it without a code change (rescale-proof detection).
    const rows = extractCatalogTotals({
      Plans: [
        {
          Name: "lumoultra2026",
          Entitlements: [
            { Name: "lumo-lite-model-daily-messages", Quantity: 2000 },
            { Name: "lumo-max-model-daily-messages", Quantity: 1000 },
            { Name: "lumo-weekly-images", Quantity: 200 },
          ],
        },
        { Name: "lumobiz2025", Entitlements: [] },
      ],
      Addons: [],
    });
    expect(rows.ultra).toEqual({ lite: 2000, max: 1000, images: 200 });
    expect(rows.visionary).toBeUndefined(); // not present in this payload
    // Feed the tracker and confirm detection follows the live rows
    // (2000 lite would not fit the static ultra row).
    feedPlanCatalogTotals(rows);
    expect(
      detectPlanFromEntitlements({
        lite: 2000,
        max: 1000,
        images: 200,
        hasOtherProducts: false,
      }),
    ).toBe("ultra");
  });

  it("infers the largest fitting plan from an observed maximum", () => {
    expect(inferPlan(1000)).toBe("ultra");
    expect(inferPlan(500)).toBe("plus"); // at or above the plus total
    // Mid-window observations sit BELOW the real plan total: 150 cannot
    // prove plus — the honest answer is basic (largest plan whose total
    // fits).
    expect(inferPlan(150)).toBe("basic");
    expect(inferPlan(100)).toBe("basic");
    expect(inferPlan(42)).toBe(null); // nothing fits yet (mid-window)
  });

  it("keeps the denominator plan-independent", () => {
    const t = makeTracker();
    // Fresh account: no denominator, honest nulls.
    const snap = t.snapshot("a1");
    expect(snap.buckets.max.denominator).toBeNull();
    expect(snap.buckets.max.plan).toBeNull();
    // Observations establish the learned high-water mark, but percent
    // stays honest-null until the official total arrives: the
    // high-water mark is a lower bound, never a denominator.
    t.observe("a1", { max: 100 });
    const after = t.snapshot("a1");
    expect(after.buckets.max.percent).toBeNull();
    // The official total takes over as the only percent basis.
    t.observeOfficialTotals("a1", { max: 1000 });
    expect(t.snapshot("a1").buckets.max.percent).toBe(10);
  });
});

describe("official totals and plan-aware denominators", () => {
  it("official totals from the entitlements explorer beat estimates", () => {
    const t = makeTracker();
    // Fresh account: unknown.
    expect(t.snapshot("a1").buckets.max.percent).toBeNull();
    // The explorer feeds the official plan total:
    t.observeOfficialTotals("a1", { max: 1000, lite: 1000, images: 200 });
    // ...and a probe observed current remaining:
    t.observe("a1", { max: 335, lite: 999, images: 137 });
    const snap = t.snapshot("a1");
    expect(snap.buckets.max.officialTotal).toBe(1000);
    expect(snap.buckets.max.percent).toBe(34); // 335/1000
    expect(snap.buckets.lite.percent).toBe(100); // 999/1000
    expect(snap.buckets.images.percent).toBe(69); // 137/200
    // The official total also raised the high-water floor:
    expect(snap.buckets.max.maxObserved).toBe(1000);
  });

  it("official totals floor every bucket equally", () => {
    const t = makeTracker();
    t.observe("a1", { max: 335, lite: 999, images: 137 });
    // Without an official total percent stays null (honest unknown):
    // the learned high-water mark is a lower bound, so remaining/maxObserved
    // would lie at 100 on a partially spent account (the fresh-login bug).
    const buggy = t.snapshot("a1");
    expect(buggy.buckets.max.percent).toBeNull(); // unknown, not 335/335
    // The official total heals it: 335/1000 = 34%
    t.observeOfficialTotals("a1", { max: 1000, lite: 1000, images: 200 });
    const fixed = t.snapshot("a1");
    expect(fixed.buckets.max.percent).toBe(34);
    expect(fixed.buckets.lite.percent).toBe(100); // 999/1000
    // Images get their OWN official total, never a chat-plan size.
    expect(fixed.buckets.images.percent).toBe(69); // 137/200
    expect(fixed.buckets.images.denominator).toBe(200);
  });

  it("infers the plan label from the learned high-water mark", () => {
    const t = makeTracker();
    t.observeOfficialTotals("a1", { max: 1000 });
    t.observe("a1", { max: 900 });
    const snap = t.snapshot("a1");
    expect(snap.buckets.max.percent).toBe(90); // 900/1000, ultra and visionary share the buckets
    expect(snap.buckets.max.plan).toBe("ultra"); // largest plan whose total fits 1000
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
    // Detection keys on MAX (ultra.max=1000, unchanged by the chain);
    // a rescaled HELD lite (core/v5/entitlements reports 2000 while
    // max stays 1000) must not break tier recognition.
    expect(
      detectPlanFromEntitlements({
        lite: 2000,
        max: 1000,
        images: 200,
        hasOtherProducts: true,
      }),
    ).toBe("visionary");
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

import {
  isBucketDepletedForBox,
  bucketForModelTier,
} from "../../src/auth/accounts/plans.js";

describe("reservation floors (usage budget)", () => {
  it("counts quota at/below the floor as depleted for the box", () => {
    // Floor 50: remaining 50 is depleted FOR THE BOX (reserved), 51 usable.
    expect(isBucketDepletedForBox({ remaining: 50 }, 50)).toBe(true);
    expect(isBucketDepletedForBox({ remaining: 51 }, 50)).toBe(false);
    // Zero floor = classic behavior: only a true zero is depleted.
    expect(isBucketDepletedForBox({ remaining: 0 }, 0)).toBe(true);
    expect(isBucketDepletedForBox({ remaining: 1 }, 0)).toBe(false);
    expect(isBucketDepletedForBox({ remaining: 0 }, undefined)).toBe(true);
    expect(isBucketDepletedForBox({ remaining: 1 }, undefined)).toBe(false);
    // Null remaining (unlimited/unseen) is never depleted.
    expect(isBucketDepletedForBox({ remaining: null }, 500)).toBe(false);
    expect(isBucketDepletedForBox(null, 500)).toBe(false);
  });

  it("maps model tiers to the bucket they bill against", () => {
    expect(bucketForModelTier("lumo-lite")).toBe("lite");
    // auto / lumo-max / apertus all bill max (the conservative bucket).
    expect(bucketForModelTier("lumo-max")).toBe("max");
    expect(bucketForModelTier("auto")).toBe("max");
    expect(bucketForModelTier("apertus-15")).toBe("max");
  });
});

describe("QuotaTracker refreshing detection", () => {
  it("marks a bucket refreshing when an observation shows remaining RISING", () => {
    const t = makeTracker();
    t.observe("a1", { lite: 100 });
    expect(t.isBucketRefreshing("a1", "lite")).toBe(false);
    t.observe("a1", { lite: 102 });
    expect(t.isBucketRefreshing("a1", "lite")).toBe(true);
    expect(t.snapshot("a1").buckets.lite.refreshing).toBe(true);
  });

  it("clears refreshing on a falling or equal observation", () => {
    const t = makeTracker();
    t.observe("a1", { lite: 100 });
    t.observe("a1", { lite: 102 });
    expect(t.isBucketRefreshing("a1", "lite")).toBe(true);
    // Equal: trickle paused → not refreshing anymore
    t.observe("a1", { lite: 102 });
    expect(t.isBucketRefreshing("a1", "lite")).toBe(false);
    // Rising again
    t.observe("a1", { lite: 103 });
    expect(t.isBucketRefreshing("a1", "lite")).toBe(true);
    // Falling (own turn or another box drained): definitely not refreshing
    t.observe("a1", { lite: 101 });
    expect(t.isBucketRefreshing("a1", "lite")).toBe(false);
  });

  it("survives restarts (persisted in the ledger)", () => {
    const dir = mkdtempSync(join(tmpdir(), "lumo-quota-"));
    dirs.push(dir);
    const paths = {
      manifestPath: join(dir, "accounts.json"),
      accountsDir: dir,
      legacyVaultPath: join(dir, "vault.enc"),
    };
    const t = new QuotaTracker(paths);
    t.observe("a1", { lite: 50 });
    t.observe("a1", { lite: 60 });
    expect(t.isBucketRefreshing("a1", "lite")).toBe(true);
    const t2 = new QuotaTracker(paths);
    expect(t2.isBucketRefreshing("a1", "lite")).toBe(true);
    // tolerant read backfills null as not refreshing
    const t3 = new QuotaTracker(paths);
    t3.observe("fresh", { lite: 10 });
    expect(t3.isBucketRefreshing("fresh", "lite")).toBe(false);
  });
});

describe("QuotaTracker — null means no limit (business plans)", () => {
  function makeTracker() {
    const dir = mkdtempSync(join(tmpdir(), "lumo-quota-"));
    dirs.push(dir);
    const paths = {
      manifestPath: join(dir, "accounts.json"),
      accountsDir: dir,
      legacyVaultPath: join(dir, "vault.enc"),
    };
    return new QuotaTracker(paths);
  }

  it("marks a bucket unlimited on an explicit null observation", () => {
    const t = makeTracker();
    t.observe("biz", { max: null, lite: null });
    const snap = t.snapshot("biz");
    expect(snap.buckets.max.unlimited).toBe(true);
    expect(snap.buckets.lite.unlimited).toBe(true);
    expect(snap.buckets.max.remaining).toBeNull();
  });

  it("unlimited survives restarts via the persisted ledger", () => {
    const dir = mkdtempSync(join(tmpdir(), "lumo-quota-"));
    dirs.push(dir);
    const paths = {
      manifestPath: join(dir, "accounts.json"),
      accountsDir: dir,
      legacyVaultPath: join(dir, "vault.enc"),
    };
    new QuotaTracker(paths).observe("biz", { max: null });
    const t2 = new QuotaTracker(paths);
    expect(t2.snapshot("biz").buckets.max.unlimited).toBe(true);
  });

  it("a finite observation clears the unlimited flag again", () => {
    const t = makeTracker();
    t.observe("biz", { max: null });
    t.observe("biz", { max: 100 });
    const b = t.snapshot("biz").buckets.max;
    expect(b.unlimited).toBe(false);
    expect(b.remaining).toBe(100);
  });

  it("markDepleted never arms on an unlimited bucket", () => {
    const t = makeTracker();
    t.observe("biz", { max: null });
    t.markDepleted("biz", "max", { floor: 0, resumePercent: 40 });
    const b = t.snapshot("biz").buckets.max;
    expect(b.unlimited).toBe(true);
    expect(b.lockedAt).toBeNull();
    expect(b.remaining).toBeNull();
  });

  it("old ledgers without the flag backfill as not unlimited", () => {
    const dir = mkdtempSync(join(tmpdir(), "lumo-quota-"));
    dirs.push(dir);
    writeFileSync(
      join(dir, "quota-ledger.json"),
      JSON.stringify({
        accounts: {
          legacy: {
            buckets: {
              max: {
                remaining: 50,
                updatedAt: 1,
                depletedAt: null,
                recoveredAt: null,
                maxObserved: 50,
                officialTotal: null,
                lockedAt: null,
                resumeTarget: null,
                refreshingAt: null,
              },
            },
          },
        },
      }),
    );
    const t = new QuotaTracker({
      manifestPath: join(dir, "accounts.json"),
      accountsDir: dir,
      legacyVaultPath: join(dir, "vault.enc"),
    });
    expect(t.snapshot("legacy").buckets.max.unlimited).toBe(false);
  });
});
