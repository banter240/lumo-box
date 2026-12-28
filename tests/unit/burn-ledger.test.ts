import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { QuotaTracker } from "../../src/auth/accounts/quota-tracker.js";
import {
  BURN_TICK_MS,
  BURN_TICK_COUNT,
  boxBurnBuckets,
  burnSeriesView,
  recordBurnTick,
  type BurnLedger,
} from "../../src/auth/accounts/burn-ledger.js";
import {
  BURN_GRAPH_CSS,
  MAX_BURN_ZOOM,
  renderBurnGraph,
  renderBurnGraphAll,
} from "../../src/api/routes/burn-graph.js";
import {
  ACCOUNT_BOARD_BIND,
  ACCOUNT_BOARD_CSS,
  renderAccountBoard,
} from "../../src/api/routes/auth-board.js";
import { testAccount } from "../helpers/account-meta.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function makeTracker(): QuotaTracker {
  const dir = mkdtempSync(join(tmpdir(), "lumo-burn-"));
  dirs.push(dir);
  return new QuotaTracker({
    manifestPath: join(dir, "accounts.json"),
    accountsDir: dir,
    legacyVaultPath: join(dir, "vault.enc"),
  });
}

const T0 = 1_800_000_000_000; // aligned to a 5m tick

describe("burn ledger ticks", () => {
  it("buckets records into 5-minute ticks and derives est as drop - box", () => {
    const ledger: BurnLedger = {};
    recordBurnTick(ledger, T0 + 1000, "box", "max");
    recordBurnTick(ledger, T0 + 2000, "box", "max");
    recordBurnTick(ledger, T0 + 3000, "drop", "max", 5);
    const view = burnSeriesView(ledger, T0 + 4000);
    expect(view.ticks).toHaveLength(1);
    expect(view.ticks[0].box.max).toBe(2);
    expect(view.ticks[0].est.max).toBe(3);
  });

  it("a poll with no box turn is pure est (never box burn)", () => {
    const ledger: BurnLedger = {};
    recordBurnTick(ledger, T0, "drop", "lite", 10);
    const view = burnSeriesView(ledger, T0 + 1);
    expect(view.ticks[0].box.lite).toBeUndefined();
    expect(view.ticks[0].est.lite).toBe(10);
  });

  it("a box turn that exceeds the observed drop leaves no est", () => {
    const ledger: BurnLedger = {};
    recordBurnTick(ledger, T0, "box", "max", 3);
    recordBurnTick(ledger, T0, "drop", "max", 1);
    const view = burnSeriesView(ledger, T0 + 1);
    expect(view.ticks[0].est.max).toBeUndefined();
  });

  it("drops ticks outside the 24h window and prunes old storage", () => {
    const ledger: BurnLedger = {};
    recordBurnTick(ledger, T0, "box", "max");
    const later = T0 + 25 * 60 * 60 * 1000;
    recordBurnTick(ledger, later, "box", "lite");
    const view = burnSeriesView(ledger, later);
    expect(view.ticks.map((t) => t.t)).toEqual([
      Math.floor(later / BURN_TICK_MS) * BURN_TICK_MS,
    ]);
    expect(view.to - view.from).toBe((BURN_TICK_COUNT - 1) * BURN_TICK_MS);
    // Retention is 2 windows: the old tick is still stored until 48h pass.
    expect(Object.keys(ledger).length).toBe(2);
    recordBurnTick(ledger, T0 + 49 * 60 * 60 * 1000, "box", "max");
    expect(Object.keys(ledger).length).toBe(2);
  });

  it("maps the usage chunk categories to the billed buckets, never guessing", () => {
    expect(boxBurnBuckets({ applied_limit_category: "max" })).toEqual(["max"]);
    expect(boxBurnBuckets({ applied_limit_category: "lite" })).toEqual([
      "lite",
    ]);
    expect(boxBurnBuckets({ applied_limit_category: "images" })).toEqual([
      "images",
    ]);
    // An image completion can charge the message tier AND the image allowance.
    expect(
      boxBurnBuckets({
        applied_limit_category: "max",
        image_limit_applied: true,
      }),
    ).toEqual(["max", "images"]);
    expect(boxBurnBuckets({ image_limit_applied: true })).toEqual(["images"]);
    expect(boxBurnBuckets({ applied_limit_category: "other" })).toEqual([]);
    expect(boxBurnBuckets({})).toEqual([]);
  });
});

describe("QuotaTracker box burn attribution", () => {
  it("records box turns separately from observed drops and survives restart", () => {
    const t = makeTracker();
    t.observe("a1", { max: 100, lite: 100 });
    t.recordBoxBurn("a1", ["max"], { count: 2 });
    // Observed drop of 5: 2 are box turns, 3 stay estimated.
    t.observe("a1", { max: 95, lite: 100 });
    const view = t.snapshot("a1").burn;
    expect(view.ticks).toHaveLength(1);
    expect(view.ticks[0].box.max).toBe(2);
    expect(view.ticks[0].est.max).toBe(3);

    const t2 = new QuotaTracker({
      manifestPath: t["filePath"].replace(
        /quota-ledger\.json$/,
        "accounts.json",
      ),
      accountsDir: "",
      legacyVaultPath: "",
    });
    const persisted = t2.snapshot("a1").burn;
    expect(persisted.ticks[0].box.max).toBe(2);
    expect(persisted.ticks[0].est.max).toBe(3);
  });

  it("a probe that sees a drop without a box turn records it as estimated", () => {
    const t = makeTracker();
    t.observe("a1", { max: 100 });
    t.observe("a1", { max: 90 });
    const view = t.snapshot("a1").burn;
    expect(view.ticks[0].box.max).toBeUndefined();
    expect(view.ticks[0].est.max).toBe(10);
  });

  it("a fresh snapshot has an empty 24h window, no burn yet", () => {
    const t = makeTracker();
    const view = t.snapshot("never").burn;
    expect(view.ticks).toEqual([]);
    expect(view.to - view.from).toBe((BURN_TICK_COUNT - 1) * BURN_TICK_MS);
  });
});

describe("burn graph rendering", () => {
  it("renders bars per bucket and marks estimated burn separately", () => {
    const ledger: BurnLedger = {};
    recordBurnTick(ledger, T0, "box", "max", 4);
    recordBurnTick(ledger, T0, "drop", "max", 9);
    recordBurnTick(ledger, T0 + BURN_TICK_MS, "box", "lite", 2);
    const html = renderBurnGraph(burnSeriesView(ledger, T0 + 2 * BURN_TICK_MS));
    expect(html).toContain("ab-burn-svg");
    expect(html).toContain("ab-burn-max");
    expect(html).toContain("ab-burn-lite");
    expect(html).toContain("ab-burn-est");
    expect(html).toContain(
      '<span class="ab-burn-stat-lbl">24h Lumo-Box</span><span class="ab-burn-stat-val">max <b class="ab-burn-num-max">4</b>, lite <b class="ab-burn-num-lite">2</b></span>',
    );
    expect(html).toContain("max 4");
    expect(html).toContain("est max 5");
  });

  it("names est per bucket in the tooltip instead of merging max and lite", () => {
    const ledger: BurnLedger = {};
    recordBurnTick(ledger, T0, "drop", "max", 5);
    recordBurnTick(ledger, T0, "drop", "lite", 2);
    recordBurnTick(ledger, T0, "box", "max", 1);
    const html = renderBurnGraph(burnSeriesView(ledger, T0 + 1));
    // Each bucket keeps its own estimate — the tooltip never sums them.
    // est is drop - box per bucket: max 5-1=4, lite 2 untouched.
    expect(html).toContain("max 1 · est max 4 · est lite 2");
    expect(html).not.toContain("est 6");
    expect(html).not.toContain("est 7");
  });

  it("renders an empty-state line without a series or without data", () => {
    expect(renderBurnGraph(undefined)).toContain("No burn history yet.");
    const empty = renderBurnGraph(burnSeriesView(undefined, T0));
    expect(empty).toContain("No burn in the last 24h.");
  });

  it("escapes the bucket labels in tooltips and aria", () => {
    const ledger: BurnLedger = {};
    recordBurnTick(ledger, T0, "box", "images", 1);
    const html = renderBurnGraph(burnSeriesView(ledger, T0 + 1));
    expect(html).not.toMatch(/<title>[^<]*<[a-z]/i);
    expect(html).toContain("images 1");
  });

  it("attributes box turns to the bucket only — no routing labels in the graph", () => {
    const ledger: BurnLedger = {};
    recordBurnTick(ledger, T0, "box", "max", 3);
    recordBurnTick(ledger, T0, "box", "lite", 1);
    const html = renderBurnGraph(burnSeriesView(ledger, T0 + 1));
    // MAX and LITE are the split that matters; the box's own routing label
    // (lumo-max-thinking etc.) is not a Proton model and stays out.
    expect(html).toContain("max 3 · lite 1");
    expect(html).not.toContain("lumo-max-thinking");
    expect(html).not.toContain("ab-burn-model-legend");
    expect(html).not.toContain("data-models");
  });

  it("shows one 48h timeline: 24h of burn, the now marker, 24h of returns", () => {
    const ledger: BurnLedger = {};
    recordBurnTick(ledger, T0, "box", "max", 4);
    recordBurnTick(ledger, T0, "box", "lite", 2);
    const html = renderBurnGraph(burnSeriesView(ledger, T0 + 2 * BURN_TICK_MS));
    // One time axis across the whole window: −24h … now … +24h.
    expect(html.match(/class="ab-burn-axis/g)).toHaveLength(1);
    const labels = html.match(/ab-burn-axis">([\s\S]*?)<\/div>/)?.[1] ?? "";
    expect(labels.match(/<span>([^<]+)<\/span>/g)).toEqual([
      "<span>\u221224h</span>",
      "<span>\u221218h</span>",
      "<span>\u221212h</span>",
      "<span>\u22126h</span>",
      "<span>now</span>",
      "<span>+6h</span>",
      "<span>+12h</span>",
      "<span>+18h</span>",
      "<span>+24h</span>",
    ]);
    // Value axis carries the peak and 0 (plus the midpoint).
    expect(html).toContain('class="ab-burn-yaxis"');
    expect(html).toMatch(/ab-burn-yaxis[\s\S]*<span>6<\/span>/);
    expect(html).toMatch(/ab-burn-yaxis[\s\S]*<span>0<\/span>/);
    // Bars carry a slot + tooltip for the hover readout.
    expect(html).toMatch(
      /data-slot="\d+" data-tip="\d\d:\d\d · max 4 · lite 2 · back \d\d:\d\d"/,
    );
    expect(html).toContain('class="ab-burn-readout"');
    expect(html).toContain(
      "Hover or tap a bar for time, count and when it returns",
    );
    // The plot is a horizontal scroll area with a fixed-width 48h canvas.
    expect(html).toContain('class="ab-burn-scroll"');
    expect(html).toContain('data-ticks="576"');
    expect(html).toContain('viewBox="0 0 576 48"');
    expect(html).toContain('data-now-slot="288"');
    expect(html).toContain('class="ab-burn-now"');
    // The burn tick is mirrored forward 24h later as a return bar.
    expect(html).toContain('class="ab-burn-return ab-burn-max"');
    // max and lite return separately: the future tick names the split.
    expect(html).toMatch(
      /data-slot="\d+" data-tip="\d\d:\d\d · \+6 back · max 4, lite 2"/,
    );
  });

  it("shows the whole 48h in the card by default and zooms in on demand", () => {
    // Default: the canvas fits the card (width 100%, no fixed pixel width,
    // no scrollbar), so every hour of the 48h window is visible unzoomed.
    // Zooming is explicit: wheel or pinch raises the zoom factor.
    const html = renderBurnGraph(burnSeriesView({}, T0 + 1));
    expect(html).not.toContain("min-width:1152px");
    expect(html).not.toContain("data-base-width");
    expect(BURN_GRAPH_CSS).toContain(
      ".ab-burn-canvas { position: relative; width: 100%; }",
    );
    expect(ACCOUNT_BOARD_BIND).toContain(
      "cv.style.minWidth = Math.round(sc.clientWidth * next) + 'px'",
    );
    expect(ACCOUNT_BOARD_BIND).toContain("cv.style.minWidth = ''");
    expect(ACCOUNT_BOARD_BIND).toContain("touchSpread");
  });

  it("hides the scrollbar and keeps the timeline draggable", () => {
    // The native scrollbar is hidden so it does not clip the time axis; the
    // timeline scrolls by dragging (mouse pointer handlers, touch natively).
    expect(BURN_GRAPH_CSS).toContain("scrollbar-width: none;");
    expect(BURN_GRAPH_CSS).toContain("cursor: grab;");
    expect(BURN_GRAPH_CSS).not.toContain("@media (max-width: 760px)");
    expect(ACCOUNT_BOARD_BIND).toContain(
      "sc.scrollLeft = burnDrag.left - (ev.clientX - burnDrag.x)",
    );
    expect(ACCOUNT_BOARD_BIND).toContain("pointerdown");
  });

  it("value axis spans only the bars, not the time axis below them", () => {
    // The axis labels sit on the SVG's 4/48 top pad and 44/48 bar floor;
    // stretched over the whole plot, "0" landed on the time axis.
    expect(BURN_GRAPH_CSS).toContain("align-self: flex-start;");
    expect(BURN_GRAPH_CSS).toContain("height: var(--burn-h);");
    expect(BURN_GRAPH_CSS).toContain(
      "padding-block: calc(var(--burn-h) * 4 / 48);",
    );
  });

  it("zoom keeps its factor across the live refresh and resets to the full day", () => {
    // The refresh replaces the graph markup; the zoom factor is read from
    // the scroll element before and re-applied after, so a mouse-wheel zoom
    // does not snap back to the full day every 10 seconds.
    expect(ACCOUNT_BOARD_BIND).toContain("data-zoom");
    expect(ACCOUNT_BOARD_BIND).toContain("setBurnZoom(sc1, zoom0)");
    expect(ACCOUNT_BOARD_BIND).toContain(
      `var MAX_BURN_ZOOM = ${MAX_BURN_ZOOM};`,
    );
    expect(ACCOUNT_BOARD_BIND).toContain(
      "Math.min(MAX_BURN_ZOOM, Math.max(1, next))",
    );
  });

  it("tells when chat burn comes back and leaves the weekly image bucket off the 24h clock", () => {
    const ledger: BurnLedger = {};
    recordBurnTick(ledger, T0, "box", "max", 4);
    recordBurnTick(ledger, T0, "box", "images", 1);
    const html = renderBurnGraph(burnSeriesView(ledger, T0 + 2 * BURN_TICK_MS));
    // The chat bar names its return time; the image-only tick does not.
    const retAt = T0 + 24 * 60 * 60 * 1000;
    const hh = String(new Date(retAt).getHours()).padStart(2, "0");
    const mm = String(new Date(retAt).getMinutes()).padStart(2, "0");
    expect(html).toContain(`max 4 · images 1 · back ${hh}:${mm}"`);
    const imgOnly: BurnLedger = {};
    recordBurnTick(imgOnly, T0, "box", "images", 1);
    const imgHtml = renderBurnGraph(burnSeriesView(imgOnly, T0 + 1));
    expect(imgHtml).not.toMatch(/back \d\d:\d\d/);
    expect(imgHtml).toContain("img (weekly)");
    expect(imgHtml).toContain("img (weekly)");
    // Only message buckets project into the future half.
    expect(imgHtml).not.toContain("ab-burn-return ab-burn-images");
  });

  it("counts chat quota freed within the next 6h in the caption", () => {
    const ledger: BurnLedger = {};
    const now = T0 + 12 * 60 * 60 * 1000;
    recordBurnTick(ledger, now - 21 * 60 * 60 * 1000, "box", "max", 2); // back in 3h
    recordBurnTick(ledger, now - 2 * 60 * 60 * 1000, "box", "max", 5); // back in 22h
    recordBurnTick(ledger, now - 21 * 60 * 60 * 1000, "box", "images", 7); // weekly
    const html = renderBurnGraph(burnSeriesView(ledger, now));
    // Per bucket: only the max share comes back, and the caption says so.
    expect(html).toContain(
      '<span class="ab-burn-stat-lbl">next 6h back</span><span class="ab-burn-stat-val">max <b class="ab-burn-num-max">2</b></span>',
    );
  });

  it("hatches only estimated past bars and keeps recovery bars solid", () => {
    const ledger: BurnLedger = {};
    recordBurnTick(ledger, T0, "drop", "max", 5);
    const html = renderBurnGraph(burnSeriesView(ledger, T0 + 1));
    // Estimated bars are single rects filled by a 45° hatch pattern in the
    // bucket color, with a solid outline.
    expect(html.match(/class="ab-burn-max ab-burn-est"/g) ?? []).toHaveLength(
      1,
    );
    // Each graph carries its own pattern ids and its bars point at those ids —
    // several account rows render graphs in one document, so a shared id
    // resolves to the first (hidden) graph's pattern and paints nothing.
    const pat = html.match(/<pattern id="(ab-burn-g\d+-max)"/);
    expect(pat).not.toBeNull();
    expect(html).toContain('patternTransform="rotate(45)"');
    expect(html).toContain(
      `class="ab-burn-max ab-burn-est" style="fill:url(#${pat![1]})"`,
    );
    const other = renderBurnGraph(burnSeriesView(ledger, T0 + 1));
    expect(other).not.toContain(`id="${pat![1]}"`);
    expect(BURN_GRAPH_CSS).toContain(
      ".ab-burn-est:not(.ab-burn-return).ab-burn-max { stroke: var(--burn-max); }",
    );
    // The hatch lines carry the bucket color via the stylesheet (presentation
    // attributes do not resolve var()).
    expect(html).toContain('class="ab-burn-hatch ab-burn-hatch-max"');
    expect(BURN_GRAPH_CSS).toContain(
      ".ab-burn-hatch-max { stroke: var(--burn-max); }",
    );
    // Estimated bars are slightly transparent, like the recovery bars.
    expect(BURN_GRAPH_CSS).toContain(
      ".ab-burn-est:not(.ab-burn-return) { fill-opacity: 0.55;",
    );
    // Recovery bars are always solid bucket color, only slightly translucent
    // — the hatch belongs to the estimated share in the past half.
    expect(BURN_GRAPH_CSS).toContain(".ab-burn-return { fill-opacity: 0.55; }");
    // Legend keys mirror the bars: est is a hatched swatch with a solid
    // border, returns is the plain max→lite gradient at full opacity.
    expect(BURN_GRAPH_CSS).toContain(
      "repeating-linear-gradient(45deg, transparent 0 1.5px, var(--card) 1.5px 3px)",
    );
    expect(BURN_GRAPH_CSS).toContain(
      ".ab-burn-key.ab-burn-return { background: linear-gradient(to right, var(--burn-max) 0% 50%, var(--burn-lite) 50% 100%); opacity: 0.55; }",
    );
    // The legend keys carry real background colors (they are HTML i
    // elements, not SVG rects — fill would do nothing on them).
    expect(BURN_GRAPH_CSS).toContain(
      ".ab-burn-key.ab-burn-max { background: var(--burn-max); }",
    );
    // Bucket rules come from QUOTA_BUCKETS: every container gets all four
    // rules, not just the ones someone remembered to spell out.
    for (const b of ["max", "lite", "images"]) {
      expect(BURN_GRAPH_CSS).toContain(
        `.ab-burn-${b} { fill: var(--burn-${b}); }`,
      );
      expect(BURN_GRAPH_CSS).toContain(
        `.ab-burn-key.ab-burn-${b} { background: var(--burn-${b}); }`,
      );
    }
  });

  it("counts a completion charging two buckets in one tick", () => {
    const t = makeTracker();
    t.recordBoxBurn("a1", ["max", "images"]);
    const view = t.snapshot("a1").burn;
    expect(view.ticks[0].box).toEqual({ max: 1, images: 1 });
  });
});

describe("account board detail row", () => {
  it("embeds the burn graph in the account detail row and in the live payload shape", () => {
    const ledger: BurnLedger = {};
    recordBurnTick(ledger, T0, "box", "max", 1);
    const html = renderAccountBoard({
      accounts: [testAccount("a1"), testAccount("a2")],
      activeId: "a1",
      maxAccounts: 3,
      singleMode: false,
      showAddForm: false,
      quota: (id) =>
        id === "a1"
          ? {
              checkedAt: T0,
              buckets: {},
              burn: burnSeriesView(ledger, T0 + 1),
            }
          : null,
      serving: null,
      routing: "account",
    });
    expect(html).toContain('data-burn-for="a1"');
    expect(html).toContain('data-burn-for="a2"');
    expect(html).toContain("ab-burn-svg");
    expect(html).toContain("No burn history yet.");
    const a2 = html.split('data-burn-for="a2"')[1];
    expect(a2).toContain("No burn history yet.");
  });

  it("masks the account uid until it is clicked", () => {
    const html = renderAccountBoard({
      accounts: [testAccount("abcdef-1234-secret")],
      activeId: "abcdef-1234-secret",
      maxAccounts: 1,
      singleMode: true,
      showAddForm: false,
      quota: null,
      serving: null,
      routing: "account",
    });
    expect(html).toContain("ab-uid-reveal");
    expect(html).toContain('data-act="revealuid"');
    // Visible text is the mask; the real uid only rides the data attribute.
    expect(html).toContain(">ab••••••••••••et<");
    expect(html).toContain('data-uid="abcdef-1234-secret"');
    expect(html).toContain('data-mask="ab••••••••••••et"');
  });

  it("renders the solo account with the same table, rank and detail row as multi", () => {
    const ledger: BurnLedger = {};
    recordBurnTick(ledger, T0, "box", "max", 2);
    const html = renderAccountBoard({
      accounts: [testAccount("a1")],
      activeId: "a1",
      maxAccounts: 1,
      singleMode: true,
      showAddForm: false,
      quota: () => ({
        checkedAt: T0,
        buckets: {},
        burn: burnSeriesView(ledger, T0 + 1),
      }),
      serving: null,
      routing: "account",
    });
    expect(html).toContain('class="accounts ab-root"');
    expect(html).toContain('<span class="acct-count">1 / 1</span>');
    expect(html).toContain(
      '<div class="acct-head"><span>Accounts · quota &amp; reservation</span>',
    );
    expect(html).toContain('data-burn-for="a1"');
    expect(html).toContain(
      '<span class="ab-burn-stat-lbl">24h Lumo-Box</span><span class="ab-burn-stat-val">max <b class="ab-burn-num-max">2</b></span>',
    );
    // Same table shape as multi: rank, expandable detail row, no burn-row.
    expect(html).toContain("ab-rank");
    expect(html).toContain('class="ab-detail"');
    expect(html).toContain('data-act="toggle"');
    expect(html).not.toContain("ab-add-hint");
    expect(html).not.toContain("addAccountBtn");
    // Roster actions and controls that need several accounts stay hidden;
    // rename works on a lone account.
    expect(html).not.toContain('data-act="up"');
    expect(html).not.toContain('data-act="down"');
    expect(html).not.toContain('data-act="use"');
    expect(html).not.toContain('data-act="primary"');
    expect(html).not.toContain('data-act="serve"');
    expect(html).not.toContain('data-act="remove"');
    expect(html).toContain('data-act="rename"');
    // Log out is the detail-row action for a lone account too.
    expect(html).toContain('data-act="logout"');
    expect(html).not.toContain('id="logout"');
    // Floors and the failover toggle work in both modes.
    expect(html).toContain("usage-floor-input");
    expect(html).toContain("usage-failover-input");
    // A lone account has nothing to add up — no all-accounts graph.
    expect(html).not.toContain("data-burn-all");
  });

  it("groups stacked slices by bucket first, then account", () => {
    const ledgers: Record<string, BurnLedger> = { a1: {}, a2: {} };
    recordBurnTick(ledgers.a1, T0, "box", "max", 2);
    recordBurnTick(ledgers.a1, T0, "box", "lite", 1);
    recordBurnTick(ledgers.a2, T0, "box", "max", 3);
    recordBurnTick(ledgers.a2, T0, "box", "lite", 4);
    const all = renderBurnGraphAll([
      { label: "RA", series: burnSeriesView(ledgers.a1, T0 + 1) },
      { label: "LU", series: burnSeriesView(ledgers.a2, T0 + 1) },
    ]);
    const order = [
      ...all.matchAll(/data-bucket="(max|lite|images)"[^>]*data-acct="(\d)"/g),
    ].map((m) => `${m[1]}:${m[2]}`);
    // Burn half: max 0, max 1, lite 0, lite 1 — then the returns in the same order.
    expect(order.slice(0, 4)).toEqual(["max:0", "max:1", "lite:0", "lite:1"]);
    expect(order.slice(4)).toEqual(["max:0", "max:1", "lite:0", "lite:1"]);
  });

  it("projects estimated returns of every account, not only box turns", () => {
    const ledgers: Record<string, BurnLedger> = { a1: {}, a2: {} };
    // Both accounts only have estimated (drop) burn — no box turns at all.
    recordBurnTick(ledgers.a1, T0, "drop", "max", 2);
    recordBurnTick(ledgers.a2, T0, "drop", "max", 3);
    const layer = (label: string, id: string) => ({
      label,
      series: burnSeriesView(ledgers[id], T0 + 1),
    });
    const all = renderBurnGraphAll([layer("RA", "a1"), layer("LU", "a2")]);
    // The future half carries a bar per account, so a chip can pick one out.
    expect(all).toContain(
      'class="ab-burn-return ab-burn-max" data-bucket="max" data-return="1" data-est="1" data-acct="0"',
    );
    expect(all).toContain(
      'class="ab-burn-return ab-burn-max" data-bucket="max" data-return="1" data-est="1" data-acct="1"',
    );
    expect(all).toContain("+5 back");
  });

  it("stacks all accounts into one graph with per-account slices and chips", () => {
    const ledgers: Record<string, BurnLedger> = { a1: {}, a2: {} };
    recordBurnTick(ledgers.a1, T0, "box", "max", 2);
    recordBurnTick(ledgers.a2, T0, "box", "max", 3);
    recordBurnTick(ledgers.a2, T0, "box", "lite", 1);
    const quota = (id: string) => ({
      checkedAt: T0,
      buckets: {},
      burn: burnSeriesView(ledgers[id], T0 + 1),
    });
    const html = renderAccountBoard({
      accounts: [
        testAccount("a1", { label: "RA" }),
        testAccount("a2", { label: "LU" }),
      ],
      activeId: "a1",
      maxAccounts: 3,
      singleMode: false,
      showAddForm: false,
      quota,
      serving: null,
      routing: "account",
    });
    const all = html.split("data-burn-all")[1] ?? "";
    // Bars add up: RA 2 + LU 3 = one 5-high max bar, LU's lite 1 beside it.
    expect(all).toContain(
      '<span class="ab-burn-stat-lbl">24h Lumo-Box</span><span class="ab-burn-stat-val">max <b class="ab-burn-num-max">5</b>, lite <b class="ab-burn-num-lite">1</b></span>',
    );
    // Slices keep their account, so a chip can dim the rest.
    expect(all).toContain('data-acct="0"');
    expect(all).toContain('data-acct="1"');
    expect(all).toContain(
      'class="ab-burn-chip ab-burn-acct-chip" tabindex="0" role="button" aria-pressed="false" data-dim="acct" data-value="0">RA<',
    );
    expect(all).toContain(
      'class="ab-burn-chip ab-burn-acct-chip" tabindex="0" role="button" aria-pressed="false" data-dim="acct" data-value="1">LU<',
    );
    // Hover text names the accounts in the stacked tick.
    expect(all).toMatch(
      /data-tip="[^"]*· max 5 · lite 1 · RA max 2 · LU max 3, lite 1/,
    );
    // The combined graph swaps in place like the per-account ones.
    expect(ACCOUNT_BOARD_BIND).toContain("d.burnAll");
    expect(ACCOUNT_BOARD_BIND).toContain("ab-slice-dim");
  });
});

describe("burn graph legend chips and zoom-out", () => {
  it("tags every slice with bucket, est/return and makes every legend key a chip", () => {
    const ledger: BurnLedger = {};
    recordBurnTick(ledger, T0, "box", "max", 2);
    recordBurnTick(ledger, T0, "drop", "lite", 1);
    const html = renderBurnGraph(burnSeriesView(ledger, T0 + 1));
    // Slices carry what the chips filter on.
    expect(html).toContain('data-bucket="max"');
    expect(html).toContain('data-bucket="lite" data-est="1"');
    expect(html).toContain('data-bucket="max" data-return="1"');
    // Every legend key is a chip with its filter kind.
    for (const [dim, value] of [
      ["bucket", "max"],
      ["bucket", "lite"],
      ["bucket", "images"],
      ["est", "1"],
      ["return", "1"],
    ]) {
      expect(html).toContain(
        `class="ab-burn-chip" tabindex="0" role="button" aria-pressed="false" data-dim="${dim}" data-value="${value}"`,
      );
    }
    // The legend names its groups and the hover readout paints the bucket
    // counts in their bucket colors, one segment per tooltip part.
    expect(BURN_GRAPH_CSS).toContain(".ab-burn-legend-lbl");
    expect(html).toContain('<span class="ab-burn-legend-lbl">buckets</span>');
    expect(html).toContain('<span class="ab-burn-legend-lbl">shading</span>');
    expect(ACCOUNT_BOARD_BIND).toContain("function burnSegText");
    expect(ACCOUNT_BOARD_BIND).toContain("ab-burn-rd-seg");
    expect(ACCOUNT_BOARD_BIND).toContain("'ab-burn-num-' + w");
    // The board script dispatches on those kinds and dims non-matching slices.
    expect(ACCOUNT_BOARD_BIND).toContain("function chipMatch");
    expect(ACCOUNT_BOARD_BIND).not.toContain("data-models");
    expect(ACCOUNT_BOARD_BIND).toContain(
      "slices[i].classList.toggle('ab-slice-dim', groups.length > 0 && !hit)",
    );
    // Matching slices are raised to full strength while the rest is dimmed.
    expect(ACCOUNT_BOARD_BIND).toContain(
      "slices[i].classList.toggle('ab-slice-hit', hit)",
    );
    expect(BURN_GRAPH_CSS).toContain(
      ".ab-burn rect.ab-slice-hit { opacity: 1; fill-opacity: 1; }",
    );
  });

  it("pins clicked chips and combines them: same kind either, kinds narrow", () => {
    const ledger: BurnLedger = {};
    recordBurnTick(ledger, T0, "box", "max", 2);
    recordBurnTick(ledger, T0, "box", "lite", 3);
    const html = renderBurnGraph(burnSeriesView(ledger, T0 + 1));
    // Chips start unpinned and carry the pressed state that pins them.
    expect(html).toContain('aria-pressed="false"');
    expect(html).not.toContain('aria-pressed="true"');
    // A click toggles the pin and shows the pinned selection.
    expect(ACCOUNT_BOARD_BIND).toContain("function toggleChip");
    expect(ACCOUNT_BOARD_BIND).toContain(
      "chip.setAttribute('aria-pressed', on ? 'false' : 'true')",
    );
    // Pinned chips of one kind combine as OR, different kinds as AND.
    expect(ACCOUNT_BOARD_BIND).toContain("function chipHit");
    expect(ACCOUNT_BOARD_BIND).toContain("if(groups[j].dim === dim)");
    // Keyboard activation works like a click.
    expect(ACCOUNT_BOARD_BIND).toContain("ev.key !== 'Enter'");
    expect(ACCOUNT_BOARD_BIND).toContain("toggleChip(chip)");
    // Pinned chips survive the 10s refresh like zoom and scroll.
    expect(ACCOUNT_BOARD_BIND).toContain("chipKey(oldChips[p])");
    expect(ACCOUNT_BOARD_BIND).toContain(
      "chips[c].setAttribute('aria-pressed', 'true')",
    );
    // Pinned chips are visibly marked.
    expect(BURN_GRAPH_CSS).toContain('.ab-burn-chip[aria-pressed="true"]');
  });

  it("clears all pinned chips with a button that only shows while any is pinned", () => {
    const html = renderBurnGraph(burnSeriesView({}, T0 + 1));
    expect(html).toContain(
      'class="ab-burn-clear" title="Clear the pinned legend chips"',
    );
    expect(BURN_GRAPH_CSS).toContain(".ab-burn-clear { display: none;");
    expect(BURN_GRAPH_CSS).toContain(
      ".ab-has-pins .ab-burn-clear { display: inline-block; }",
    );
    expect(ACCOUNT_BOARD_BIND).toContain("function clearChips");
    expect(ACCOUNT_BOARD_BIND).toContain("closest('.ab-burn-clear')");
    expect(ACCOUNT_BOARD_BIND).toContain(
      "graph.classList.toggle('ab-has-pins', pins > 0)",
    );
    expect(ACCOUNT_BOARD_BIND).toContain(
      "chips[i].setAttribute('aria-pressed', 'false')",
    );
  });

  it("has a corner zoom-out button that only shows while zoomed", () => {
    const html = renderBurnGraph(burnSeriesView({}, T0 + 1));
    expect(html).toContain('class="ab-burn-zoomout"');
    expect(BURN_GRAPH_CSS).toContain(".ab-burn-zoomout { display: none;");
    expect(BURN_GRAPH_CSS).toContain(
      ".ab-burn-scroll[data-zoom] + .ab-burn-zoomout { display: block; }",
    );
    // Clicking it resets the zoom to the full 48h.
    expect(ACCOUNT_BOARD_BIND).toContain("closest('.ab-burn-zoomout')");
    expect(ACCOUNT_BOARD_BIND).toContain("setBurnZoom(sc, 1)");
  });
});

describe("account board active row corners", () => {
  it("rounds the active row's bottom cells when it is the last row", () => {
    // The table clips its 10px radius; a green frame on the last row would be
    // cut off at the corners unless the cells carry the inner radius (9px).
    expect(ACCOUNT_BOARD_CSS).toContain(
      ":has(+ .ab-detail[hidden]) td:last-child { border-bottom-right-radius: 9px; }",
    );
    // The left corner only belongs to the lone account of the single board.
    expect(ACCOUNT_BOARD_CSS).toContain(
      ".ab-table tbody > .ab-row:first-child.ab-active:not(:has(~ .ab-row)):has(+ .ab-detail[hidden]) td:first-child { border-bottom-left-radius: 9px; }",
    );
    expect(ACCOUNT_BOARD_CSS).toContain(":not(:has(~ .ab-row))");
  });
});

describe("account board inline script", () => {
  it("parses as valid JavaScript (live burn refresh)", () => {
    expect(() => new Function(ACCOUNT_BOARD_BIND)).not.toThrow();
  });
});
