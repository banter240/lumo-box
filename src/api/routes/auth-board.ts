/**
 * Account board for /auth (design 9a/9e mix): header band with routing and
 * per-bucket strategy, then ACCOUNT | MAX · LITE · IMG | SERVING | CHECKED |
 * ACTIONS.
 */

import { escapeHtml } from "../web-ui.js";
import {
  MESSAGE_BUCKETS,
  QUOTA_BUCKETS,
  type QuotaBucketName,
} from "../../auth/accounts/plans.js";
import { isDeadAccount, type AccountMeta } from "../../auth/accounts/index.js";
import type { TrackerBucketView } from "../../auth/accounts/quota-tracker.js";
import type { BurnSeriesView } from "../../auth/accounts/burn-ledger.js";
import {
  BURN_GRAPH_CSS,
  MAX_BURN_ZOOM,
  renderBurnGraph,
  renderBurnGraphAll,
} from "./burn-graph.js";

/** Snapshot subset the board reads (same shape the /auth hook provides). */
export interface BoardSnapshot {
  checkedAt?: number;
  checkError?: string | null;
  checkErrorAt?: number;
  buckets: Partial<Record<string, TrackerBucketView>>;
  burn?: BurnSeriesView;
}

export interface AccountBoardOptions {
  accounts: AccountMeta[];
  activeId: string | null;
  maxAccounts: number;
  singleMode: boolean;
  showAddForm: boolean;
  /** Nobody is signed in: rows stay visible (a dead account keeps its
   * Relogin button) but session-bound actions are hidden. */
  signedOut?: boolean;
  quota: ((id: string) => BoardSnapshot | null) | null;
  serving: Record<string, string | null> | null;
  routing: "account" | "bucket";
}

/** UID shown masked until the user clicks it: keeps shoulder-surfing and
 * screenshots free of the account identifier without hiding it entirely. */
export function maskUid(id: string): string {
  if (id.length <= 4) return "••••";
  return `${id.slice(0, 2)}${"•".repeat(Math.min(12, id.length - 4))}${id.slice(-2)}`;
}

export function boardBucketBar(
  snap: BoardSnapshot | null,
  bucket: QuotaBucketName,
): string {
  const q = snap?.buckets[bucket];
  const cls = `ab-fill-${bucket}`;
  if (!q || q.updatedAt === 0) {
    return `<span class="ab-q-cell"><span class="ab-dim">—</span></span>`;
  }
  if (q.remaining === null) {
    return `<span class="ab-q-cell"><b class="ab-rem ab-rem-${bucket}">∞</b><span class="ab-mini" title="${bucket}: no limit"><span class="ab-mini-fill ${cls}" style="width:100%"></span></span></span>`;
  }
  const pct = q.percent ?? Math.min(100, q.remaining);
  const locked = q.lockedAt !== null && q.lockedAt !== undefined;
  const title = `${bucket}: ${q.remaining} left${q.percent !== null ? ` (${q.percent}%)` : ""}${locked ? " · locked" : q.refreshing ? " · recovering" : ""}`;
  return `<span class="ab-q-cell"><b class="ab-rem ab-rem-${bucket}">${q.remaining}</b><span class="ab-mini${locked ? " ab-mini-locked" : ""}" title="${escapeHtml(title)}"><span class="ab-mini-fill ${cls}" style="width:${Math.max(0, Math.min(100, pct))}%"></span></span></span>`;
}

export function boardChecked(snap: BoardSnapshot | null): string {
  if (!snap) return `<span class="ab-dim">—</span>`;
  if (snap.checkError) {
    const triedAt = snap.checkErrorAt ?? 0;
    const tried =
      triedAt > 0
        ? ` Last try: ${new Date(triedAt).toLocaleString()}.`
        : " Last try: unknown.";
    return `<span class="ab-err" title="Last check failed.${escapeHtml(tried)}">✕ ${escapeHtml(snap.checkError.slice(0, 44))}</span>`;
  }
  const checkedAt = snap.checkedAt ?? 0;
  if (checkedAt === 0) {
    return `<span class="ab-dim" title="never checked">never</span>`;
  }
  const ageMs = Date.now() - checkedAt;
  const mins = Math.floor(ageMs / 60_000);
  const label =
    mins < 1
      ? "just now"
      : mins < 60
        ? `${mins} min ago`
        : `${Math.floor(mins / 60)} h ago`;
  const exact = escapeHtml(new Date(checkedAt).toLocaleString());
  if (ageMs > 30 * 60_000) {
    return `<span class="ab-stale" title="Last checked: ${exact}">stale · ${label}</span>`;
  }
  return `<span title="Last checked: ${exact}">${label}</span>`;
}

function servingCell(
  a: AccountMeta,
  serving: Record<string, string | null> | null,
): string {
  const active = MESSAGE_BUCKETS.filter((b) => serving?.[b] === a.id);
  if (!active.length) return `<span class="ab-serving-none">—</span>`;
  return active
    .map((b) => `<span class="ab-tag ab-tag-${b}">${b.toUpperCase()}</span>`)
    .join("");
}

function accountCell(a: AccountMeta, active: boolean, order: number): string {
  const rank = `<span class="ab-rank" title="Failover rotation position: Lumo-Box moves to the next account in this order">#${order}</span>`;
  const badges = [
    a.plan
      ? `<span class="ab-pill ab-plan" title="Auto-detected from your Proton entitlements">${escapeHtml(a.plan)}</span>`
      : "",
    active
      ? `<span class="ab-pill ab-webapp" title="Used by the web app">webapp</span>`
      : "",
    a.primary
      ? `<span class="ab-pill ab-def" title="Default account: first failover target">default</span>`
      : "",
    a.failover === false
      ? `<span class="ab-pill ab-nofail" title="Failover disabled for this account">no failover</span>`
      : "",
  ].join("");
  const badgeRow = badges ? `<span class="ab-badges">${badges}</span>` : "";
  return `<span class="ab-acct-line"><span class="ab-acct-id">${rank}<span class="ab-name">${escapeHtml(a.label)}</span></span>${badgeRow}</span>`;
}

function actionsCell(
  a: AccountMeta,
  singleMode: boolean,
  signedOut: boolean,
  dead: boolean,
  first: boolean,
  last: boolean,
): string {
  const id = escapeHtml(a.id);
  const detailBtn = `<button type="button" class="ab-btn ab-icon-btn ab-detail-btn" data-act="toggle" data-id="${id}" aria-label="Show details" aria-expanded="false"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg></button>`;
  const relogin = dead
    ? `<button type="button" class="ab-btn ab-btnerr ab-actbtn" data-act="relogin" data-id="${id}">Relogin</button>`
    : "";
  // Signed out: the roster is informational (who is stored, who needs a
  // re-login). Only Relogin makes sense — every other action needs a live
  // session or a booted roster.
  if (signedOut) {
    return relogin;
  }
  if (singleMode) {
    // Roster actions need a roster to act on; a lone account keeps relogin
    // and the detail toggle (rename sits in the detail row).
    return relogin + detailBtn;
  }
  const arrow = (act: string, title: string, path: string, disabled: boolean) =>
    `<button type="button" class="ab-btn ab-icon-btn" data-act="${act}" data-id="${id}" title="${title}" aria-label="${title}"${disabled ? " disabled" : ""}><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg></button>`;
  return (
    `<span class="ab-actgroup">` +
    arrow("up", "Move up", "M6 15l6-6 6 6", first) +
    arrow("down", "Move down", "M6 9l6 6 6-6", last) +
    `</span><span class="ab-order-sep" aria-hidden="true"></span>` +
    relogin +
    detailBtn
  );
}

function detailsRow(
  a: AccountMeta,
  routing: "account" | "bucket",
  active: boolean,
  singleMode: boolean,
  signedOut: boolean,
  burn?: BurnSeriesView,
): string {
  const floorInput = (bucket: string, value: number | undefined) =>
    `<label class="ab-floor"><span class="ab-floor-lbl">${bucket.toUpperCase()} floor</span><input class="ab-input usage-floor-input" data-bucket="${bucket}" inputmode="numeric" value="${value ?? 0}" data-prev="${value ?? 0}" min="0" step="1" autocomplete="off"></label>`;
  const id = escapeHtml(a.id);
  const actBtn = (act: string, label: string, cls = "", attrs = "") =>
    `<button type="button" class="ab-btn ab-act${cls ? " " + cls : ""}" data-act="${act}" data-id="${id}"${attrs}>${label}</button>`;
  const serve =
    routing === "bucket"
      ? actBtn("serve", "serve both", "", ` data-buckets="max,lite"`) +
        actBtn("serve", "serve max", "", ` data-buckets="max"`) +
        actBtn("serve", "serve lite", "", ` data-buckets="lite"`)
      : "";
  const activeBtn = actBtn(
    "use",
    active ? "active \u2713" : "set active (webapp)",
    "",
    active ? " disabled" : "",
  );
  // Rename works in both modes; the remaining roster actions need multiple
  // accounts to act on. Floors, failover and the graph work in both modes.
  // Signed out there is no session to switch, so the action row is hidden.
  // "Log out" revokes the Proton session and deletes the stored tokens; in
  // single-account mode it signs the lone account out via /auth/logout.
  const logoutBtn = actBtn("logout", "Log out", "ab-btnerr ab-act-logout");
  const detailActs = signedOut
    ? ""
    : `<div class="ab-detail-acts">${
        singleMode
          ? `${actBtn("rename", "rename")}${logoutBtn}`
          : `${actBtn("primary", a.primary ? "default \u2713" : "make default", "", a.primary ? " disabled" : "")}${activeBtn}${serve}${actBtn("rename", "rename")}${logoutBtn}`
      }</div>`;
  return `<tr class="ab-detail" hidden data-detail="${id}"><td colspan="7">
<div class="ab-detail-grid">
  <span class="ab-detail-uid"><span class="ab-uid-lbl">uid</span><button type="button" class="ab-uid-reveal" data-act="revealuid" data-id="${escapeHtml(id)}" aria-label="Show account uid" title="Click to show uid" aria-expanded="false"><code class="ab-uid-mask" data-uid="${escapeHtml(id)}" data-mask="${escapeHtml(maskUid(id))}">${escapeHtml(maskUid(id))}</code></button> <button type="button" class="ab-btn ab-copy" data-act="copyuid" data-id="${escapeHtml(id)}" title="Copy uid" aria-label="Copy uid"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg></button></span>
  ${floorInput("max", a.floors?.max)}
  ${floorInput("lite", a.floors?.lite)}
  ${floorInput("images", a.floors?.images)}
  <label class="ab-floor ab-floor-failover" title="Unchecked: this account stays out of failover and recovery hunt — its quota stays yours alone (phone app, web)"><input type="checkbox" class="usage-failover-input" ${a.failover === false ? "" : "checked"}> <span class="ab-floor-lbl">failover</span></label>
  <span class="usage-saved" hidden>Saved</span>
</div>
<div class="ab-burn-host" data-burn-for="${id}">${renderBurnGraph(burn)}</div>
${detailActs}
</td></tr>`;
}

/** Row error state: dead tombstone OR a failed last contact. Shared by
 * the server render and the live poll so the two never disagree. */
export function accountErrorState(
  a: AccountMeta,
  snap: BoardSnapshot | null,
): boolean {
  return isDeadAccount(a) || !!snap?.checkError;
}

/** The all-accounts graph body: every account's series as its own layer, so
 * the stacked bars add up and hover/chips still name the accounts. Returns
 * "" when no account has burn history. */
export function allBurnGraphBody(
  accounts: AccountMeta[],
  quota: AccountBoardOptions["quota"],
): string {
  const layers = accounts
    .map((a) => ({
      label: a.label,
      series: quota ? quota(a.id)?.burn : undefined,
    }))
    .filter((l): l is { label: string; series: BurnSeriesView } => !!l.series);
  if (!layers.length) return "";
  return renderBurnGraphAll(layers);
}

/** The combined graph host below the table (SSR); the live poll replaces its
 * innerHTML with the rebuilt body. */
export function allBurnGraph(
  accounts: AccountMeta[],
  quota: AccountBoardOptions["quota"],
): string {
  const body = allBurnGraphBody(accounts, quota);
  return body ? `<div class="ab-burn-all" data-burn-all>${body}</div>` : "";
}

export function renderAccountBoard(opts: AccountBoardOptions): string {
  const rows = opts.accounts
    .map((a, idx) => {
      const active = a.id === opts.activeId;
      const snap = opts.quota ? opts.quota(a.id) : null;
      const dead = accountErrorState(a, snap);
      return `<tr class="ab-row${active ? " ab-active" : ""}${dead ? " ab-errrow" : ""}" data-id="${escapeHtml(a.id)}" data-label="${escapeHtml(a.label)}">
<td class="ab-acct" data-label="account">${accountCell(a, active, idx + 1)}</td>
<td class="ab-q ab-q-bucket" data-label="max">${boardBucketBar(snap, "max")}</td>
<td class="ab-q ab-q-bucket" data-label="lite">${boardBucketBar(snap, "lite")}</td>
<td class="ab-q ab-q-bucket" data-label="img">${boardBucketBar(snap, "images")}</td>
<td class="ab-serving" data-label="serving">${servingCell(a, opts.serving)}</td>
<td class="ab-checked" data-label="checked" data-checked="${escapeHtml(a.id)}">${boardChecked(snap)}</td>
<td class="ab-actions" data-label="">${actionsCell(a, opts.singleMode, opts.signedOut === true, dead, idx === 0, idx === opts.accounts.length - 1)}</td>
</tr>${detailsRow(a, opts.routing, active, opts.singleMode, opts.signedOut === true, snap?.burn)}`;
    })
    .join("\n");
  // Only multi-account has something to add up; a single account already
  // shows exactly the same numbers in its own graph.
  const allGraph = opts.singleMode
    ? ""
    : allBurnGraph(opts.accounts, opts.quota);
  const full = opts.maxAccounts > 0 && opts.accounts.length >= opts.maxAccounts;
  const addTitle = full
    ? `Account limit reached (${opts.maxAccounts}). Remove an account first.`
    : "Sign in with another Proton account";
  const add =
    opts.singleMode || opts.signedOut
      ? ""
      : opts.showAddForm
        ? `<p class="hint ab-add-hint" style="margin:0.6rem 0 0">Sign in below with the new account — the active one keeps serving; switch to it anytime via the board.</p>`
        : `<button type="button" class="secondary acct-add" id="addAccountBtn" style="margin-top:0.6rem"${full ? " disabled" : ""} title="${escapeHtml(addTitle)}">+ Add account</button>`;
  // One board for both modes: single-account is a roster of one, rendered
  // with the same heading, rank, detail row and count as multi-account.
  const heading = `<div class="acct-head"><span>Accounts · quota &amp; reservation</span><span class="acct-count">${opts.accounts.length}${opts.maxAccounts > 0 ? ` / ${opts.maxAccounts}` : ""}</span></div>`;
  return `<div class="accounts ab-root" data-routing="${escapeHtml(opts.routing)}"${opts.singleMode ? ` data-single="1"` : ""}>
${heading}
<p class="hint ab-intro" style="margin:0.3rem 0 0.5rem"><details class="quota-explain"><summary>How quota, floors &amp; locks work</summary><p>Every account has a limit on how many messages you can send to each model tier — <strong>MAX</strong> (the strongest models), <strong>LITE</strong> (the faster ones) and <strong>IMG</strong> (image generation) — each counted separately. It is not one message per prompt: <strong>everything Lumo does costs one</strong> — reading files, running commands, thinking, each answer, every round of tool use. Proton frees each of them again <strong>24 hours after it was sent</strong> (a rolling window, not a daily reset at midnight) — images after 1 week. So usage trickles back all day and the bars refill gradually.</p><p><strong>Floors</strong> make Lumo-Box stop early: it leaves the last N messages of a tier untouched, so you can still chat in the Proton app or on the web. At or below the floor Lumo-Box treats the tier as exhausted and fails over, as if Proton had sent a rate-limit error.</p><p>Once a tier hits its floor it stays <strong>locked</strong> (amber bar) until it recovers to the configured resume percent of the total, so the trickle is not burned the moment it arrives.</p></details></p>
<table class="ab-table"><thead><tr><th>ACCOUNT</th><th>MAX</th><th>LITE</th><th>IMG</th><th>SERVING</th><th>CHECKED</th><th></th></tr></thead>
<tbody>
${rows}
</tbody></table>
${allGraph}
${add}
</div>`;
}

export const ACCOUNT_BOARD_CSS = `
.ab-root { max-width: 82rem; margin-inline: auto; }
.wrap > .card { max-width: 82rem; margin-inline: auto; }
.ab-q-bucket { white-space: nowrap; }
.ab-q-cell { display: flex; flex-direction: column; align-items: stretch; gap: 0.15rem; }
.ab-q-cell .ab-rem { margin: 0; }
.ab-q-cell .ab-mini { display: block; width: 100%; }
.ab-root .acct-head { display: flex; justify-content: space-between; align-items: baseline; gap: 0.75rem; margin: 0; font-size: 1.08rem; font-weight: 700; letter-spacing: -0.02em; }
.ab-root .acct-head .acct-count { color: var(--muted); font-size: 0.72rem; font-weight: 650; padding: 0.12rem 0.45rem; border: 1px solid var(--line); border-radius: 999px; }
.ab-table { width: 100%; border-collapse: separate; border-spacing: 0; background: var(--card); border: 1px solid var(--line); border-radius: 10px; overflow: hidden; font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--text); }
/* The account column takes what the longest name needs; the quota columns
   share the rest. Only the checked cell is a fixed width so its changing
   label cannot shift the columns around it. */
.ab-table th:nth-child(6) { width: 8rem; }
.ab-table th:nth-child(7) { width: 10rem; }
.ab-table th { text-align: left; font-size: 0.6rem; text-transform: uppercase; letter-spacing: 0.07em; color: var(--muted); border-bottom: 1px solid var(--line); padding: 0.6rem 0.8rem; white-space: nowrap; }
.ab-table td { border-bottom: 1px solid var(--line); padding: 0.65rem 0.8rem; vertical-align: middle; }
/* Separate borders: with border-collapse the top border lost against the
   header row's bottom line and the side borders against the table edge, so
   only the bottom rule painted. */
.ab-row.ab-active td { border-top: 1px solid var(--ok); border-bottom: 1px solid var(--ok); }
.ab-row.ab-active td:first-child { border-left: 1px solid var(--ok); }
.ab-row.ab-active td:last-child { border-right: 1px solid var(--ok); }
/* The table clips its corners (10px radius + overflow: hidden). When the
   active row is the last one (single-account board, or the active account
   sorted last) its green frame meets those clipped corners, so the cells
   carry the inner radius themselves (10px outside - 1px border) or the
   green bottom border is cut off where the table rounds. */
.ab-row.ab-active:not(:has(~ .ab-row)):has(+ .ab-detail[hidden]) td:last-child { border-bottom-right-radius: 9px; }
/* The left corner is only ever the table's corner when the active row is
   the only row (single-account board): elsewhere the table edge runs on. */
.ab-table tbody > .ab-row:first-child.ab-active:not(:has(~ .ab-row)):has(+ .ab-detail[hidden]) td:first-child { border-bottom-left-radius: 9px; }
.ab-row.ab-errrow td { background: color-mix(in srgb, var(--err) 9%, transparent); }
/* The account column hugs its nowrap name line (1% min-content trick); the
   quota columns share the remaining width. */
.ab-acct { white-space: nowrap; width: 1%; }
/* Badges always sit on a second line under the name; every pill (plan
   included) lives there. The name sets the column width and is never cut. */
.ab-acct-line { display: flex; flex-direction: column; align-items: flex-start; gap: 0.1rem; min-width: 0; }
.ab-acct-id { min-width: 0; white-space: nowrap; }
.ab-badges { display: flex; flex-wrap: nowrap; gap: 0 0; }
.ab-badges .ab-pill:first-child { margin-left: 0; }
.ab-name { font-weight: 700; }
.ab-rank { color: var(--muted); font-size: 0.68rem; margin-right: 0.4rem; }
.ab-pill { font-size: 0.58rem; text-transform: uppercase; letter-spacing: 0.05em; padding: 0.08rem 0.35rem; border-radius: 4px; background: var(--purple-soft); color: var(--purple); margin-left: 0.3rem; vertical-align: 1px; }
.ab-webapp { background: color-mix(in srgb, var(--ok) 16%, transparent); color: var(--ok); }
.ab-def { background: color-mix(in srgb, var(--warn) 16%, transparent); color: var(--warn); }
.ab-nofail { background: var(--line); color: var(--muted); }
.ab-q { white-space: nowrap; }
.ab-mini { display: inline-block; vertical-align: middle; width: 3.4rem; height: 6px; border-radius: 999px; background: var(--line); overflow: hidden; }
.ab-mini-empty { display: block; height: 100%; background: transparent; }
.ab-mini-fill { display: block; height: 100%; border-radius: 999px; }
.ab-mini-locked .ab-mini-fill { background: #c98b00 !important; }
.ab-fill-max { background: #e0954a; }
.ab-fill-lite { background: #35b8ac; }
.ab-fill-images { background: #a78bfa; }
[data-theme="dark"] .ab-fill-max { background: #f0a860; }
[data-theme="dark"] .ab-fill-lite { background: #5ad4c8; }
.ab-rem { font-size: 0.7rem; margin: 0 0.35rem 0 0.2rem; }
.ab-rem-max { color: #c17a2c; }
.ab-rem-lite { color: #1f8f86; }
.ab-rem-images { color: #7c5cf0; }
[data-theme="dark"] .ab-rem-max { color: #f0a860; }
[data-theme="dark"] .ab-rem-lite { color: #5ad4c8; }
[data-theme="dark"] .ab-rem-images { color: #a78bfa; }
.ab-serving { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ab-serving-none { color: var(--muted); opacity: 0.7; }
.ab-tag { font: 700 0.58rem/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.05em; padding: 0.08rem 0.38rem; border-radius: 4px; color: #fff; margin-right: 0.25rem; border: 0; }
.ab-tag-max { background: #c17a2c; }
.ab-tag-lite { background: #1f8f86; }
[data-theme="dark"] .ab-tag-max { background: #f0a860; color: #0d0b14; }
[data-theme="dark"] .ab-tag-lite { background: #5ad4c8; color: #0d0b14; }
.ab-checked { white-space: nowrap; color: var(--muted); }
/* The message block is capped so a long check error cannot widen the
   column and push the table past the viewport. */
.ab-checked > span { display: block; max-width: 7rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ab-dim { color: var(--muted); opacity: 0.7; }
.ab-stale { color: var(--warn); font-weight: 600; }
.ab-err { color: var(--err); font-weight: 700; }
.ab-table th:last-child { text-align: right; }
.ab-actions { text-align: right; white-space: nowrap; }
.ab-actgroup .ab-icon-btn { border-color: transparent; color: var(--muted); background: transparent; }
.ab-actgroup .ab-icon-btn:not(:disabled):hover { border-color: transparent; color: var(--purple); background: var(--purple-soft); }
.ab-actgroup .ab-icon-btn + .ab-icon-btn { margin-left: 0; }
.ab-actgroup .ab-icon-btn:first-child { border-radius: 7px 0 0 7px; }
.ab-actgroup .ab-icon-btn:last-child { border-radius: 0 7px 7px 0; }
.ab-order-sep { display: inline-block; width: 1px; height: 1.35rem; background: var(--line); margin: 0 0.55rem; vertical-align: middle; }
.ab-actions .ab-icon-btn, .ab-actions .ab-actbtn { vertical-align: middle; margin-left: 0.3rem; }
.ab-detail-btn[aria-expanded="true"] { color: var(--purple); border-color: var(--purple); }
.ab-actions .ab-actgroup { vertical-align: middle; }
.ab-btn { padding: 0.26rem 0.62rem; font-size: 0.72rem; font-weight: 600; line-height: 1.3; border-radius: 7px; border: 1px solid var(--line); background: transparent; color: var(--muted); box-shadow: none; }
.ab-btn:not(:disabled):hover { border-color: var(--purple); color: var(--purple); background: var(--purple-soft); }
.ab-btn:disabled { opacity: 0.5; cursor: default; }
.ab-icon-btn { width: 1.9rem; height: 1.9rem; padding: 0; display: inline-flex; align-items: center; justify-content: center; }
.ab-actions .ab-icon-btn { width: 2.1rem; height: 1.9rem; }
.ab-icon-btn svg { display: block; transition: transform .15s ease; }
.ab-icon-btn[aria-expanded="true"] { color: var(--purple); border-color: var(--purple); }
.ab-icon-btn[aria-expanded="true"] svg { transform: rotate(180deg); }
.ab-btnerr { border-color: var(--err) !important; color: var(--err) !important; }
/* One surface for the graph: inside a detail cell and as the combined card
   below the table. */
.ab-detail td, .ab-burn-all { background: color-mix(in srgb, var(--line) 28%, transparent); padding: 0.75rem 0.8rem; font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--text); }
.ab-detail td { border-bottom: 1px solid var(--line); }
/* A scroll container inside a table cell must not widen the table to its
   content: the auto layout would grow the column to the full timeline and
   the plot would never scroll (nor visibly zoom). Width 0 keeps the
   intrinsic contribution zero while min-width 100% fills the cell. */
.ab-burn-host { width: 0; min-width: 100%; }
.ab-burn-all { margin-top: 0.9rem; border: 1px solid var(--line); border-radius: 10px; box-sizing: border-box; }
.ab-detail-grid { display: flex; flex-wrap: wrap; gap: 0.9rem 1.15rem; align-items: flex-end; }
.ab-detail-uid { font-size: 0.68rem; color: var(--muted); align-self: center; display: flex; align-items: center; gap: 0.35rem; max-width: 16rem; min-width: 0; }
.ab-detail-uid code { color: var(--text); user-select: all; font-size: 0.7rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.ab-uid-reveal { background: none; border: 0; padding: 0; margin: 0; font: inherit; cursor: pointer; min-width: 0; display: inline-flex; align-items: center; border-radius: 4px; }
.ab-uid-reveal:hover code, .ab-uid-reveal:focus-visible code { color: var(--purple); }
.ab-uid-reveal:focus-visible { outline: 2px solid var(--purple); outline-offset: 1px; }
.ab-uid-lbl { font-size: 0.58rem; text-transform: uppercase; letter-spacing: 0.07em; color: var(--muted); flex: none; }
.ab-copy { padding: 0.22rem 0.34rem; flex: none; display: inline-flex; }
.ab-detail-acts { display: flex; flex-wrap: wrap; gap: 0.4rem; margin-top: 0.7rem; padding-top: 0.6rem; border-top: 1px solid var(--line); align-items: stretch; }
.ab-detail-acts .ab-btn { flex: 0 0 auto; min-width: 6.8rem; padding: 0.36rem 0.7rem; line-height: 1.35; white-space: nowrap; justify-content: center; }
.ab-detail-acts .ab-act-logout { margin-left: auto; }
.card { position: relative; }
.signin-close { position: absolute; top: 0.7rem; right: 0.75rem; width: 1.75rem; height: 1.75rem; padding: 0; display: inline-flex; align-items: center; justify-content: center; font: 400 1.05rem/1 system-ui, sans-serif; border: 0; border-radius: 6px; background: transparent; color: var(--muted); box-shadow: none; }
.signin-close:hover { background: var(--purple-soft); color: var(--text); }
.ab-add-hint { display: flex; align-items: center; gap: 0.5rem; }
.ab-add-hint .ab-btn { margin-left: auto; flex: none; }
.ab-floor { display: flex; flex-direction: column; gap: 0.2rem; margin: 0; font-weight: 600; }
.ab-floor-lbl { font-size: 0.58rem; text-transform: uppercase; letter-spacing: 0.07em; color: var(--muted); }
.ab-floor-failover { flex-direction: row; align-items: center; gap: 0.4rem; align-self: center; }
.ab-floor-failover .ab-floor-lbl { padding-top: 0; }
.ab-input { width: 5rem; padding: 0.34rem 0.5rem; font: 600 0.76rem/1.2 ui-monospace, SFMono-Regular, Menlo, monospace; text-align: right; border-radius: 7px; border: 1px solid var(--line); background: var(--input, var(--card)); color: var(--text); }
.ab-input:focus { outline: none; border-color: var(--purple); box-shadow: 0 0 0 2px var(--purple-soft); }
.usage-saved { font-size: 0.66rem; color: var(--ok); font-weight: 700; align-self: center; }
/* Mobile active row: the outline on the row is the only accent; stacked
   cells must not add per-cell borders or fills. Kept last so it beats them. */
/* Tablet band: the seven-column table needs ~1100px at its normal sizes,
   so between the phone stack (760px) and that width it would push the page
   sideways. Tighten the columns before stacking wins the width back. */
@media (max-width: 1100px) {
  .ab-table, .ab-burn-all { font-size: 11px; }
  .ab-table th, .ab-table td { padding: 0.5rem 0.5rem; }
  .ab-table th:nth-child(6) { width: 7.2rem; }
  .ab-table th:nth-child(7) { width: 8rem; }
  .ab-actions .ab-icon-btn { width: 1.75rem; }
  .ab-actions .ab-icon-btn, .ab-actions .ab-actbtn { margin-left: 0.1rem; }
  .ab-detail-acts .ab-btn { min-width: 5.4rem; }
}
/* Phone: each account is its own card with a gap; an open details row
   continues the card. Kept last so these rules win over the base ones. */
@media (max-width: 760px) {
  .ab-table thead { display: none; }
  .ab-table { display: block; border: 0; background: transparent; overflow: visible; }
  .ab-table tbody { display: block; }
  .ab-table tr, .ab-table td { display: block; width: 100%; box-sizing: border-box; }
  .ab-row { display: grid !important; grid-template-columns: repeat(6, minmax(0, 1fr));
    gap: 0.35rem 0.5rem; padding: 0.55rem 0.45rem 0.5rem;
    border: 1px solid var(--line); border-radius: 10px; background: var(--card); position: relative; }
  .ab-row:has(+ .ab-detail:not([hidden])) { border-bottom-left-radius: 0; border-bottom-right-radius: 0; border-bottom-color: transparent; }
  .ab-table tr.ab-row:not(:has(+ .ab-detail:not([hidden]))) { margin-bottom: 0.6rem; }
  .ab-detail { border: 1px solid var(--line); border-top: 0; border-radius: 0 0 10px 10px;
    background: var(--card); margin-bottom: 0.6rem; }
  .ab-table .ab-detail[hidden] { display: none; }
  .ab-row td { border: 0; padding: 0.15rem 0.15rem; }
  .ab-row td[data-label]:not([data-label=""])::before { content: attr(data-label) " "; font-size: 0.55rem; text-transform: uppercase; letter-spacing: 0.07em; color: var(--muted); }
  .ab-row td.ab-acct { grid-column: 1 / -1; padding-bottom: 0.35rem; max-width: none; overflow: visible; }
  .ab-row td.ab-acct::before { content: none; }
  .ab-acct-line { gap: 0.15rem; }
  .ab-acct-id { white-space: normal; }
  /* Quotas share one row; the number sits above the bar and the bar
     stretches to the cell width. */
  .ab-row td.ab-q-bucket { grid-column: span 2; min-width: 0; white-space: normal; }
  .ab-row td.ab-q-bucket .ab-mini { height: 8px; }
  .ab-row td.ab-serving { grid-column: 1 / -1; }
  .ab-row td.ab-checked { grid-column: 1 / 4; display: flex; flex-direction: column; justify-content: center;
    align-items: flex-start; gap: 0.05rem; min-height: 1.9rem; white-space: normal; }
  .ab-row td.ab-checked > span { max-width: 100%; white-space: normal; }
  .ab-row td.ab-actions { grid-column: 4 / -1; display: flex; justify-content: flex-end; align-items: center;
    padding-top: 0; min-height: 1.9rem; }
  .ab-row td.ab-actions .ab-order-sep { display: none; }
  .ab-row td.ab-actions .ab-icon-btn { width: 1.9rem; height: 1.9rem; }
  /* One active treatment on phone: the card outline, no cell borders or
     fills (basis rules would paint them per cell). */
  .ab-table .ab-row.ab-active { outline: 1px solid var(--ok); outline-offset: -1px; border-radius: 10px; }
  .ab-table .ab-row.ab-active td { border: 0; background: transparent; }
  .ab-detail td { display: block; }
  .ab-detail td, .ab-burn-all { padding: 0.5rem 0.65rem; }
  .ab-table .ab-detail td { background: transparent; border: 0; }
  /* Mobile detail panel: UID on its own row, the three floors plus the
     failover toggle side by side underneath. Equal columns with inputs that
     fill their cell keep every floor on one row without crushing them.
     Scoped under .ab-detail because the base rules below win otherwise. */
  .ab-detail .ab-detail-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 0.5rem; align-items: start; }
  .ab-detail .ab-detail-uid { grid-column: 1 / -1; max-width: none; }
  .ab-detail .ab-floor { min-width: 0; width: auto; }
  .ab-detail .ab-floor .ab-input { width: 100%; min-width: 0; box-sizing: border-box; }
  .ab-detail .ab-floor-failover { align-self: start; flex-wrap: wrap; }
  .ab-detail .usage-saved { grid-column: 1 / -1; }
  .ab-rank { margin-right: 0.3rem; }
}
${BURN_GRAPH_CSS}`;

export const ACCOUNT_BOARD_BIND = `(function(){
var BUCKETS = ${JSON.stringify(QUOTA_BUCKETS)};
var MAX_BURN_ZOOM = ${MAX_BURN_ZOOM};
function post(id,action,body,onError){
  var opt = body
    ? {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)}
    : {method:'POST'};
  return fetch('/auth/accounts/' + encodeURIComponent(id) + '/' + action, opt)
    .catch(function(){ return null; })
    .then(function(r){ return r && r.ok ? null : r.json(); })
    .then(function(d){
      if (d && d.error) { alert(d.error); if (onError) onError(); return; }
      location.reload();
    });
}
var root = document.querySelector('.ab-root');
if(!root) return;
if(root.querySelector('.acct-add')){root.addEventListener('click',function(ev){if(ev.target.closest && ev.target.closest('.acct-add')){location.href='/auth?add=1';}});}
function flash(el){ if(!el) return; el.hidden=false; clearTimeout(el.__t); el.__t=setTimeout(function(){el.hidden=true;},1200); }
function saveFloors(row,detail){
  var floors = {};
  var inputs = detail.querySelectorAll('.usage-floor-input');
  for (var i=0;i<inputs.length;i++) floors[inputs[i].getAttribute('data-bucket')] = parseInt(inputs[i].value, 10) || 0;
  fetch('/auth/accounts/' + encodeURIComponent(row.getAttribute('data-id')) + '/floors', {
    method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({floors:floors})
  }).then(function(r){ return r.ok ? null : r.json(); })
    .then(function(d){ if(d && d.error){alert(d.error);return;} flash(detail.querySelector('.usage-saved')); })
    .catch(function(){ alert('Saving failed'); });
}
function normalizeFloor(input){
  var prev = input.getAttribute('data-prev');
  if (prev === null) prev = input.defaultValue;
  var raw = String(input.value == null ? '' : input.value).trim();
  if (raw === '') raw = '0';
  if (!/^\\d+$/.test(raw)) { input.value = prev; return null; }
  var n = parseInt(raw, 10);
  input.value = String(n);
  return n;
}
root.addEventListener('change', function(ev){
  var t = ev.target;
  if (!t || !t.classList) return;
  if (t.classList.contains('usage-floor-input')) {
    var detail = t.closest('.ab-detail');
    var row = detail ? detail.previousElementSibling : null;
    if (!row) return;
    var n = normalizeFloor(t);
    if (n === null) return;
    if (String(n) === t.getAttribute('data-prev')) return;
    t.setAttribute('data-prev', String(n));
    clearTimeout(detail.__floorTimer);
    detail.__floorTimer = setTimeout(function(){ saveFloors(row, detail); }, 600);
    return;
  }
  if (t.classList.contains('usage-failover-input')) {
    var row2 = t.closest('.ab-detail');
    var main = row2 ? row2.previousElementSibling : null;
    if (!main) return;
    t.disabled = true;
    fetch('/auth/accounts/' + encodeURIComponent(main.getAttribute('data-id')) + '/failover', {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({enabled:t.checked})
    }).then(function(r){ return r.ok ? null : r.json(); })
      .then(function(d){ if(d && d.error){alert(d.error);t.checked=!t.checked;} t.disabled=false; })
      .catch(function(){ t.checked=!t.checked; t.disabled=false; alert('Saving failed'); });
  }
});
document.addEventListener('click', function(ev){
  var btn = ev.target.closest ? ev.target.closest('button[data-act]') : null;
  if (!btn) return;
  ev.stopPropagation();
  var id = btn.getAttribute('data-id');
  if (!id) return;
  var act = btn.getAttribute('data-act');
  var row = document.querySelector('.ab-row[data-id="' + CSS.escape(id) + '"]');
  if (act === 'use') { post(id, 'activate', null, function(){}); return; }
  if (act === 'serve') {
    btn.disabled = true;
    post(id, 'serve', { buckets: btn.getAttribute('data-buckets').split(',') }, function(){ btn.disabled = false; });
    return;
  }
  if (act === 'revealuid') {
    var code = btn.querySelector('.ab-uid-mask');
    if (!code) return;
    var shown = btn.getAttribute('aria-expanded') === 'true';
    code.textContent = shown
      ? code.getAttribute('data-mask') || ''
      : code.getAttribute('data-uid') || '';
    btn.setAttribute('aria-expanded', shown ? 'false' : 'true');
    btn.setAttribute('aria-label', shown ? 'Show account uid' : 'Hide account uid');
    btn.setAttribute('title', shown ? 'Click to show uid' : 'Click to hide uid');
    return;
  }
  if (act === 'copyuid') {
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(id).catch(function(){});
    return;
  }
  if (act === 'primary') {
    btn.disabled = true;
    post(id, 'primary', null, function(){ btn.disabled = false; });
    return;
  }
  if (act === 'up' || act === 'down') {
    post(id, 'reorder', { delta: act === 'up' ? -1 : 1 });
    return;
  }
  if (act === 'rename') {
    var current = row ? row.getAttribute('data-label') : id;
    var name = prompt('Name for this account:', current);
    if (name === null || !name.trim() || name.trim() === current) return;
    post(id, 'rename', { label: name.trim().slice(0, 60) });
    return;
  }
  if (act === 'toggle') {
    var det = row ? row.nextElementSibling : null;
    if (!det || !det.classList.contains('ab-detail')) return;
    det.hidden = !det.hidden;
    btn.setAttribute('aria-expanded', det.hidden ? 'false' : 'true');
    return;
  }
  if (act === 'logout') {
    var label = row ? row.getAttribute('data-label') : id;
    if (!confirm('Log out ' + label + '? Its Proton session is revoked and its stored tokens are deleted.')) return;
    if (root.getAttribute('data-single') === '1') {
      fetch('/auth/logout', { method: 'POST' }).catch(function(){}).then(function(){ location.href = '/auth'; });
      return;
    }
    post(id, 'logout');
    return;
  }
  if (act === 'relogin') {
    location.href = '/auth?add=1&relogin=1';
    return;
  }
});
var pageActive = null;
var el = document.querySelector('[data-page-active]');
if (el) pageActive = el.getAttribute('data-page-active');
var pageServing = null;
var elServing = document.querySelector('[data-page-serving]');
if (elServing) pageServing = elServing.getAttribute('data-page-serving');
var reloadArmed = false;
function applyLive(d){
  if (!d) return;
  if (d.activeId !== undefined && String(d.activeId) !== String(pageActive)) {
    if (reloadArmed) return;
    reloadArmed = true;
    location.reload();
    return;
  }
  if (d.serving && pageServing !== null) {
    if (JSON.stringify(d.serving) !== pageServing) {
      if (reloadArmed) return;
      reloadArmed = true;
      location.reload();
      return;
    }
  }
  reloadArmed = false;
  var list = d.accounts || [];
  for (var i = 0; i < list.length; i++) {
    var id = CSS.escape(list[i].id);
    var row = document.querySelector('.ab-row[data-id="' + id + '"]');
    if (!row) continue;
    if (list[i].b) {
      var cells = row.querySelectorAll('.ab-q-bucket');
      for (var k = 0; k < cells.length && k < list[i].b.length; k++) cells[k].innerHTML = list[i].b[k];
    }
    var c = row.querySelector('.ab-checked');
    if (c && list[i].chk !== undefined) c.innerHTML = list[i].chk;
    if (list[i].err !== undefined) row.classList.toggle('ab-errrow', !!list[i].err);
    if (list[i].burn !== undefined) {
      swapBurn(document.querySelector('.ab-burn-host[data-burn-for="' + id + '"]'), list[i].burn);
    }
  }
  if (d.burnAll !== undefined) {
    swapBurn(document.querySelector('.ab-burn-all'), d.burnAll);
  }
}
// Replace a graph's markup in place. Compare against the last written string,
// not innerHTML: browsers normalize markup, so innerHTML would never equal the
// source and the graph would be rebuilt (killing a hover tooltip) every poll.
// Zoom and scroll position survive so the 10s refresh does not snap the view
// back to the full 48h.
function swapBurn(host, html){
  if (!host || host.__burn === html) return;
  var sc0 = host.querySelector('.ab-burn-scroll');
  var pos0 = sc0 ? sc0.scrollLeft : 0;
  var zoom0 = sc0 ? (Number(sc0.getAttribute('data-zoom')) || 1) : 1;
  var pinned = [];
  var oldChips = host.querySelectorAll('.ab-burn-chip[aria-pressed="true"]');
  for (var p = 0; p < oldChips.length; p++) pinned.push(chipKey(oldChips[p]));
  host.innerHTML = html;
  host.__burn = html;
  var sc1 = host.querySelector('.ab-burn-scroll');
  if (sc1 && sc1.clientWidth) {
    if (zoom0 > 1) setBurnZoom(sc1, zoom0);
    sc1.scrollLeft = pos0;
  }
  // Pinned legend chips survive the 10s refresh like zoom and scroll.
  if (pinned.length) {
    var graph = host.querySelector('.ab-burn');
    var chips = graph ? graph.querySelectorAll('.ab-burn-chip') : [];
    for (var c = 0; c < chips.length; c++) {
      if (pinned.indexOf(chipKey(chips[c])) !== -1) chips[c].setAttribute('aria-pressed', 'true');
    }
    applyChipFilter(graph, null);
  }
}
function tick(){
  fetch('/auth/quota-live').then(function(r){ return r.ok ? r.json() : null; }).then(applyLive).catch(function(){});
}
function showBurnAt(svg, clientX){
  var graph = svg.closest('.ab-burn');
  if(!graph) return;
  var readout = graph.querySelector('.ab-burn-readout');
  if(!readout) return;
  var ticks = Number(graph.getAttribute('data-ticks'));
  var clocks = (graph.getAttribute('data-clock') || '').split(' ');
  if(!ticks || clocks.length < ticks) return;
  var r = svg.getBoundingClientRect();
  if(r.width <= 0) return;
  var frac = Math.min(1, Math.max(0, (clientX - r.left) / r.width));
  var slot = Math.min(ticks - 1, Math.floor(frac * ticks));
  var g = svg.querySelector('g[data-slot="' + slot + '"]');
  var at = clocks[slot];
  var future = slot >= Number(graph.getAttribute('data-now-slot') || ticks);
  var parts = g && g.getAttribute('data-tip') ? g.getAttribute('data-tip').split(' \u00b7 ') : [];
  parts.shift();
  readout.textContent = '';
  var time = document.createElement('span');
  time.className = 'ab-burn-rd-seg ab-burn-rd-time';
  time.textContent = at;
  readout.appendChild(time);
  if (!parts.length) parts = [future ? 'no return' : 'no burn'];
  for (var i = 0; i < parts.length; i++) {
    var seg = document.createElement('span');
    var first = parts[i].charAt(0);
    seg.className = 'ab-burn-rd-seg' + (first === '+' || parts[i].indexOf('back ') === 0 ? ' ab-burn-rd-back' : '');
    burnSegText(seg, parts[i]);
    readout.appendChild(seg);
  }
}
// A tooltip segment is plain text ("est max 5", "RA max 2, lite 1"); the
// readout paints each bucket count in its bucket color like the header.
function burnSegText(el, text){
  var words = text.split(' ');
  var buf = '';
  for (var i = 0; i < words.length; i++) {
    var w = words[i];
    var next = words[i + 1];
    var comma = next !== undefined && next.charAt(next.length - 1) === ',';
    var n = next === undefined ? '' : (comma ? next.slice(0, -1) : next);
    var counted = BUCKETS.indexOf(w) !== -1 && n !== '' && /^\\d+$/.test(n);
    if (!counted) { buf += w + (i + 1 < words.length ? ' ' : ''); continue; }
    el.appendChild(document.createTextNode(buf + w + ' '));
    var b = document.createElement('b');
    b.className = 'ab-burn-num-' + w;
    b.textContent = n;
    el.appendChild(b);
    buf = comma ? ', ' : (i + 2 < words.length ? ' ' : '');
    i++;
  }
  if (buf) el.appendChild(document.createTextNode(buf));
}
root.addEventListener('mousemove', function(ev){
  var svg = ev.target && ev.target.closest ? ev.target.closest('.ab-burn-svg') : null;
  if(svg) showBurnAt(svg, ev.clientX);
});
root.addEventListener('touchstart', function(ev){
  var svg = ev.target && ev.target.closest ? ev.target.closest('.ab-burn-svg') : null;
  if(svg && ev.touches && ev.touches[0]) showBurnAt(svg, ev.touches[0].clientX);
}, {passive: true});
// The default view is the whole 48h fitted into the card (no scroll, no
// hidden part). Zooming scales the canvas beyond the card until it scrolls;
// wheel and pinch zoom around the cursor, Shift+wheel pans.
function setBurnZoom(sc, next){
  var cv = sc.querySelector('.ab-burn-canvas');
  if(!cv) return;
  next = Math.min(MAX_BURN_ZOOM, Math.max(1, next));
  if(next <= 1){
    cv.style.minWidth = '';
    sc.removeAttribute('data-zoom');
    return;
  }
  sc.setAttribute('data-zoom', String(next));
  cv.style.minWidth = Math.round(sc.clientWidth * next) + 'px';
}
function burnZoom(sc, factor, clientX){
  var z = Number(sc.getAttribute('data-zoom')) || 1;
  var next = Math.min(MAX_BURN_ZOOM, Math.max(1, z * factor));
  if(next === z) return;
  var r = sc.getBoundingClientRect();
  var px = Math.min(Math.max(clientX - r.left, 0), r.width);
  var frac = (sc.scrollLeft + px) / Math.max(1, sc.scrollWidth);
  setBurnZoom(sc, next);
  sc.scrollLeft = frac * sc.scrollWidth - px;
}
// Zoomed in, the canvas overflows and can be dragged sideways with the
// mouse (touch scrolls natively).
var burnDrag = null;
root.addEventListener('pointerdown', function(ev){
  if(ev.pointerType === 'touch' || ev.button !== 0) return;
  var sc = ev.target && ev.target.closest ? ev.target.closest('.ab-burn-scroll') : null;
  if(!sc || sc.scrollWidth <= sc.clientWidth) return;
  burnDrag = { sc: sc, x: ev.clientX, left: sc.scrollLeft, id: ev.pointerId };
  sc.classList.add('ab-burn-drag');
  if(sc.setPointerCapture) sc.setPointerCapture(ev.pointerId);
});
root.addEventListener('pointermove', function(ev){
  if(!burnDrag || ev.pointerId !== burnDrag.id) return;
  burnDrag.sc.scrollLeft = burnDrag.left - (ev.clientX - burnDrag.x);
});
function endBurnDrag(ev){
  if(!burnDrag || (ev && ev.pointerId !== burnDrag.id)) return;
  burnDrag.sc.classList.remove('ab-burn-drag');
  burnDrag = null;
}
root.addEventListener('pointerup', endBurnDrag);
root.addEventListener('pointercancel', endBurnDrag);
root.addEventListener('wheel', function(ev){
  var sc = ev.target && ev.target.closest ? ev.target.closest('.ab-burn-scroll') : null;
  if(!sc || ev.ctrlKey) return;
  if(ev.shiftKey || Math.abs(ev.deltaY) <= Math.abs(ev.deltaX)){
    if(sc.scrollWidth <= sc.clientWidth) return;
    sc.scrollLeft += ev.shiftKey ? ev.deltaY : ev.deltaX;
    ev.preventDefault();
    return;
  }
  burnZoom(sc, ev.deltaY < 0 ? 1.2 : 1 / 1.2, ev.clientX);
  ev.preventDefault();
}, {passive: false});
// Pinch on a touch screen zooms the timeline around the pinch midpoint.
var pinch = null;
function touchSpread(t){ return Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY); }
root.addEventListener('touchstart', function(ev){
  var sc = ev.target && ev.target.closest ? ev.target.closest('.ab-burn-scroll') : null;
  if(!sc || !ev.touches || ev.touches.length !== 2) return;
  pinch = { sc: sc, d: touchSpread(ev.touches) };
}, {passive: true});
root.addEventListener('touchmove', function(ev){
  if(!pinch || !ev.touches || ev.touches.length !== 2) return;
  var d = touchSpread(ev.touches);
  if(!pinch.d || !d) return;
  var mid = (ev.touches[0].clientX + ev.touches[1].clientX) / 2;
  burnZoom(pinch.sc, d / pinch.d, mid);
  pinch.d = d;
  ev.preventDefault();
}, {passive: false});
function endPinch(){ pinch = null; }
root.addEventListener('touchend', endPinch);
root.addEventListener('touchcancel', endPinch);
// Legend chips: hovering one keeps only the slices it stands for and dims
// the rest — bucket chips match on the bucket, est/return flags on their
// marker, account chips on the layer.
function chipMatch(chip, slice){
  var dim = chip.getAttribute('data-dim');
  var val = chip.getAttribute('data-value');
  if(dim === 'bucket') return slice.getAttribute('data-bucket') === val;
  if(dim === 'est') return slice.getAttribute('data-est') === '1';
  if(dim === 'return') return slice.getAttribute('data-return') === '1';
  if(dim === 'acct') return slice.getAttribute('data-acct') === val;
  return true;
}
function chipKey(chip){
  return chip.getAttribute('data-dim') + '=' + chip.getAttribute('data-value');
}
// A clicked chip stays pinned: several chips can be pinned at once. Chips of
// the same kind combine as "either" (two accounts), kinds narrow each other
// (an account and the max bucket → that account's max slices). A hovered
// chip previews on its own until the pointer leaves.
function chipHit(groups, slice){
  for(var d = 0; d < groups.length; d++){
    var list = groups[d].list;
    var any = false;
    for(var k = 0; k < list.length && !any; k++){
      any = chipMatch(list[k], slice);
    }
    if(!any) return false;
  }
  return true;
}
function addToGroup(groups, chip){
  var dim = chip.getAttribute('data-dim');
  for(var j = 0; j < groups.length; j++){
    if(groups[j].dim === dim){ groups[j].list.push(chip); return; }
  }
  groups.push({ dim: dim, list: [chip] });
}
function applyChipFilter(graph, hoverChip){
  if(!graph) return;
  var groups = [];
  if(hoverChip){
    addToGroup(groups, hoverChip);
  } else {
    var pins = 0;
    var chips = graph.querySelectorAll('.ab-burn-chip');
    for(var c = 0; c < chips.length; c++){
      if(chips[c].getAttribute('aria-pressed') === 'true'){ pins++; addToGroup(groups, chips[c]); }
    }
    // The clear button only appears while at least one chip is pinned.
    graph.classList.toggle('ab-has-pins', pins > 0);
  }
  var slices = graph.querySelectorAll('rect[data-bucket]');
  for(var i = 0; i < slices.length; i++){
    var hit = groups.length > 0 && chipHit(groups, slices[i]);
    slices[i].classList.toggle('ab-slice-dim', groups.length > 0 && !hit);
    slices[i].classList.toggle('ab-slice-hit', hit);
  }
}
function chipFrom(ev){
  return ev.target && ev.target.closest ? ev.target.closest('.ab-burn-chip') : null;
}
root.addEventListener('mouseover', function(ev){
  var chip = chipFrom(ev);
  if(chip) applyChipFilter(chip.closest('.ab-burn'), chip);
});
root.addEventListener('mouseout', function(ev){
  var chip = chipFrom(ev);
  if(chip) applyChipFilter(chip.closest('.ab-burn'), null);
});
root.addEventListener('focusin', function(ev){
  var chip = chipFrom(ev);
  if(chip) applyChipFilter(chip.closest('.ab-burn'), chip);
});
root.addEventListener('focusout', function(ev){
  var chip = chipFrom(ev);
  if(chip) applyChipFilter(chip.closest('.ab-burn'), null);
});
function clearChips(graph){
  if(!graph) return;
  var chips = graph.querySelectorAll('.ab-burn-chip[aria-pressed="true"]');
  for(var i = 0; i < chips.length; i++) chips[i].setAttribute('aria-pressed', 'false');
  applyChipFilter(graph, null);
}
function toggleChip(chip){
  var on = chip.getAttribute('aria-pressed') === 'true';
  chip.setAttribute('aria-pressed', on ? 'false' : 'true');
  // After a click the pointer still sits on the chip; show the pinned
  // combination right away instead of the hover preview.
  applyChipFilter(chip.closest('.ab-burn'), null);
}
root.addEventListener('click', function(ev){
  var clr = ev.target && ev.target.closest ? ev.target.closest('.ab-burn-clear') : null;
  if(clr){
    clearChips(clr.closest('.ab-burn'));
    return;
  }
  var chip = chipFrom(ev);
  if(chip) toggleChip(chip);
});
root.addEventListener('keydown', function(ev){
  if(ev.key !== 'Enter' && ev.key !== ' ') return;
  var chip = chipFrom(ev);
  if(!chip) return;
  ev.preventDefault();
  toggleChip(chip);
});
// The corner button appears while zoomed in and returns to the whole 48h.
root.addEventListener('click', function(ev){
  var btn = ev.target && ev.target.closest ? ev.target.closest('.ab-burn-zoomout') : null;
  if(!btn) return;
  var sc = btn.closest('.ab-burn').querySelector('.ab-burn-scroll');
  if(sc) setBurnZoom(sc, 1);
});
setInterval(tick, 10000);
tick();
})();`;
