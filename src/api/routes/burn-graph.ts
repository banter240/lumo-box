/**
 * Inline SVG quota-burn timeline for an account's detail row: 5-minute ticks
 * across −24h … now … +24h, stacked by bucket. Left of the "now" marker is
 * burn: solid bars are box turns (exact — the box routes them); hatched bars
 * are the estimated share (observed drops no box turn explains). Right of
 * the marker is the same burn read forward: Proton frees each chat message
 * exactly 24h after it was sent, so a tick at age a returns at +24h − a.
 * That is why one 48h window is enough: the future half answers "when does
 * the quota come back" without a second chart. The weekly image allowance
 * does not run on the 24h clock and is left out of the projection.
 */

import {
  BURN_TICK_COUNT,
  BURN_WINDOW_MS,
  burnWindowStart,
  type BurnSeriesView,
  type BurnTickView,
} from "../../auth/accounts/burn-ledger.js";
import {
  MESSAGE_BUCKETS,
  QUOTA_BUCKETS,
  type QuotaBucketName,
} from "../../auth/accounts/plans.js";
import { escapeHtml } from "../web-ui.js";

const SVG_H = 48;
const BAR_FLOOR = 44;
const BAR_TOP = 4;
/** One 24h half of the timeline; the burn half is left of "now". */
const HALF = BURN_TICK_COUNT;
const SPAN = HALF * 2;
const NOW_SLOT = HALF;
/** Headline look-ahead in the caption: how much chat quota is back within
 * the next 6h (the oldest quarter of the window comes back first). */
const LOOKAHEAD_MS = 6 * 60 * 60 * 1000;
/** Diagonal hatch tile for the estimated share, in SVG user units. The
 * stroke is wider than the bar itself: at default zoom a bar is only a
 * couple of pixels wide, so a thin line would never cross it and the bar
 * would read as empty. */
const HATCH_TILE = 2;
const HATCH_STROKE = 1;
/** Opacity of both "not exact" bar kinds: the estimated share in the past
 * half and the recovery bars in the future half. */
const SOFT_OPACITY = 0.55;

/** Upper zoom bound of the burn timeline; the board script clamps to it. */
export const MAX_BURN_ZOOM = 12;

/** Per-bucket appearance; keyed by QuotaBucketName so a new bucket fails to
 * compile until it has a label and colors. */
const BUCKET_LABEL: Record<QuotaBucketName, string> = {
  max: "max",
  lite: "lite",
  images: "img (weekly)",
};
const BUCKET_COLOR: Record<QuotaBucketName, string> = {
  max: "#e0954a",
  lite: "#35b8ac",
  images: "#a78bfa",
};
const BUCKET_COLOR_DARK: Record<QuotaBucketName, string> = {
  max: "#f0a860",
  lite: "#5ad4c8",
  images: "#b9a4ff",
};
const bucketVars = (colors: Record<QuotaBucketName, string>) =>
  QUOTA_BUCKETS.map((b) => `--burn-${b}: ${colors[b]};`).join(" ");

/** Hard-coded bucket lists become one CSS block per bucket, so a new quota
 * bucket only has to be added to QUOTA_BUCKETS. */
const BUCKET_RULES = QUOTA_BUCKETS.map(
  (b) =>
    `.ab-burn-${b} { fill: var(--burn-${b}); }\n` +
    `.ab-burn-hatch-${b} { stroke: var(--burn-${b}); }\n` +
    `.ab-burn-est:not(.ab-burn-return).ab-burn-${b} { stroke: var(--burn-${b}); }\n` +
    `.ab-burn-key.ab-burn-${b} { background: var(--burn-${b}); }` +
    `.ab-burn .ab-burn-num-${b} { color: var(--burn-${b}); }`,
).join("\n");

function bucketGradient(buckets: readonly string[]): string {
  const stops = buckets
    .map(
      (b, i) =>
        `var(--burn-${b}) ${(i * 100) / buckets.length}% ${((i + 1) * 100) / buckets.length}%`,
    )
    .join(", ");
  return `linear-gradient(to right, ${stops})`;
}

/** Hatch patterns (one per bucket color) used as the fill of estimated
 * bars: diagonal lines in the bucket color, outlined by a solid stroke.
 * The line color lives in the stylesheet — presentation attributes do not
 * resolve CSS custom properties. Pattern ids are unique per graph: every
 * account row renders its own (hidden) graph, and a duplicate id would
 * resolve to the hidden first match, leaving the bars empty. */
function hatchDefs(uid: string): string {
  const defs = QUOTA_BUCKETS.map(
    (bucket) =>
      `<pattern id="ab-burn-${uid}-${bucket}" width="${HATCH_TILE}" height="${HATCH_TILE}" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line class="ab-burn-hatch ab-burn-hatch-${bucket}" x1="0" y1="0" x2="0" y2="${HATCH_TILE}"/></pattern>`,
  );
  return `<defs>${defs.join("")}</defs>`;
}

function tickTotal(tick: BurnTickView, part: "box" | "est"): number {
  let sum = 0;
  for (const bucket of QUOTA_BUCKETS) sum += tick[part][bucket] ?? 0;
  return sum;
}

interface WindowTotals {
  box: Record<string, number>;
  est: Record<string, number>;
}

function windowTotals(series: BurnSeriesView): WindowTotals {
  const box: Record<string, number> = {};
  const est: Record<string, number> = {};
  for (const tick of series.ticks) {
    for (const b of QUOTA_BUCKETS) {
      box[b] = (box[b] ?? 0) + (tick.box[b] ?? 0);
      est[b] = (est[b] ?? 0) + (tick.est[b] ?? 0);
    }
  }
  return { box, est };
}

/** Chat quota (box + est) freed within `horizonMs` from now, per bucket: a
 * tick burned at t returns at t + 24h, so it counts when t + 24h <= to + horizon. */
function backWithin(
  series: BurnSeriesView,
  horizonMs: number,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const tick of series.ticks) {
    if (tick.t + BURN_WINDOW_MS > series.to + horizonMs) continue;
    for (const bucket of MESSAGE_BUCKETS) {
      out[bucket] =
        (out[bucket] ?? 0) + (tick.box[bucket] ?? 0) + (tick.est[bucket] ?? 0);
    }
  }
  return out;
}

/** Per-bucket chat quota that returns for a tick (box + est), e.g.
 * "max 18, lite 4" — max and lite are separate allowances that return
 * separately, so a bare total would hide which tier comes back. */
function returnBuckets(tick: BurnTickView): string {
  return MESSAGE_BUCKETS.map((b) => {
    const n = (tick.box[b] ?? 0) + (tick.est[b] ?? 0);
    return n > 0 ? `${b} ${n}` : "";
  })
    .filter(Boolean)
    .join(", ");
}

/** Local HH:MM for every slot of the window, packed for `data-clock` so the
 * board script shows the same clock without a second formatter. */
function slotClocks(series: BurnSeriesView): string {
  const out: string[] = [];
  for (let slot = 0; slot < SPAN; slot++) {
    const d = new Date(series.from + slot * series.tickMs);
    out.push(
      `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`,
    );
  }
  return out.join(" ");
}

function fmtClock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

const MINUS = "\u2212";

/** Single time axis over the 48h window: −24h … now … +24h in 6h steps. */
function relativeAxis(): string {
  const labels: string[] = [];
  for (let h = -24; h <= 24; h += 6) {
    labels.push(h === 0 ? "now" : `${h < 0 ? MINUS : "+"}${Math.abs(h)}h`);
  }
  return labels.map((l) => `<span>${l}</span>`).join("");
}

/** Per-render id suffix: each account row renders its own graph, so pattern
 * ids must not repeat across the document. */
let graphUid = 0;

/** One account's series inside a graph. `label` is empty for the single
 * account graph and the account name for the combined all-accounts graph. */
export interface BurnGraphLayer {
  label: string;
  series: BurnSeriesView;
}

export function renderBurnGraph(series: BurnSeriesView | undefined): string {
  return renderBurnLayers(series ? [{ label: "", series }] : []);
}

/** All accounts stacked in one graph: bars add up per tick, hover names the
 * accounts, the legend dims the others while one is hovered. */
export function renderBurnGraphAll(layers: BurnGraphLayer[]): string {
  return renderBurnLayers(layers, true);
}

/** Sum per-layer ticks into one series over the common 48h window. */
function mergeLayers(layers: BurnGraphLayer[]): BurnSeriesView {
  const tickMs = layers[0].series.tickMs;
  const to = Math.max(...layers.map((l) => l.series.to));
  const from = burnWindowStart(to, tickMs);
  const times = new Set<number>();
  for (const layer of layers) {
    for (const tick of layer.series.ticks) times.add(tick.t);
  }
  const ticks: BurnTickView[] = [...times]
    .sort((a, b) => a - b)
    .map((t) => {
      const box: BurnTickView["box"] = {};
      const est: BurnTickView["est"] = {};
      for (const layer of layers) {
        const tick = layer.series.ticks.find((x) => x.t === t);
        if (!tick) continue;
        for (const b of QUOTA_BUCKETS) {
          box[b] = (box[b] ?? 0) + (tick.box[b] ?? 0);
          est[b] = (est[b] ?? 0) + (tick.est[b] ?? 0);
        }
      }
      return { t, box, est };
    });
  return { tickMs, from, to, ticks };
}

/** Box and estimated counts, each named per bucket: max and lite are
 * separate allowances, so a single est total across buckets would hide
 * which tier the guess belongs to. */
function bucketParts(
  tick: BurnTickView,
  buckets: readonly (keyof BurnTickView["box"])[],
  withEst = true,
): string[] {
  const parts: string[] = [];
  for (const b of buckets) {
    const box = tick.box[b] ?? 0;
    if (box > 0) parts.push(`${b} ${box}`);
  }
  if (!withEst) return parts;
  for (const b of buckets) {
    const est = tick.est[b] ?? 0;
    if (est > 0) parts.push(`est ${b} ${est}`);
  }
  return parts;
}

/** Message-bucket turns (box or est) of one tick — the only buckets that
 * return on the 24h clock. */
function messageTotal(tick: BurnTickView, part: "box" | "est"): number {
  return MESSAGE_BUCKETS.reduce((sum, b) => sum + (tick[part][b] ?? 0), 0);
}

function renderBurnLayers(
  layers: BurnGraphLayer[],
  allAccounts = false,
): string {
  if (!layers.length) {
    return `<div class="ab-burn"><span class="ab-dim">No burn history yet.</span></div>`;
  }
  const uid = `g${++graphUid}`;
  // In the all-accounts graph every bar is attributed to its account, even
  // when only one account has burn history.
  const multi = allAccounts;
  const series = mergeLayers(layers);
  const perLayer = layers.map(
    (l) => new Map(l.series.ticks.map((t) => [t.t, t])),
  );
  const acct = (i: number) => (multi ? ` data-acct="${i}"` : "");
  const totals = windowTotals(series);
  let max = 0;
  for (const tick of series.ticks) {
    max = Math.max(max, tickTotal(tick, "box") + tickTotal(tick, "est"));
  }
  const scale = max > 0 ? (BAR_FLOOR - BAR_TOP) / max : 0;

  const bars: string[] = [];
  const hit = (slot: number, tip: string, attrs = "") =>
    `<g data-slot="${slot}" data-tip="${escapeHtml(tip)}"${attrs}><title>${escapeHtml(tip)}</title><rect class="ab-burn-hit" x="${slot}" y="0" width="1" height="${BAR_FLOOR}"/></g>`;

  for (const tick of series.ticks) {
    const estTotal = tickTotal(tick, "est");
    const total = tickTotal(tick, "box") + estTotal;
    if (total <= 0) continue;
    // Tick slots are aligned to the 5m grid, so the slot index is the tick
    // number since `from` — the same index the hover readout looks up.
    const slot = Math.round((tick.t - series.from) / series.tickMs);
    const x = slot.toFixed(2);
    const w = "0.8";
    let y = BAR_FLOOR;
    // Every slice names its bucket and account, and estimated / recovery
    // slices flag themselves — the legend chips dim by these.
    const stack = (
      count: number,
      bucket: string,
      attrs: string,
      est = false,
    ) => {
      const h = count * scale;
      if (h <= 0) return "";
      y -= h;
      const cls = `ab-burn-${bucket}${est ? " ab-burn-est" : ""}`;
      const style = est ? ` style="fill:url(#ab-burn-${uid}-${bucket})"` : "";
      return `<rect class="${cls}"${style}${attrs} x="${x}" y="${y.toFixed(2)}" width="${w}" height="${Math.max(h, 0.4).toFixed(2)}"/>`;
    };
    // Group by bucket first, then account: a tick stacks all accounts' max
    // slices together, then all lite, then all images, so the same bucket
    // stays one continuous band. Each slice keeps its account so a chip can
    // still trace it back to the layer it came from.
    for (const bucket of QUOTA_BUCKETS) {
      layers.forEach((_layer, i) => {
        const lt = perLayer[i].get(tick.t);
        const count = lt?.box[bucket] ?? 0;
        if (count > 0) {
          bars.push(stack(count, bucket, ` data-bucket="${bucket}"${acct(i)}`));
        }
      });
      // Estimated share: diagonal hatch in the bucket color with a normal
      // solid outline, so a guess never reads as an exact bar.
      layers.forEach((_layer, i) => {
        const lt = perLayer[i].get(tick.t);
        const count = lt?.est[bucket] ?? 0;
        if (count > 0) {
          bars.push(
            stack(
              count,
              bucket,
              ` data-bucket="${bucket}" data-est="1"${acct(i)}`,
              true,
            ),
          );
        }
      });
    }
    // In the combined graph the per-account lines below already carry the
    // est counts, so the headline names only the exact box turns.
    const parts = bucketParts(tick, QUOTA_BUCKETS, !multi);
    if (multi) {
      // Name each account that has a share in this tick.
      layers.forEach((layer, i) => {
        const lt = perLayer[i].get(tick.t);
        if (!lt) return;
        const p = bucketParts(lt, QUOTA_BUCKETS);
        if (p.length) parts.push(`${layer.label} ${p.join(", ")}`);
      });
    }
    // Chat quota comes back 24h after it burned; images are weekly and
    // stay off the 24h clock, so their bars carry no return time.
    const chat = messageTotal(tick, "box") + messageTotal(tick, "est");
    const ret = chat > 0 ? `back ${fmtClock(tick.t + BURN_WINDOW_MS)}` : "";
    const tip = [`${fmtClock(tick.t)}`, ...parts, ret]
      .filter(Boolean)
      .join(" · ");
    bars.push(hit(slot, tip));

    // Mirror forward: quota spent at `tick.t` frees again at tick.t + 24h.
    // Images are a weekly allowance, so only message buckets project.
    const retEst = messageTotal(tick, "est");
    const retCount = messageTotal(tick, "box") + retEst;
    if (retCount <= 0) continue;
    const retSlot = slot + HALF;
    const retAt = tick.t + BURN_WINDOW_MS;
    const rx = retSlot.toFixed(2);
    let ry = BAR_FLOOR;
    const retRect = (bucket: string, count: number, attrs: string) => {
      const h = count * scale;
      if (h <= 0) return "";
      ry -= h;
      return `<rect class="ab-burn-return ab-burn-${bucket}"${attrs} x="${rx}" y="${ry.toFixed(2)}" width="${w}" height="${Math.max(h, 0.4).toFixed(2)}"/>`;
    };
    // Same bucket-first grouping as the burn half.
    for (const bucket of MESSAGE_BUCKETS) {
      layers.forEach((_layer, i) => {
        const lt = perLayer[i].get(tick.t);
        const count = lt?.box[bucket] ?? 0;
        if (count > 0) {
          bars.push(
            retRect(
              bucket,
              count,
              ` data-bucket="${bucket}" data-return="1"${acct(i)}`,
            ),
          );
        }
      });
      layers.forEach((_layer, i) => {
        const lt = perLayer[i].get(tick.t);
        const est = lt?.est[bucket] ?? 0;
        if (est > 0) {
          bars.push(
            retRect(
              bucket,
              est,
              ` data-bucket="${bucket}" data-return="1" data-est="1"${acct(i)}`,
            ),
          );
        }
      });
    }
    // max and lite are separate allowances that return separately, so the
    // tooltip names the total, the per-bucket split and, in the combined
    // graph, each account's share.
    const retParts: string[] = [`+${retCount} back`];
    const retBuckets = returnBuckets(tick);
    if (retBuckets) retParts.push(retBuckets);
    if (multi) {
      layers.forEach((layer, i) => {
        const lt = perLayer[i].get(tick.t);
        if (!lt) return;
        const p = returnBuckets(lt);
        if (p) retParts.push(`${layer.label} ${p}`);
      });
    }
    const retTip = [`${fmtClock(retAt)}`, ...retParts]
      .filter(Boolean)
      .join(" · ");
    bars.push(hit(retSlot, retTip));
  }

  const soon = backWithin(series, LOOKAHEAD_MS);
  const countItems = (
    buckets: readonly string[],
    counts: Record<string, number>,
  ) => buckets.map((b) => ({ b, n: counts[b] ?? 0 })).filter((x) => x.n > 0);
  const coloredCounts = (items: { b: string; n: number }[]) =>
    items
      .map((x) => `${x.b} <b class="ab-burn-num-${x.b}">${x.n}</b>`)
      .join(", ");
  const plainCounts = (items: { b: string; n: number }[]) =>
    items.map((x) => `${x.b} ${x.n}`).join(", ");
  const boxItems = countItems(QUOTA_BUCKETS, totals.box);
  const estItems = countItems(QUOTA_BUCKETS, totals.est);
  const soonItems = countItems(MESSAGE_BUCKETS, soon);
  const stat = (label: string, html: string) =>
    `<span class="ab-burn-stat"><span class="ab-burn-stat-lbl">${label}</span><span class="ab-burn-stat-val">${html}</span></span>`;
  const stats =
    max > 0
      ? stat("24h Lumo-Box", coloredCounts(boxItems) || "<b>0</b>") +
        (estItems.length ? stat("24h est.", coloredCounts(estItems)) : "") +
        (soonItems.length ? stat("next 6h back", coloredCounts(soonItems)) : "")
      : "";
  const caption =
    max > 0
      ? [
          "24h Lumo-Box " + (plainCounts(boxItems) || "0"),
          estItems.length ? "est " + plainCounts(estItems) : "",
          soonItems.length ? "next 6h back " + plainCounts(soonItems) : "",
        ]
          .filter(Boolean)
          .join(" · ")
      : "No burn in the last 24h.";
  // Every account gets a chip; hovering one dims the others' slices, so a
  // stacked bar can be picked apart without a screen full of graphs.
  const acctLegend = multi
    ? `<div class="ab-burn-legend ab-burn-acct-legend" role="group" aria-label="Accounts"><span class="ab-burn-legend-lbl">accounts</span>${layers
        .map(
          (l, i) =>
            `<span class="ab-burn-chip ab-burn-acct-chip" tabindex="0" role="button" aria-pressed="false" data-dim="acct" data-value="${i}">${escapeHtml(l.label || `account ${i + 1}`)}</span>`,
        )
        .join("")}</div>`
    : "";
  const mid = Math.round(max / 2);
  const yAxis =
    max > 0
      ? `<div class="ab-burn-yaxis" aria-hidden="true"><span>${max}</span><span>${mid > 0 ? mid : ""}</span><span>0</span></div>`
      : "";
  const grid =
    max > 0
      ? `<line class="ab-burn-grid" x1="0" y1="${BAR_TOP}" x2="${SPAN}" y2="${BAR_TOP}"/><line class="ab-burn-grid" x1="0" y1="${(BAR_FLOOR + BAR_TOP) / 2}" x2="${SPAN}" y2="${(BAR_FLOOR + BAR_TOP) / 2}"/>`
      : "";
  return `<div class="ab-burn" data-burn-graph data-from="${series.from}" data-to="${series.to}" data-tick-ms="${series.tickMs}" data-ticks="${SPAN}" data-now-slot="${NOW_SLOT}" data-clock="${slotClocks(series)}">
  <div class="ab-burn-head">
    <div class="ab-burn-title"><span class="ab-floor-lbl">Quota burn</span><span class="ab-burn-sub">${MINUS}24h → now → +24h returns · turns per 5 min</span></div>
    <div class="ab-burn-stats">${stats}</div>
  </div>
  <div class="ab-burn-plot">
    ${yAxis}
    <div class="ab-burn-scroll" tabindex="0" aria-label="Burn timeline, drag sideways">
      <div class="ab-burn-canvas">
        <svg class="ab-burn-svg" viewBox="0 0 ${SPAN} ${SVG_H}" preserveAspectRatio="none" role="img" aria-label="${escapeHtml(caption.replace(/<[^>]+>/g, ""))}">
          ${hatchDefs(uid)}
          ${grid}
          <line class="ab-burn-base" x1="0" y1="${BAR_FLOOR}" x2="${SPAN}" y2="${BAR_FLOOR}"/>
          <line class="ab-burn-now" x1="${NOW_SLOT}" y1="${BAR_TOP}" x2="${NOW_SLOT}" y2="${BAR_FLOOR}"/>
          ${bars.join("")}
        </svg>
        <div class="ab-burn-axis">${relativeAxis()}</div>
      </div>
    </div>
    <button type="button" class="ab-burn-zoomout" title="Zoom out to the full 48h" aria-label="Zoom out to the full 48h">⤢</button>
  </div>
  <div class="ab-burn-readout" aria-live="off">${max > 0 ? "Hover or tap a bar for time, count and when it returns — pinch or scroll to zoom in." : ""}</div>
  <div class="ab-burn-legend" role="group" aria-label="Graph filters">
    <span class="ab-burn-legend-grp">
      <span class="ab-burn-legend-lbl">buckets</span>
      ${QUOTA_BUCKETS.map((b) => `<span class="ab-burn-chip" tabindex="0" role="button" aria-pressed="false" data-dim="bucket" data-value="${b}"><i class="ab-burn-key ab-burn-${b}"></i>${BUCKET_LABEL[b]}</span>`).join("\n      ")}
    </span>
    <span class="ab-burn-legend-sep" aria-hidden="true"></span>
    <span class="ab-burn-legend-grp">
      <span class="ab-burn-legend-lbl">shading</span>
      <span class="ab-burn-chip" tabindex="0" role="button" aria-pressed="false" data-dim="est" data-value="1"><i class="ab-burn-key ab-burn-est"></i>est. (other clients / gaps)</span>
      <span class="ab-burn-chip" tabindex="0" role="button" aria-pressed="false" data-dim="return" data-value="1"><i class="ab-burn-key ab-burn-return"></i>returns · after 24h</span>
    </span>
    <button type="button" class="ab-burn-clear" title="Clear the pinned legend chips" aria-label="Clear the pinned legend chips">clear</button>
  </div>
  ${acctLegend}
</div>`;
}

/** Shared CSS for the graph (appended to ACCOUNT_BOARD_CSS). */
export const BURN_GRAPH_CSS = `
.ab-burn { --burn-h: 7.2rem; margin-top: 0.7rem; padding-top: 0.6rem; border-top: 1px solid var(--line);
  ${bucketVars(BUCKET_COLOR)} }
[data-theme="dark"] .ab-burn { ${bucketVars(BUCKET_COLOR_DARK)} }
.ab-burn-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-end; gap: 0.35rem 1rem; margin-bottom: 0.45rem; }
.ab-burn-title { display: flex; flex-direction: column; gap: 0.1rem; min-width: 0; }
.ab-burn-sub { font-size: 0.6rem; color: var(--muted); }
.ab-burn-stats { display: flex; flex-wrap: wrap; gap: 0.3rem 0.4rem; }
.ab-burn-stat { display: inline-flex; align-items: baseline; gap: 0.35rem; padding: 0.12rem 0.5rem; border: 1px solid var(--line); border-radius: 6px; background: color-mix(in srgb, var(--line) 18%, transparent); white-space: nowrap; }
.ab-burn-stat-lbl { font-size: 0.55rem; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
.ab-burn-stat-val { font-size: 0.66rem; color: var(--muted); }
.ab-burn-stat-val b { color: var(--text); font-weight: 700; }
.ab-burn-plot { display: flex; align-items: stretch; gap: 0.3rem; position: relative; }
/* Only shown while zoomed in: the plot already fits the whole 48h at 1x, so
   there is nothing to zoom out to. */
.ab-burn-zoomout { display: none; position: absolute; top: 0; right: 0; z-index: 2; width: 1.35rem; height: 1.35rem; padding: 0; line-height: 1; font-size: 0.8rem; border: 1px solid var(--line); border-radius: 4px; background: var(--card); color: var(--text); cursor: pointer; }
.ab-burn-zoomout:hover, .ab-burn-zoomout:focus-visible { border-color: var(--muted); outline: none; }
.ab-burn-scroll[data-zoom] + .ab-burn-zoomout { display: block; }
.ab-burn-yaxis { display: flex; flex-direction: column; justify-content: space-between; font-size: 0.55rem; color: var(--muted); text-align: right; min-width: 1.4rem; line-height: 1; align-self: flex-start; height: var(--burn-h); padding-block: calc(var(--burn-h) * ${BAR_TOP} / ${SVG_H}); box-sizing: border-box; }
.ab-burn-scroll { flex: 1; min-width: 0; overflow-x: auto; overflow-y: hidden; -webkit-overflow-scrolling: touch; overscroll-behavior-x: contain; scrollbar-width: none; touch-action: pan-x pan-y; }
.ab-burn-scroll::-webkit-scrollbar { display: none; }
.ab-burn-scroll[data-zoom] { cursor: grab; }
.ab-burn-scroll.ab-burn-drag { cursor: grabbing; user-select: none; }
.ab-burn-scroll:focus-visible { outline: 1px solid var(--muted); outline-offset: 1px; border-radius: 3px; }
.ab-burn-canvas { position: relative; width: 100%; }
.ab-burn-svg { display: block; width: 100%; height: var(--burn-h); }
.ab-burn-base { stroke: var(--line); stroke-width: 1; vector-effect: non-scaling-stroke; }
.ab-burn-grid { stroke: var(--line); stroke-width: 1; stroke-dasharray: 2 3; vector-effect: non-scaling-stroke; opacity: 0.7; }
.ab-burn-now { stroke: var(--text); stroke-width: 1; stroke-dasharray: 2 2; vector-effect: non-scaling-stroke; opacity: 0.55; }
/* Estimated share (past half): diagonal hatch in the bucket color with a
   solid outline, so a guess never reads as an exact bar. Recovery bars are
   always solid bucket color, only slightly translucent — the future reads
   as quota coming back, never as a hatch. */
${BUCKET_RULES}
.ab-burn-hatch { stroke-width: ${HATCH_STROKE}; stroke-opacity: 1; }
.ab-burn-est:not(.ab-burn-return) { fill-opacity: ${SOFT_OPACITY}; stroke-width: 1; vector-effect: non-scaling-stroke; }
.ab-burn-return { fill-opacity: ${SOFT_OPACITY}; }
.ab-burn-hit { fill: transparent; }
.ab-burn-axis { display: flex; justify-content: space-between; font-size: 0.58rem; color: var(--muted); margin-top: 0.2rem; gap: 0.3rem; }
.ab-burn-axis span:nth-child(5) { color: var(--text); font-weight: 700; }
.ab-burn-readout { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0.2rem 0.4rem; font-size: 0.64rem; color: var(--muted); min-height: 1.6rem; margin-top: 0.35rem; padding: 0.18rem 0.45rem; border-radius: 5px; background: color-mix(in srgb, var(--line) 22%, transparent); }
.ab-burn-readout b { color: var(--text); }
.ab-burn-rd-seg + .ab-burn-rd-seg::before { content: "·"; margin-right: 0.4rem; color: var(--muted); }
.ab-burn-rd-back { color: var(--ok); }
.ab-burn-legend { display: flex; flex-wrap: wrap; align-items: center; gap: 0.35rem 0.6rem; font-size: 0.62rem; color: var(--muted); margin-top: 0.45rem; padding-top: 0.45rem; border-top: 1px solid var(--line); }
.ab-burn-legend b { color: var(--text); }
.ab-burn-legend-grp { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 0.28rem 0.3rem; }
.ab-burn-legend-lbl { font-size: 0.55rem; text-transform: uppercase; letter-spacing: 0.07em; color: var(--muted); margin-right: 0.1rem; }
.ab-burn-legend-sep { display: inline-block; width: 1px; height: 0.9rem; background: var(--line); }
.ab-burn-key { display: inline-block; width: 0.55rem; height: 0.55rem; border-radius: 2px; vertical-align: middle; }
.ab-burn-key.ab-burn-est { border: 1px solid var(--muted); opacity: ${SOFT_OPACITY};
  background-image: repeating-linear-gradient(45deg, transparent 0 1.5px, var(--card) 1.5px 3px),
    ${bucketGradient(QUOTA_BUCKETS)}; }
.ab-burn-key.ab-burn-return { background: ${bucketGradient(MESSAGE_BUCKETS)}; opacity: ${SOFT_OPACITY}; }
/* Legend chips: hovering one keeps its slices and dims the rest, so a
   stacked bar can be picked apart by bucket, kind or account. */
.ab-burn-chip { display: inline-flex; align-items: center; gap: 0.28rem; cursor: pointer; padding: 0.08rem 0.45rem; line-height: 1.5; border: 1px solid var(--line); border-radius: 999px; background: transparent; color: var(--muted); }
.ab-burn-chip:hover, .ab-burn-chip:focus-visible { color: var(--text); border-color: var(--muted); outline: none; }
.ab-burn-chip[aria-pressed="true"] { color: var(--text); border-color: var(--purple); background: var(--purple-soft); }
/* The clear button exists only while a legend chip is pinned. */
.ab-burn-clear { display: none; margin-left: auto; font: inherit; font-size: 0.6rem; line-height: 1.5; padding: 0.08rem 0.45rem; border: 1px solid var(--line); border-radius: 999px; background: transparent; color: var(--muted); cursor: pointer; }
.ab-burn-clear:hover, .ab-burn-clear:focus-visible { border-color: var(--muted); color: var(--text); outline: none; }
.ab-has-pins .ab-burn-clear { display: inline-block; }
.ab-burn-acct-legend { border-top: 0; padding-top: 0; margin-top: 0.25rem; }
.ab-burn rect.ab-slice-dim { opacity: 0.15; }
/* The matching slices jump to full strength while the rest is dimmed, so a
   faded return bar or hatch reads clearly against the rest. */
.ab-burn rect.ab-slice-hit { opacity: 1; fill-opacity: 1; }
`;
