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

/** Snapshot subset the board reads (same shape the /auth hook provides). */
export interface BoardSnapshot {
  checkedAt?: number;
  checkError?: string | null;
  checkErrorAt?: number;
  buckets: Partial<Record<string, TrackerBucketView>>;
}

export interface AccountBoardOptions {
  accounts: AccountMeta[];
  activeId: string | null;
  maxAccounts: number;
  singleMode: boolean;
  showAddForm: boolean;
  quota: ((id: string) => BoardSnapshot | null) | null;
  serving: Record<string, string | null> | null;
  routing: "account" | "bucket";
}

export function boardBucketBar(
  snap: BoardSnapshot | null,
  bucket: QuotaBucketName,
): string {
  const q = snap?.buckets[bucket];
  const cls = `ab-fill-${bucket}`;
  if (!q || q.updatedAt === 0) {
    return `<span class="ab-dim">—</span>`;
  }
  if (q.remaining === null) {
    return `<span class="ab-mini" title="${bucket}: no limit"><span class="ab-mini-fill ${cls}" style="width:100%"></span></span><b class="ab-rem ab-rem-${bucket}">∞</b>`;
  }
  const pct = q.percent ?? Math.min(100, q.remaining);
  const locked = q.lockedAt !== null && q.lockedAt !== undefined;
  const title = `${bucket}: ${q.remaining} left${q.percent !== null ? ` (${q.percent}%)` : ""}${locked ? " · locked" : q.refreshing ? " · recovering" : ""}`;
  return `<span class="ab-mini${locked ? " ab-mini-locked" : ""}" title="${escapeHtml(title)}"><span class="ab-mini-fill ${cls}" style="width:${Math.max(0, Math.min(100, pct))}%"></span></span><b class="ab-rem ab-rem-${bucket}">${q.remaining}</b>`;
}

export function boardMiniBars(snap: BoardSnapshot | null): string {
  if (!snap) return "";
  return QUOTA_BUCKETS.map((b) => boardBucketBar(snap, b)).join(" ");
}

export function boardChecked(snap: BoardSnapshot | null): string {
  if (!snap) return `<span class="ab-dim">—</span>`;
  if (snap.checkError) {
    const triedAt = snap.checkErrorAt ?? 0;
    const tried =
      triedAt > 0 ? ` Last try: ${new Date(triedAt).toLocaleString()}.` : " Last try: unknown.";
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
  const tags = MESSAGE_BUCKETS.map((b) =>
    active.includes(b)
      ? `<span class="ab-tag ab-tag-${b}">${b.toUpperCase()}</span>`
      : `<span class="ab-tag ab-tag-ghost" aria-hidden="true">${b.toUpperCase()}</span>`,
  ).join("");
  const dash = active.length
    ? ""
    : `<span class="ab-dim ab-serving-none">—</span>`;
  return `<span class="ab-serving-slot">${dash}${tags}</span>`;
}

function accountCell(a: AccountMeta, active: boolean, order: number, multi: boolean): string {
  const rank = multi ? `<span class="ab-rank" title="Failover rotation position: the box moves to the next account in this order">#${order}</span>` : "";
  const plan = a.plan
    ? `<span class="ab-pill ab-plan" title="Auto-detected from your Proton entitlements">${escapeHtml(a.plan)}</span>`
    : "";
  const badges = [
    active ? `<span class="ab-pill ab-webapp" title="Used by the web app">webapp</span>` : "",
    a.primary ? `<span class="ab-pill ab-def" title="Default account: first failover target">default</span>` : "",
    a.failover === false ? `<span class="ab-pill ab-nofail" title="Failover disabled for this account">no failover</span>` : "",
  ].join("");
  return `${rank}<span class="ab-name">${escapeHtml(a.label)}</span>${plan}${badges}`;
}

function actionsCell(
  a: AccountMeta,
  active: boolean,
  singleMode: boolean,
  dead: boolean,
  first: boolean,
  last: boolean,
): string {
  if (singleMode) {
    return `<button type="button" class="secondary ab-btn" data-act="rename" data-id="${escapeHtml(a.id)}">Rename</button> <button type="button" class="secondary" id="logout" title="Log out (revokes the session)">Log out</button>`;
  }
  const arrow = (act: string, title: string, path: string, disabled: boolean) =>
    `<button type="button" class="ab-btn ab-icon-btn" data-act="${act}" data-id="${escapeHtml(a.id)}" title="${title}" aria-label="${title}"${disabled ? " disabled" : ""}><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg></button>`;
  return (
    `<span class="ab-actgroup">` +
    arrow("up", "Move up", "M6 15l6-6 6 6", first) +
    arrow("down", "Move down", "M6 9l6 6 6-6", last) +
    `</span><span class="ab-order-sep" aria-hidden="true"></span>` +
    (dead ? `<button type="button" class="ab-btn ab-btnerr ab-actbtn" data-act="relogin" data-id="${escapeHtml(a.id)}">Relogin</button>` : "") +
    `<button type="button" class="ab-btn ab-icon-btn ab-detail-btn" data-act="toggle" data-id="${escapeHtml(a.id)}" aria-label="Show details" aria-expanded="false"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg></button>`
  );
}

function detailsRow(a: AccountMeta, routing: "account" | "bucket", active: boolean): string {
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
  return `<tr class="ab-detail" hidden data-detail="${id}"><td colspan="7">
<div class="ab-detail-grid">
  <span class="ab-detail-uid" title="${id}"><span class="ab-uid-lbl">uid</span><code>${id}</code> <button type="button" class="ab-btn ab-copy" data-act="copyuid" data-id="${id}" title="Copy uid" aria-label="Copy uid"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg></button></span>
  ${floorInput("max", a.floors?.max)}
  ${floorInput("lite", a.floors?.lite)}
  ${floorInput("images", a.floors?.images)}
  <label class="ab-floor ab-floor-failover" title="Unchecked: this account stays out of failover and recovery hunt — its quota stays yours alone (phone app, web)"><input type="checkbox" class="usage-failover-input" ${a.failover === false ? "" : "checked"}> <span class="ab-floor-lbl">failover</span></label>
  <span class="usage-saved" hidden>Saved</span>
</div>
<div class="ab-detail-acts">${actBtn("primary", a.primary ? "default \u2713" : "make default", "", a.primary ? " disabled" : "")}${activeBtn}${serve}${actBtn("rename", "rename")}${actBtn("remove", "remove", "ab-btnerr ab-act-remove")}</div>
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

export function renderAccountBoard(opts: AccountBoardOptions): string {
  const rows = opts.accounts
    .map((a, idx) => {
      const active = a.id === opts.activeId;
      const snap = opts.quota ? opts.quota(a.id) : null;
      const dead = accountErrorState(a, snap);
      return `<tr class="ab-row${active ? " ab-active" : ""}${dead ? " ab-errrow" : ""}" data-id="${escapeHtml(a.id)}" data-label="${escapeHtml(a.label)}">
<td class="ab-acct" data-label="account">${accountCell(a, active, idx + 1, !opts.singleMode)}</td>
<td class="ab-q ab-q-bucket" data-label="max">${boardBucketBar(snap, "max")}</td>
<td class="ab-q ab-q-bucket" data-label="lite">${boardBucketBar(snap, "lite")}</td>
<td class="ab-q ab-q-bucket" data-label="img">${boardBucketBar(snap, "images")}</td>
<td class="ab-serving" data-label="serving">${servingCell(a, opts.serving)}</td>
<td class="ab-checked" data-label="checked" data-checked="${escapeHtml(a.id)}">${boardChecked(snap)}</td>
<td class="ab-actions" data-label="">${actionsCell(a, active, opts.singleMode, dead, idx === 0, idx === opts.accounts.length - 1)}</td>
</tr>${opts.singleMode ? "" : detailsRow(a, opts.routing, active)}`;
    })
    .join("\n");
  const full = opts.maxAccounts > 0 && opts.accounts.length >= opts.maxAccounts;
  const addTitle = full
    ? `Account limit reached (${opts.maxAccounts}). Remove an account first.`
    : "Sign in with another Proton account";
  const add =
    opts.singleMode
      ? ""
      : opts.showAddForm
        ? `<p class="hint ab-add-hint" style="margin:0.6rem 0 0">Sign in below with the new account — it becomes the active one; switch back anytime via the board.</p>`
        : `<button type="button" class="secondary acct-add" id="addAccountBtn" style="margin-top:0.6rem"${full ? " disabled" : ""} title="${escapeHtml(addTitle)}">+ Add account</button>`;
  const heading = opts.singleMode
    ? `<div class="acct-head"><span>Account · quota &amp; reservation</span><span class="acct-count">${opts.accounts.length}</span></div>`
    : `<div class="acct-head"><span>Accounts · quota &amp; reservation</span><span class="acct-count">${opts.accounts.length}${opts.maxAccounts > 0 ? ` / ${opts.maxAccounts}` : ""}</span></div>`;
  return `<div class="accounts${opts.singleMode ? " accounts-single" : ""} ab-root" data-routing="${escapeHtml(opts.routing)}">
${heading}
<p class="hint ab-intro" style="margin:0.3rem 0 0.5rem"><details class="quota-explain"><summary>How quota, floors &amp; locks work</summary><p>Every account has a limit on how many messages you can send to each model tier — <strong>MAX</strong> (the strongest models), <strong>LITE</strong> (the faster ones) and <strong>IMG</strong> (image generation) — each counted separately. It is not one message per prompt: <strong>everything Lumo does costs one</strong> — reading files, running commands, thinking, each answer, every round of tool use. Proton frees each of them again <strong>24 hours after it was sent</strong> (a rolling window, not a daily reset at midnight) — images after 1 week. So usage trickles back all day and the bars refill gradually.</p><p><strong>Floors</strong> make the box stop early: it leaves the last N messages of a tier untouched, so you can still chat in the Proton app or on the web. At or below the floor the box treats the tier as exhausted and fails over, as if Proton had sent a rate-limit error.</p><p>Once a tier hits its floor it stays <strong>locked</strong> (amber bar) until it recovers to the configured resume percent of the total, so the trickle is not burned the moment it arrives.</p></details></p>
<table class="ab-table"><thead><tr><th>ACCOUNT</th><th>MAX</th><th>LITE</th><th>IMG</th><th>SERVING</th><th>CHECKED</th><th></th></tr></thead>
<tbody>
${rows}
</tbody></table>
${add}
</div>`;
}

export const ACCOUNT_BOARD_CSS = `
.ab-root { max-width: 82rem; margin-inline: auto; }
.wrap > .card { max-width: 82rem; margin-inline: auto; }
.ab-q-bucket { white-space: nowrap; min-width: 6.5rem; }
.ab-q-bucket .ab-mini { width: 3.2rem; }
@media (max-width: 760px) {
  .ab-table thead { display: none; }
  .ab-table, .ab-table tbody, .ab-table tr, .ab-table td { display: block; width: 100%; box-sizing: border-box; }
  .ab-table { border-radius: 10px; }
  .ab-row { display: grid !important; grid-template-columns: 1fr 1fr; gap: 0 0.6rem; padding: 0.55rem 0.1rem 0.35rem; border-bottom: 1px solid var(--line); position: relative; }
  .ab-row td { border: 0; padding: 0.15rem 0.65rem; }
  .ab-row td[data-label]:not([data-label=""])::before { content: attr(data-label) " "; font-size: 0.55rem; text-transform: uppercase; letter-spacing: 0.07em; color: var(--muted); }
  .ab-row td.ab-acct { grid-column: 1 / -1; padding-bottom: 0.35rem; white-space: normal; max-width: none; overflow: visible; }
  .ab-row td.ab-acct::before { content: none; }
  .ab-row td.ab-q-bucket { display: inline-flex; flex-direction: column; gap: 0.15rem; }
  .ab-row td.ab-serving { grid-column: 1; }
  .ab-row td.ab-checked { grid-column: 2; }
  .ab-row td.ab-actions { grid-column: 1 / -1; text-align: left; padding-top: 0.45rem; }
  .ab-row.ab-active td { border: 0; }
  .ab-row.ab-active { outline: 1px solid var(--ok); outline-offset: -2px; border-radius: 8px; background: color-mix(in srgb, var(--ok) 8%, transparent); }
  .ab-detail td { display: block; padding: 0.5rem 0.65rem; }
  .ab-rank { margin-right: 0.3rem; }
}
.ab-root .acct-head { display: flex; justify-content: space-between; align-items: baseline; gap: 0.75rem; margin: 0; font-size: 1.08rem; font-weight: 700; letter-spacing: -0.02em; }
.ab-root .acct-head .acct-count { color: var(--muted); font-size: 0.72rem; font-weight: 650; padding: 0.12rem 0.45rem; border: 1px solid var(--line); border-radius: 999px; }
.ab-table { width: 100%; border-collapse: collapse; background: var(--card); border: 1px solid var(--line); border-radius: 10px; overflow: hidden; font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--text); }
.ab-table th { text-align: left; font-size: 0.6rem; text-transform: uppercase; letter-spacing: 0.07em; color: var(--muted); border-bottom: 1px solid var(--line); padding: 0.6rem 0.8rem; white-space: nowrap; }
.ab-table td { border-bottom: 1px solid var(--line); padding: 0.65rem 0.8rem; vertical-align: middle; }
.ab-row.ab-active td { background: color-mix(in srgb, var(--ok) 8%, transparent); border-top: 1px solid var(--ok); border-bottom: 1px solid var(--ok); }
.ab-row.ab-active td:first-child { border-left: 1px solid var(--ok); }
.ab-row.ab-active td:last-child { border-right: 1px solid var(--ok); }
.ab-row.ab-errrow td { background: color-mix(in srgb, var(--err) 9%, transparent); }
.ab-acct { white-space: nowrap; max-width: 22rem; overflow: hidden; text-overflow: ellipsis; }
.ab-name { font-weight: 700; }
.ab-plan { margin-left: 0.35rem; margin-right: 0; }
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
.ab-serving { white-space: nowrap; }
.ab-serving-slot { position: relative; display: inline-flex; align-items: center; }
.ab-serving-none { position: absolute; left: 0; top: 50%; transform: translateY(-50%); }
.ab-tag-ghost { visibility: hidden; }
.ab-tag { font: 700 0.58rem/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: 0.05em; padding: 0.08rem 0.38rem; border-radius: 4px; color: #fff; margin-right: 0.25rem; border: 0; }
.ab-tag-max { background: #c17a2c; }
.ab-tag-lite { background: #1f8f86; }
[data-theme="dark"] .ab-tag-max { background: #f0a860; color: #0d0b14; }
[data-theme="dark"] .ab-tag-lite { background: #5ad4c8; color: #0d0b14; }
.ab-checked { white-space: nowrap; color: var(--muted); }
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
.ab-detail td { background: color-mix(in srgb, var(--line) 28%, transparent); border-bottom: 1px solid var(--line); padding: 0.75rem 0.8rem; }
.ab-detail-grid { display: flex; flex-wrap: wrap; gap: 0.9rem 1.15rem; align-items: flex-end; }
.ab-detail-uid { font-size: 0.68rem; color: var(--muted); align-self: center; display: flex; align-items: center; gap: 0.35rem; max-width: 16rem; min-width: 0; }
.ab-detail-uid code { color: var(--text); user-select: all; font-size: 0.7rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.ab-uid-lbl { font-size: 0.58rem; text-transform: uppercase; letter-spacing: 0.07em; color: var(--muted); flex: none; }
.ab-copy { padding: 0.22rem 0.34rem; flex: none; display: inline-flex; }
.ab-detail-acts { display: flex; flex-wrap: wrap; gap: 0.4rem; margin-top: 0.7rem; padding-top: 0.6rem; border-top: 1px solid var(--line); align-items: stretch; }
.ab-detail-acts .ab-btn { flex: 0 0 auto; min-width: 6.8rem; padding: 0.36rem 0.7rem; line-height: 1.35; white-space: nowrap; justify-content: center; }
.ab-detail-acts .ab-act-remove { margin-left: auto; }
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
`;

export const ACCOUNT_BOARD_BIND = `(function(){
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
  if (ev.target.closest('#logout')) return;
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
  if (act === 'remove') {
    var label = row ? row.getAttribute('data-label') : id;
    if (!confirm('Remove ' + label + ' from lumo-box? Its Proton session is revoked and its stored tokens are deleted.')) return;
    post(id, 'remove');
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
  }
}
function tick(){
  fetch('/auth/quota-live').then(function(r){ return r.ok ? r.json() : null; }).then(applyLive).catch(function(){});
}
setInterval(tick, 10000);
tick();
})();`;
