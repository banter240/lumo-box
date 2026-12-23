/**
 * Auth API routes
 *
 * - GET  /auth            - Login page (no API key)
 * - POST /auth/sign-in/start|status|cancel — Proton desktop sign-in (any device)
 * - POST /auth/logout     - Sign out (no API key; server stays up)
 * - POST /v1/auth/logout  - Revoke session, delete tokens, exit process
 * - POST /v1/auth/refresh - Manually trigger token refresh
 * - GET  /v1/auth/status  - Get current auth status
 */

import { existsSync } from "fs";
import { Router, Request, Response } from "express";
import { EndpointDependencies } from "../types.js";
import { peekAutoSyncService } from "../../conversations/index.js";
import { logger } from "../../app/logger.js";
import { updateAuthConfig } from "../../auth/update-config.js";
import { isCaptchaAuthError } from "../../auth/sync-capability.js";
import { deleteTokenCache } from "../../auth/logout.js";
import {
  beginDesktopLogin,
  checkDesktopLogin,
  cancelDesktopLogin,
  isDesktopLoginNeededError,
} from "../../auth/desktop-login.js";
import { sendAuthRequired, safeConfig } from "../error-handler.js";
import { htmlPage, escapeHtml } from "../web-ui.js";
import { isLocalRequest } from "../access.js";
import { VERSION } from "../../app/version.js";
import { getMultiAccountConfig, getWebappConfig } from "../../app/config.js";
import { APP, PORTS } from "../../app/const.js";
import {
  broadcastAccountSwitched,
  type AccountMeta,
} from "../../auth/accounts/index.js";
import { revokeSession } from "../../auth/logout.js";
import { createProtonApi } from "../../auth/api-factory.js";
import type { PlanName, QuotaBucketName } from "../../auth/accounts/plans.js";
import { QUOTA_BUCKETS, MESSAGE_BUCKETS } from "../../auth/accounts/plans.js";
import type {
  TrackerBucketView,
  TrackerSnapshotView,
} from "../../auth/accounts/quota-tracker.js";
export interface AuthRouterHooks {
  onAuthenticated?: (accountId?: string) => Promise<void>;
  onLoggedOut?: () => void | Promise<void>;
  getSessionNotice?: () => string | null;
  /** Boot the given account slot into the running server. */
  onAccountActivated?: (id: string) => Promise<void>;
  /** An account was ADDED to a non-empty roster: keep the current
   * account active and seed the new slot's quota (free probe). */
  onAccountAdded?: (id: string) => Promise<void>;
  /** Boot the next account (or clear auth) after the active slot was removed. */
  onAccountRemoved?: (id: string | null) => Promise<string | null | undefined>;
  /** Account roster + active id for the /auth account list. */
  listAccounts?: () => Promise<{
    accounts: AccountMeta[];
    activeId: string | null;
  }>;
  /** Live quota per account; optional so tests/single-account servers
   * can omit it. Buckets are loosely keyed (string) so partial fixture
   * maps stay assignable while the per-bucket shape stays pinned to the
   * tracker's SSOT view. */
  accountQuota?: (id: string) => QuotaSnapLoose | null;
  /** Persist per-bucket reservation floors: quota at/below the floor
   * counts as depleted for the box, reserving the remainder for other
   * clients. */
  setAccountFloors?: (
    id: string,
    floors: Partial<Record<QuotaBucketName, number>>,
  ) => Promise<void>;
  /** Failover opt-out: false removes the account from the failover
   * rotation and the re-probe hunt. */
  setAccountFailover?: (id: string, enabled: boolean) => Promise<void>;
  /** Make this account the DEFAULT account: first failover target and the
   * balanced drain's endpoint. Exactly one account holds the flag. */
  setAccountPrimary?: (id: string) => Promise<void>;
  /** Cosmetic label rename; manifest-only, never touches slots or the
   * active session. */
  onAccountRenamed?: (id: string, label: string) => Promise<string>;
  /** Roster reorder; the manifest order decides the failover sequence.
   * delta -1 = up, +1 = down. */
  onAccountReordered?: (id: string, delta: -1 | 1) => Promise<void>;
  /** Bucket-routing serve (routing "bucket"): move the per-tier serving
   * pointers for the given message buckets to this account. NO home
   * swap, NO session reboot, NO affinity migration — the pointer move
   * affects new requests only; bound conversations stay on their
   * account until the pool truly walls. The implementation owns the
   * live-probe + write-margin gate and throws a clear Error when the
   * target is walled or near-floor. */
  serveAccount?: (id: string, buckets: ("max" | "lite")[]) => Promise<void>;
}

/** Slim one-line session kicker shown above the roster in BOTH modes;
 * server state itself lives in the nav (status dot, version chip). */
function sessionKicker(method?: string): string {
  const how = method === "rclone" ? "rclone" : "Proton";
  return `<p class="hint" style="margin:0 0 0.2rem">Signed in via ${how} — clients (OpenCode, Home Assistant, …) can call this server.</p>`;
}

/** Last-check chip inside the account card: "✓ 2 min ago" on a
 * healthy probe, a warning pill once the data ages out, and the raw
 * error string with the last try time when the probe failed. */
function lastCheckChip(
  snap: {
    checkedAt?: number;
    checkError?: string | null;
    checkErrorAt?: number;
  } | null,
): string {
  if (!snap) return `<span data-last-check-chip hidden></span>`;
  if (snap.checkError) {
    const triedAt = snap.checkErrorAt ?? 0;
    const tried =
      triedAt > 0
        ? ` Last try: ${new Date(triedAt).toLocaleString()}.`
        : " Last try: unknown.";
    return `<span data-last-check-chip class="pill pill-no" title="Last check failed.${tried}">${escapeHtml(snap.checkError)}</span>`;
  }
  const checkedAt = snap.checkedAt ?? 0;
  if (checkedAt === 0) return `<span data-last-check-chip hidden></span>`;
  const ageMs = Date.now() - checkedAt;
  const mins = Math.floor(ageMs / 60_000);
  const label =
    mins < 1
      ? "just now"
      : mins < 60
        ? `${mins} min ago`
        : `${Math.floor(mins / 60)} h ago`;
  const exact = new Date(checkedAt).toLocaleString();
  // Fresh: muted. Older than 30 min: warn — the idle poll should have
  // re-probed this account by now.
  const stale = ageMs > 30 * 60_000;
  return stale
    ? `<span data-last-check-chip class="pill pill-warn" title="Last checked: ${exact}">stale · ${label}</span>`
    : `<span data-last-check-chip class="pill pill-quiet" title="Last checked: ${exact}">✓ ${label}</span>`;
}

/** One quota chip per bucket: "Max 869" or "Max 0 · unlocks at N" when
 * depleted. Unseen buckets render nothing rather than a wrong zero. */
function quotaBar(
  bucket: string,
  q:
    | {
        remaining: number | null;
        updatedAt: number;
        percent?: number | null;
        lockedAt?: number | null;
        resumeTarget?: number | null;
        refreshing?: boolean;
        unlimited?: boolean;
      }
    | undefined,
): string {
  if (!q || q.updatedAt === 0) return "";
  const pct = typeof q.percent === "number" ? q.percent : null;
  if (q.unlimited) {
    return `<div class="qbar">
      <div class="qbar-head">
        <span class="qbar-label">${bucket}</span>
        <span class="qbar-num">no limit</span>
      </div>
      <div class="qbar-track"><div class="qbar-fill" style="width:100%"></div></div>
    </div>`;
  }
  if (q.remaining !== null && q.remaining > 0) {
    const locked = q.lockedAt !== null && q.lockedAt !== undefined;
    const tone = locked
      ? " qbar-locked"
      : pct !== null && pct <= 20
        ? " qbar-low"
        : "";
    const width = pct !== null ? Math.max(pct, 2) : 100;
    const note = locked
      ? typeof q.resumeTarget === "number"
        ? ` · unlocks at ${q.resumeTarget}`
        : " · locked"
      : q.refreshing
        ? " · recovering"
        : "";
    return `<div class="qbar${tone}">
      <div class="qbar-head">
        <span class="qbar-label">${bucket}</span>
        <span class="qbar-num">${q.remaining}${pct !== null ? ` · ${pct}%` : ""}${note}</span>
      </div>
      <div class="qbar-track"><div class="qbar-fill" style="width:${width}%"></div></div>
    </div>`;
  }
  const lockedNote =
    q.lockedAt !== null &&
    q.lockedAt !== undefined &&
    typeof q.resumeTarget === "number"
      ? ` · unlocks at ${q.resumeTarget}`
      : "";
  return `<div class="qbar qbar-empty${q.lockedAt != null ? " qbar-locked" : ""}">
    <div class="qbar-head">
      <span class="qbar-label">${bucket}</span>
      <span class="qbar-num">0${lockedNote}</span>
    </div>
    <div class="qbar-track"><div class="qbar-fill qbar-dead${q.lockedAt != null ? " qbar-fill-locked" : ""}" style="width:0%"></div></div>
  </div>`;
}

/** The three-bucket quota bar row for one account snapshot (roster cards
 * and /auth/quota-live must render identical HTML). */
function renderBars(
  snap: ReturnType<NonNullable<AuthRouterHooks["accountQuota"]>> | null,
): string {
  return snap
    ? quotaBar("Max", snap.buckets.max) +
        quotaBar("Lite", snap.buckets.lite) +
        quotaBar("Images", snap.buckets.images)
    : "";
}

/** Read-only plan pill — the entitlements explorer auto-detects the
 * plan from Proton's own quantities; there is no manual override. */
function planPill(plan: string | undefined): string {
  return plan
    ? `<span class="pill pill-off" title="Auto-detected from your Proton entitlements">${plan[0].toUpperCase()}${plan.slice(1)}</span>`
    : `<span class="pill pill-no" title="Detected at the next boot (entitlements explorer)">Plan —</span>`;
}

type QuotaSnap = ReturnType<NonNullable<AuthRouterHooks["accountQuota"]>>;

/** Loose variant of the tracker's snapshot view for the /auth roster
 * hook: string-keyed buckets (partial fixture maps stay assignable),
 * per-bucket shape pinned to the SSOT view. The card reads exactly the
 * subset the tracker always produces, so structurally identical at
 * runtime. */
export interface QuotaSnapLoose {
  checkedAt?: number;
  checkError?: string | null;
  buckets: Partial<Record<string, TrackerBucketView>>;
}

// Narrowed alias kept for the snapshot wiring in server.ts (the real
// tracker emits the strict view).
export type { TrackerSnapshotView as QuotaSnapStrict };

/** Multi-account roster on the signed-in card. Rows: label + active pill +
 * Use/Rename/Remove; "+ Add account" navigates to /auth?add=1, where the
 * sign-in card starts the same Proton login flow (a fresh sign-in lands
 * in a new slot). */
function accountsSection(
  accounts: AccountMeta[],
  activeId: string | null,
  maxAccounts: number,
  showAddForm = false,
  quota: ((id: string) => QuotaSnap | null) | null = null,
  singleMode = false,
): string {
  // Manifest order IS the display order (and the failover round); the
  // reorder arrows move a card one manifest slot.
  const rows = accounts
    .map((a, i) => {
      const active = a.id === activeId;
      const snap = quota ? quota(a.id) : null;
      const bars = renderBars(snap);
      const uidToggle =
        a.label !== a.id
          ? `<details class="acct-uid"><summary title="${escapeHtml(a.id)}">uid</summary><code>${escapeHtml(a.id)}</code></details>`
          : "";
      const floorInput = (bucket: string, value: number | undefined) =>
        `<div class="usage-floor"><label for="floor-${escapeHtml(a.id)}-${bucket}">${bucket} floor</label><input id="floor-${escapeHtml(a.id)}-${bucket}" class="usage-floor-input" data-bucket="${bucket}" inputmode="numeric" value="${value ?? 0}" min="0" step="1"></div>`;
      return `      <div class="acct-card${active ? " acct-active" : ""}" data-id="${escapeHtml(a.id)}">
        <div class="acct-top">
          <div class="acct-id">
            <span class="acct-name">${escapeHtml(a.label)}</span>
            ${uidToggle}
          </div>
          ${singleMode ? `<button type="button" class="secondary" id="logout" title="Log out (revokes the session)">Log out</button>` : `<button type="button" class="secondary acct-remove" title="Remove account">✕</button>`}
        </div>
        <div class="acct-meta">
          ${active ? '<span class="pill pill-ok">Active</span>' : ""}
          ${a.primary ? '<span class="pill pill-default" title="Default account: the first failover target — every failover away routes back here as soon as it has quota again">Default</span>' : ""}
          ${planPill(a.plan)}
          ${
            singleMode
              ? ""
              : `<label class="usage-failover" title="Uncheck to keep this account out of the box's failover rotation and recovery hunt — its quota stays yours alone (phone app, web)">
            <input type="checkbox" class="usage-failover-input" ${a.failover === false ? "" : "checked"}> Failover
          </label>`
          }
        </div>
        <div class="acct-ctl">
          ${!singleMode ? `<button type="button" class="secondary acct-up" title="Earlier in the failover round"${i > 0 ? "" : " disabled"}>▲</button><button type="button" class="secondary acct-down" title="Later in the failover round"${i < accounts.length - 1 ? "" : " disabled"}>▼</button>` : ""}
          ${!singleMode && !a.primary ? `<button type="button" class="secondary acct-primary" title="Make this the default account: the first failover target — every failover away routes back here as soon as it has quota again">Make default</button>` : ""}
          ${!singleMode && !active ? `<button type="button" class="secondary acct-use">Use</button>` : ""}
          <button type="button" class="secondary acct-rename" title="Rename account">Rename</button>
        </div>
        ${bars ? `<div class="acct-bars">${bars}</div>` : `<p class="hint" style="margin:0.5rem 0 0">No quota observed yet — the bars appear after the first request or re-probe.</p>`}
        <div class="usage-floors">
          ${floorInput("max", a.floors?.max)}
          ${floorInput("lite", a.floors?.lite)}
          ${floorInput("images", a.floors?.images)}
          ${lastCheckChip(snap)}
          <span class="usage-saved" hidden>Saved</span>
        </div>
      </div>`;
    })
    .join("\n");
  const full = maxAccounts > 0 && accounts.length >= maxAccounts;
  const addTitle = full
    ? `Account limit reached (${maxAccounts}). Remove an account first.`
    : "Sign in with another Proton account";
  const heading = singleMode
    ? `<div class="acct-head"><span>Account · quota &amp; reservation</span><span class="acct-count">${accounts.length}</span></div>`
    : `<div class="acct-head"><span>Accounts · quota &amp; reservation</span><span class="acct-count">${accounts.length}${maxAccounts > 0 ? ` / ${maxAccounts}` : ""}</span></div>`;
  return `
    <div class="accounts${singleMode ? " accounts-single" : ""}">
      ${heading}
      <p class="hint" style="margin:0.3rem 0 0.2rem">Floors reserve the last N messages of a bucket for other clients; locked (amber) buckets unlock at the configured resume percent. <details class="quota-explain"><summary>How quota resets work</summary><p>Proton resets each <strong>message 24&nbsp;h after it was used</strong> (per-message rolling window — quota trickles back), <strong>images 1&nbsp;week</strong> after use. The box therefore treats anything at or below a floor as exhausted and fails over with the same rate-limit error Proton would send.</p><p>A bucket that hit its floor stays locked until it recovers to the resume percent of its official total, so the trickle is not burned the moment it arrives.</p></details></p>
      <div class="accounts-grid">
${rows}
      </div>
${singleMode ? "" : showAddForm ? `<p class="hint" style="margin:0.5rem 0 0">Sign in below with the new account — it becomes the active one; switch back anytime via the roster.</p>` : `<button type="button" class="secondary acct-add" id="addAccountBtn" style="width:100%;margin-top:0.5rem"${full ? " disabled" : ""} title="${escapeHtml(addTitle)}">+ Add account</button>`}
    </div>`;
}

/** Shared inline-JS helpers for account actions, interpolated into every
 * account bind: one fetch builder, one error policy (alert on failure,
 * reload on success). */
const ACCT_JS_HELPERS = `
function __acctPost(id, action, body, onError){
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
}`;

/** Inline JS for the account list: Use/Rename/Remove clicks and reorder.
 * The page reloads after every successful action. */
const ACCOUNTS_BIND = `(function(){${ACCT_JS_HELPERS}
var list=document.querySelector('.accounts');if(!list)return;
list.addEventListener('click',function(ev){
  var btn=ev.target.closest('button');if(!btn)return;
  if(btn.classList.contains('acct-add')){location.href='/auth?add=1';return;}
  var row=btn.closest('.acct-card');if(!row)return;
  var id=row.getAttribute('data-id');if(!id)return;
  btn.disabled=true;
  if(btn.classList.contains('acct-up')||btn.classList.contains('acct-down')){
    __acctPost(id,'reorder',{delta:btn.classList.contains('acct-up')?-1:1});return;
  }
  if(btn.classList.contains('acct-use')){__acctPost(id,'activate');return;}
  if(btn.classList.contains('acct-primary')){
    __acctPost(id,'primary',null,function(){btn.disabled=false;});
    return;
  }
  if(btn.classList.contains('acct-rename')){
    var label=row.querySelector('.acct-name');
    var current=label?label.textContent:id;
    var name=prompt('Name for this account:',current);
    if(name===null||!name.trim()||name.trim()===current){btn.disabled=false;return;}
    __acctPost(id,'rename',{label:name.trim().slice(0,60)},function(){btn.disabled=false;});return;
  }
  if(btn.classList.contains('acct-remove')){
    var label2=row.querySelector('.acct-name');
    var name2=label2?label2.textContent:id;
    if(!confirm('Remove '+name2+' from lumo-box? Its Proton session is revoked and its stored tokens are deleted.')){btn.disabled=false;return;}
    __acctPost(id,'remove');return;
  }
  btn.disabled=false;
});
})();`;

/** CSS shared by every quota surface so the pages cannot drift apart. */
const SHARED_QUOTA_CSS = `
    .pill { font-size: 0.7rem; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; padding: 0.24rem 0.68rem; border-radius: 999px; }
    .pill-ok { background: var(--ok-soft); color: var(--ok); }
    .pill-default { background: var(--ok-soft); color: var(--ok); }
    .pill-off { background: var(--purple-soft); color: var(--purple); }
    .pill-no { background: var(--line); color: var(--muted); }
    .pill-warn { background: #3a2b12; color: #d8a03d; }
    .pill-quiet { background: transparent; color: var(--muted); font-size: 0.68rem; opacity: 0.9; text-transform: none; padding: 0.22rem 0.45rem; }
    .acct-card { border: 1px solid var(--line); border-radius: 10px; padding: 0.65rem 0.75rem; margin: 0.5rem 0; background: var(--card, #1d1a26); }
    .acct-card.acct-active { border-color: var(--ok); box-shadow: 0 0 0 1px var(--ok-soft); }
    .acct-name { font-size: 0.95rem; font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; flex: 0 1 auto; }
    .acct-bars { display: flex; flex-direction: column; gap: 0.3rem; margin-top: 0.55rem; }
    .qbar { display: grid; gap: 0.22rem; }
    .qbar-head { display: flex; justify-content: space-between; align-items: baseline; gap: 0.5rem; }
    .qbar-label { font: 650 0.72rem/1 system-ui, sans-serif; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); }
    .qbar-track { height: 9px; border-radius: 999px; background: var(--line); overflow: hidden; }
    .qbar-fill { height: 100%; border-radius: 999px; background: var(--ok); transition: width .3s ease; }
    .qbar-low .qbar-fill { background: #c98b00; }
    .qbar-locked .qbar-fill { background: #c98b00; }
    .qbar-locked .qbar-num { color: #c98b00; }
    .qbar-dead { background: var(--muted); }
    .qbar-num { font: 600 0.78rem/1 system-ui, sans-serif; color: var(--text); white-space: nowrap; }
`;

/** Usage page bind: the failover checkbox posts directly; the floor
 * inputs debounce per card (spinner arrows fire rapid changes) and
 * flash a "Saved" confirmation instead of reloading. */
const USAGE_BIND = `(function(){
function flash(card){
  var s = card.querySelector('.usage-saved');
  if (!s) return;
  s.hidden = false;
  clearTimeout(s.__t);
  s.__t = setTimeout(function(){ s.hidden = true; }, 1200);
}
function collectFloors(card){
  var floors = {};
  var inputs = card.querySelectorAll('.usage-floor-input');
  for (var i = 0; i < inputs.length; i++) {
    var inp = inputs[i];
    var raw = String(inp.value == null ? '' : inp.value).trim();
    if (raw === '') { floors[inp.getAttribute('data-bucket')] = 0; continue; }
    if (!/^\\d+$/.test(raw)) return null;
    floors[inp.getAttribute('data-bucket')] = parseInt(raw, 10);
  }
  return floors;
}
function saveFloors(card){
  var floors = collectFloors(card);
  if (floors === null) return;
  fetch('/auth/accounts/' + encodeURIComponent(card.getAttribute('data-id')) + '/floors', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ floors: floors })
  }).then(function(r) { return r.ok ? null : r.json(); })
    .then(function(d) {
      if (d && d.error) { alert(d.error); return; }
      flash(card);
    }).catch(function() { alert('Saving failed'); });
}
document.addEventListener('change', function(ev) {
  var t = ev.target;
  if (!t || !t.classList) return;
  if (t.classList.contains('usage-failover-input')) {
    t.disabled = true;
    fetch('/auth/accounts/' + encodeURIComponent(t.closest('.acct-card').getAttribute('data-id')) + '/failover', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: t.checked })
    }).then(function(r) { return r.ok ? null : r.json(); })
      .then(function(d) {
        if (d && d.error) { alert(d.error); t.checked = !t.checked; t.disabled = false; return; }
        t.disabled = false;
      }).catch(function() { t.checked = !t.checked; t.disabled = false; alert('Saving failed'); });
    return;
  }
  if (t.classList.contains('usage-floor-input')) {
    var card = t.closest('.acct-card');
    if (!card) return;
    clearTimeout(card.__floorTimer);
    card.__floorTimer = setTimeout(function(){ saveFloors(card); }, 600);
  }
});
})();`;

/** Live-refresh of the quota bars, shared by /auth and /usage: polls
 * /auth/quota-live every 10s and swaps only the .acct-bars children
 * (no reload — floor inputs keep focus, buttons keep state). An
 * activeId CHANGE is the one thing a fragment swap cannot express
 * (active pill, card borders move) → one full reload. Server-rendered
 * data-page-active embeds the id at page load for the diff. */
const QUOTA_LIVE_BIND = `(function(){
var pageActive=null;
var el=document.querySelector('[data-page-active]');
if(el){pageActive=el.getAttribute('data-page-active');}
var reloadArmed=false;
function apply(d){
  if(!d)return;
  if(d.activeId!==undefined&&String(d.activeId)!==String(pageActive)){
    // Fragment swaps cannot move the active pill / card borders; a real
    // account switch needs one full reload. The armed flag guards
    // against reload loops.
    if(reloadArmed)return;
    reloadArmed=true;
    location.reload();return;
  }
  reloadArmed=false;
  var list=d.accounts||[];
  for(var i=0;i<list.length;i++){
    var row=document.querySelector('.acct-card[data-id="'+CSS.escape(list[i].id)+'"] .acct-bars');
    if(row){row.innerHTML=list[i].bars;}
    var chip=document.querySelector('.acct-card[data-id="'+CSS.escape(list[i].id)+'"] [data-last-check-chip]');
    if(chip&&list[i].chip!==undefined){chip.outerHTML=list[i].chip;}
  }
}
function tick(){
  fetch('/auth/quota-live').then(function(r){return r.ok?r.json():null;}).then(apply).catch(function(){});
}
setInterval(tick,10000);
tick();
})();
`;

function renderAuthPage(state: {
  loggedIn: boolean;
  method?: string;
  sessionNotice?: string;
  localUi: boolean;
  accounts?: AccountMeta[];
  activeId?: string | null;
  maxAccounts?: number;
  /** Render the sign-in card under the roster (/auth?add=1). */
  showAddForm?: boolean;
  /** Single-account mode: the roster is the WHOLE account UI — no
   * Use/Add/reorder/failover controls, Log out rides the lone card,
   * the card takes the full section width. */
  singleMode?: boolean;
  quota?: (
    id: string,
  ) => ReturnType<NonNullable<AuthRouterHooks["accountQuota"]>> | null;
}): string {
  const extraCss = `
    .fail { margin: 1.15rem 0 0; border-top: 1px solid var(--line); padding-top: 0.95rem; }
    .fail > summary {
      cursor: pointer; list-style: none; color: var(--purple);
      font-size: 0.82rem; font-weight: 600;
    }
    .fail > summary::-webkit-details-marker { display: none; }
    .fail > summary::after { content: ' ▾'; font-weight: 500; }
    .fail[open] > summary::after { content: ' ▴'; }
    .fail-body { margin: 0.75rem 0 0; color: var(--muted); font-size: 0.84rem; }
    .fail-body h3 { margin: 0.9rem 0 0.3rem; font-size: 0.82rem; color: var(--text); font-weight: 650; }
    .fail-body h3:first-child { margin-top: 0; }
    .fail-body p { margin: 0 0 0.45rem; line-height: 1.5; }
    .fail-body ol { margin: 0.25rem 0 0.5rem; padding-left: 1.2rem; }
    .fail-body li { margin: 0.35rem 0; line-height: 1.5; }
    .fail-body code {
      display: inline-block; margin: 0.12rem 0; font-size: 0.78em;
      word-break: break-all;
    }
    .signed-kicker { margin: 0; font-size: 0.75rem; font-weight: 650; letter-spacing: 0.04em; text-transform: uppercase; color: var(--ok); }
    .signed-title { margin: 0.15rem 0 0; font-size: 1.25rem; letter-spacing: -0.03em; }
    .stats { margin: 1.05rem 0 1.15rem; }
    .stat { padding: 0.75rem 0; border-top: 1px solid var(--line); }
    .stat-top { display: flex; justify-content: space-between; align-items: center; gap: 0.75rem; font-size: 0.88rem; font-weight: 600; }
    .stat-note { margin: 0.28rem 0 0; font-size: 0.8rem; color: var(--muted); line-height: 1.45; }
    .accounts { margin: 0.95rem 0 1.05rem; border-top: 1px solid var(--line); padding-top: 0.85rem; }
    .acct-head { display: flex; justify-content: space-between; align-items: center; font-size: 0.82rem; font-weight: 650; }
    .acct-count { color: var(--muted); font-size: 0.78rem; font-weight: 600; }
    .acct-top { display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; }
    .acct-id { display: flex; align-items: center; gap: 0.4rem; min-width: 0; }
    .acct-name { flex: 0 1 auto; }
    .acct-top > .acct-remove, .acct-top > #logout { flex: none; }
    .acct-ctl { display: flex; align-items: center; justify-content: flex-end; gap: 0.3rem; min-width: 0; flex-wrap: wrap; margin-top: 0.35rem; }
    /* Card actions: quiet outline chips sized for the dense roster. */
    .acct-ctl button {
      padding: 0.26rem 0.62rem; margin-top: 0; width: auto; white-space: nowrap;
      font-size: 0.74rem; font-weight: 600; line-height: 1;
      border-radius: 7px; border: 1px solid var(--line);
      background: transparent; color: var(--muted); box-shadow: none;
    }
    .acct-ctl button:not(:disabled):hover {
      border-color: var(--purple); color: var(--purple);
      background: var(--purple-soft); 
    }
    /* Icon-only up/down toggles keep square footprints. */
    .acct-ctl .acct-up, .acct-ctl .acct-down { padding: 0.26rem 0.45rem; }
    /* The X is a close affordance, not an action of equal weight:
     * small ghost circle, red on hover. */
    .acct-remove {
      padding: 0 0 !important; width: 1.5rem !important; height: 1.5rem;
      font-size: 0.85rem; border-radius: 999px;
    }
    .acct-remove:not(:disabled):hover {
      border-color: var(--err); color: var(--err); background: transparent;
    }
    #logout { padding: 0.26rem 0.62rem !important; }
    /* Wide page: identity/session cards stay narrow and centered,
     * the roster grid fills the rest of the width. */
    .card { max-width: 30rem; margin-inline: auto; }
    .accounts { max-width: none; }
    .acct-meta { display: flex; align-items: center; gap: 0.4rem; margin-top: 0.45rem; }
    .acct-meta .usage-failover { margin-left: auto; }
    .accounts-grid { display: grid; grid-template-columns: 1fr; gap: 0.6rem; }
    @media (min-width: 48rem) { .accounts-grid { grid-template-columns: repeat(auto-fill, minmax(24rem, 1fr)); } }
    /* Single-account: one card, full width — a lone account squeezed into
     * a 20rem column looks lost; the card may use the whole section. */
    .accounts-single .accounts-grid { grid-template-columns: 1fr; }
    .accounts-single .acct-card { max-width: none; }
    .accounts { max-width: none; }
    .acct-card { padding: 0.75rem 0.85rem; border-radius: 10px; margin: 0; }
    .quota-explain { display: inline-block; margin-left: 0.35rem; }
    .quota-explain > summary {
      cursor: pointer; list-style: none; color: var(--purple);
      font-weight: 600; text-decoration: underline dotted;
    }
    .quota-explain > summary::-webkit-details-marker { display: none; }
    .quota-explain[open] > summary::after { content: ' ▴'; font-weight: 500; }
    .quota-explain > summary::after { content: ' ▾'; font-weight: 500; }
    .quota-explain p { margin: 0.4rem 0 0; }
    .acct-uid { position: relative; flex: none; font-size: 0.72rem; color: var(--muted); }
    .acct-uid > summary {
      cursor: pointer; list-style: none; font-weight: 600; letter-spacing: 0.03em;
    }
    .acct-uid > summary::-webkit-details-marker { display: none; }
    .acct-uid > summary::after { content: ' ▾'; font-weight: 500; }
    .acct-uid[open] > summary::after { content: ' ▴'; }
    /* Inline in the name row: the expanded code overlays instead of
     * stretching the flex row over name and pills. */
    .acct-uid[open] {
      z-index: 2;
    }
    .acct-uid code {
      position: absolute; top: 100%; left: 0; margin-top: 0.25rem;
      font-size: 0.72rem; color: var(--text);
      background: var(--card, #1d1a26); box-shadow: 0 4px 14px rgba(0,0,0,0.35);
      border: 1px solid var(--line); border-radius: 6px;
      padding: 0.3rem 0.45rem; user-select: all;
      /* Explicit width: shrink-to-fit would measure the tiny toggle
       * (the containing block), wrapping the uid into a letter column. */
      width: min(18rem, calc(100vw - 3rem));
      overflow-wrap: anywhere; white-space: normal; line-height: 1.5;
    }
    .usage-floors { display: flex; gap: 0.6rem; margin-top: 0.6rem; flex-wrap: wrap; align-items: flex-end; }
    .usage-floors .pill { margin-left: auto; align-self: flex-end; margin-bottom: 0.3rem; }
    .usage-floor { display: flex; flex-direction: column; gap: 0.2rem; }
    .usage-floor label { font: 600 0.68rem/1 system-ui, sans-serif; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em; }
    .usage-floor input { width: 5.5rem; padding: 0.3rem 0.45rem; border-radius: 6px; border: 1px solid var(--line); background: var(--card, #1d1a26); color: var(--text); font: 600 0.82rem/1.2 system-ui, sans-serif; }
    .usage-failover { font: 600 0.74rem/1.2 system-ui, sans-serif; color: var(--muted); display: flex; align-items: center; gap: 0.3rem; cursor: pointer; }
    .usage-failover input { accent-color: var(--ok); }
    .usage-saved { font: 600 0.74rem/1.2 system-ui, sans-serif; color: var(--ok); align-self: center; }
    ${SHARED_QUOTA_CSS}
  `;
  const roster = state.accounts?.length
    ? `<span hidden data-page-active="${escapeHtml(state.activeId ?? "")}"></span>` +
      accountsSection(
        state.accounts,
        state.activeId ?? null,
        state.maxAccounts ?? 0,
        state.showAddForm,
        state.quota ?? null,
        state.singleMode ?? false,
      ) +
      `<script>${ACCOUNTS_BIND}</script>` +
      `<script>${USAGE_BIND}</script>` +
      `<script>${QUOTA_LIVE_BIND}</script>`
    : `<button type="button" class="secondary" id="logout" style="margin-top:0.5rem">Log out</button>`;
  const inner = state.loggedIn
    ? sessionKicker(state.method) +
      roster +
      (state.showAddForm
        ? signInCard(state.sessionNotice) + `<script>${SIGNIN_BIND}</script>`
        : "")
    : signInCard(state.sessionNotice) + `<script>${SIGNIN_BIND}</script>`;
  return htmlPage({
    title: "Sign in · lumo-box",
    body: inner,
    extraCss,
    wide: true,
    page: "auth",
    version: VERSION,
    localUi: state.localUi,
  });
}

/** The Proton sign-in card + its binding script. Rendered standalone on the
 * logged-out page and (via /auth?add=1) below the account roster to add
 * another account — the flow and endpoints are identical either way. */
function signInCard(sessionNotice?: string): string {
  return `<div class="card">
  ${sessionNotice ? `<p class="err" id="sessionNotice">${escapeHtml(sessionNotice)}</p>` : ""}
  <p class="lede">${escapeHtml(sessionNotice ? "Log in again to restore Lumo." : "Sign in with Proton. Open the link on this phone or any browser.")}</p>
  <button type="button" id="signInBtn" style="width:100%">Start Proton sign-in</button>
  <div id="signInPending" hidden style="margin-top:0.85rem">
    <p class="hint" id="signInHint">Finish sign-in on Proton, keep this page open.</p>
    <p class="btn-row" style="display:flex;gap:0.5rem;flex-wrap:wrap;margin-top:0.5rem">
      <a class="btn" id="signInOpen" href="#" target="_blank" rel="noopener noreferrer" style="flex:1;text-align:center">Open Proton sign-in</a>
      <button type="button" class="secondary" id="signInCopy">Copy link</button>
      <button type="button" class="secondary" id="signInNew">New link</button>
    </p>
    <p class="hint" id="signInWait" style="margin-top:0.5rem">Waiting for you to finish…</p>
  </div>
  <p id="msg" class="err" hidden></p>
  <details class="fail" id="fail">
    <summary>If login fails</summary>
    <div class="fail-body">
      <p>Use <strong>Start Proton sign-in</strong>. Open the Proton page on any device, finish login, wait here.</p>
      <p>The sign-in link expires after ten minutes — tap “New link” and try again. A blocked login (code 2028) clears by signing in on the Proton page instead.</p>
    </div>
  </details>
  </div>`;
}

const SIGNIN_BIND = `
    (function(){
    const msg = document.getElementById('msg');
    const fail = document.getElementById('fail');
    const signInBtn = document.getElementById('signInBtn');
    const signInPending = document.getElementById('signInPending');
    const signInOpen = document.getElementById('signInOpen');
    const signInCopy = document.getElementById('signInCopy');
    let signInTimer;
    let signInId = '';
    let signInUrl = '';
    function showDesktopLogin(url, id) {
      signInId = id;
      signInUrl = url;
      signInOpen.setAttribute('href', url);
      signInPending.hidden = false;
      msg.hidden = true;
      if (fail) fail.open = false;
      if (signInTimer) clearInterval(signInTimer);
      signInTimer = setInterval(async () => {
        try {
          const res = await fetch('/auth/sign-in/status?id=' + encodeURIComponent(id));
          const data = await res.json();
          if (data.ready) {
            // Strip ?add=1 (and any query) on success: the sign-in card
            // was opened to ADD an account; once that succeeded it has
            // no reason to stay — reloading with the query would keep
            // the form on screen after the roster already grew.
            location.href = location.pathname;
          }
          if (data.expired) {
            clearInterval(signInTimer);
            msg.textContent = 'This sign-in link expired. Tap “New link” and try again.';
            msg.hidden = false;
            return;
          }
          if (!res.ok && data.error) {
            msg.textContent = data.error;
            msg.hidden = false;
            clearInterval(signInTimer);
          }
        } catch (_) { /* keep polling */ }
      }, 2000);
    }
    const signInNew = document.getElementById('signInNew');
    signInNew.addEventListener('click', async () => {
      signInNew.disabled = true;
      try {
        if (signInId) {
          await fetch('/auth/sign-in/cancel', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: signInId }),
          }).catch(() => {});
        }
        const res = await fetch('/auth/sign-in/start', { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not start Proton sign-in');
        showDesktopLogin(data.url, data.id);
        msg.hidden = true;
      } catch (err) {
        msg.textContent = err.message || 'Could not start Proton sign-in';
        msg.hidden = false;
      } finally {
        signInNew.disabled = false;
      }
    });
    signInCopy.addEventListener('click', async () => {
      if (!signInUrl) return;
      try {
        await navigator.clipboard.writeText(signInUrl);
        signInCopy.textContent = 'Copied';
        setTimeout(() => { signInCopy.textContent = 'Copy link'; }, 1500);
      } catch (_) {
        msg.textContent = 'Clipboard unavailable';
        msg.hidden = false;
      }
    });
    signInBtn.addEventListener('click', async () => {
      signInBtn.disabled = true;
      signInBtn.textContent = 'Starting…';
      try {
        const res = await fetch('/auth/sign-in/start', { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not start Proton sign-in');
        showDesktopLogin(data.url, data.id);
      } catch (err) {
        msg.textContent = err.message || 'Could not start Proton sign-in';
        msg.hidden = false;
      } finally {
        signInBtn.disabled = false;
        signInBtn.textContent = 'Start Proton sign-in';
      }
    });
    })();
`;

function multiAccountEnabled(): boolean {
  return safeConfig(() => getMultiAccountConfig().enabled, false);
}

/** Roster + active id in ONE hook call so activate/roster views cannot
 * diverge between two fetches. */
async function rosterOnce(hooks: AuthRouterHooks): Promise<{
  accounts: AccountMeta[];
  activeId: string | null;
}> {
  if (!hooks.listAccounts) return { accounts: [], activeId: null };
  return hooks.listAccounts();
}

/** Roster through the hook; empty list when no hook is wired (tests). */
async function listKnownAccounts(
  hooks: AuthRouterHooks,
): Promise<AccountMeta[]> {
  return (await rosterOnce(hooks)).accounts;
}

/** The box's active account id, when multi-account is on and a hook exists. */
async function currentActiveId(hooks: AuthRouterHooks): Promise<string | null> {
  return (await rosterOnce(hooks)).activeId;
}

/**
 * Activate + boot + broadcast. Idempotent: activating the already-active
 * account still runs the boot path but skips the broadcast (nothing changed
 * for webapp tabs).
 */
async function activateAccount(
  id: string,
  hooks: AuthRouterHooks,
  via: string,
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  try {
    const { accounts, activeId } = await rosterOnce(hooks);
    const known = accounts.some((a) => a.id === id);
    if (!known) {
      return { ok: false, status: 404, error: `Unknown account: ${id}` };
    }
    const wasActive = activeId === id;
    if (!hooks.onAccountActivated) {
      return {
        ok: false,
        status: 500,
        error: "Account activation is not wired on this server",
      };
    }
    await hooks.onAccountActivated(id);
    if (!wasActive) {
      broadcastAccountSwitched(id);
      logger.info({ accountId: id, via }, "Account activated");
    }
    return { ok: true };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Account activation failed";
    logger.error({ error, accountId: id, via }, "Account activation failed");
    return { ok: false, status: 500, error: message };
  }
}

interface RemoveOutcome {
  ok: boolean;
  status: number;
  error?: string;
  /** Remaining active id after the removal (next account or null). */
  activeId?: string | null;
}

/**
 * Remove: delegated to the onAccountRemoved hook (revoke remote session,
 * delete slot + manifest entry, boot next account or clear auth) —
 * vault ownership lives in server.ts.
 */
async function removeAccount(
  id: string,
  hooks: AuthRouterHooks,
  via: string,
): Promise<RemoveOutcome> {
  try {
    const accounts = await listKnownAccounts(hooks);
    const known = accounts.some((a) => a.id === id);
    if (!known) {
      return { ok: false, status: 404, error: `Unknown account: ${id}` };
    }
    if (!hooks.onAccountRemoved) {
      return {
        ok: false,
        status: 500,
        error: "Account removal is not wired on this server",
      };
    }
    const next = await hooks.onAccountRemoved(id);
    logger.info({ accountId: id, via, nextActiveId: next }, "Account removed");
    return { ok: true, status: 200, activeId: next };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Account removal failed";
    logger.error({ error, accountId: id, via }, "Account removal failed");
    return { ok: false, status: 500, error: message };
  }
}

export function createAuthRouter(
  deps: EndpointDependencies,
  hooks: AuthRouterHooks = {},
): Router {
  const router = Router();

  router.get("/auth", async (req: Request, res: Response) => {
    if (deps.authManager && !deps.authManager.getProvider().isValid()) {
      try {
        await deps.authManager.refreshNow();
      } catch (error) {
        logger.warn(
          { error },
          "Re-login required: token refresh failed on /auth",
        );
      }
    }

    if (!deps.authManager && deps.vaultPath && existsSync(deps.vaultPath)) {
      try {
        await hooks.onAuthenticated?.();
      } catch (error) {
        logger.warn({ error }, "Vault present but could not load it for /auth");
        try {
          await deleteTokenCache(deps.vaultPath);
        } catch {
          /* still show the login form */
        }
      }
    }

    if (deps.authManager?.getProvider().isValid()) {
      const provider = deps.authManager.getProvider();
      let accountsBlock:
        | {
            accounts: AccountMeta[];
            activeId: string | null;
          }
        | undefined;
      if (hooks.listAccounts) {
        try {
          accountsBlock = await hooks.listAccounts();
        } catch (error) {
          logger.warn({ error }, "Could not load the account list for /auth");
        }
      }
      const multiAccount = getMultiAccountConfig();
      // Solo mode keeps every slot on disk (nothing logs out; token
      // rotation still runs), but the roster shows ONLY the active
      // account — the others are invisible, not full-width cards.
      if (!multiAccount.enabled && accountsBlock) {
        accountsBlock = {
          accounts: accountsBlock.accounts.filter(
            (a) => a.id === accountsBlock!.activeId,
          ),
          activeId: accountsBlock.activeId,
        };
      }
      // ?add=1 renders the sign-in card under the roster ("+ Add account").
      // Guarded by maxAccounts: a full roster gets the plain page — the add
      // button is disabled there anyway, this covers a stale ?add=1 URL.
      const addRequested = req.query.add === "1";
      const rosterFull =
        multiAccount.maxAccounts > 0 &&
        (accountsBlock?.accounts.length ?? 0) >= multiAccount.maxAccounts;
      res.type("html").send(
        renderAuthPage({
          loggedIn: true,
          method: provider.method,
          localUi: isLocalRequest(req),
          ...(accountsBlock?.accounts.length
            ? {
                accounts: accountsBlock.accounts,
                activeId: accountsBlock.activeId,
                maxAccounts: multiAccount.enabled
                  ? multiAccount.maxAccounts
                  : 0,
                singleMode: !multiAccount.enabled,
                ...(hooks.accountQuota ? { quota: hooks.accountQuota } : {}),
                ...(addRequested && multiAccount.enabled && !rosterFull
                  ? { showAddForm: true }
                  : {}),
              }
            : {}),
        }),
      );
      return;
    }

    res.type("html").send(
      renderAuthPage({
        loggedIn: false,
        sessionNotice: hooks.getSessionNotice?.() ?? undefined,
        localUi: isLocalRequest(req),
      }),
    );
  });

  router.post("/auth/logout", async (_req: Request, res: Response) => {
    try {
      peekAutoSyncService()?.stop();
      if (deps.authManager) {
        await deps.authManager.logout();
      } else if (deps.vaultPath) {
        await deleteTokenCache(deps.vaultPath);
      }
    } catch (error) {
      logger.error({ error }, "Can't log out via /auth");
      if (deps.vaultPath) {
        try {
          await deleteTokenCache(deps.vaultPath);
        } catch {
          /* still clear in-memory auth */
        }
      }
    }
    try {
      await hooks.onLoggedOut?.();
    } catch (_) {
      /* still return success so the UI can show the login form */
    }
    logger.info("Logout via /auth");
    // The proxied web app shares this origin: without Clear-Site-Data its
    // Proton session (ps-* slots, llid, cookies) survives a box logout
    // and hijacks the next login onto a stale /u/ slot.
    res.setHeader("Clear-Site-Data", '"cache", "cookies", "storage"');
    res.json({
      success: true,
      message:
        "Signed out. Webapp session cleared (storage + cookies). Log in with another account.",
    });
  });

  router.post("/auth/sign-in/start", async (_req: Request, res: Response) => {
    try {
      const started = await beginDesktopLogin();
      res.json({ url: started.url, id: started.id });
    } catch (error) {
      logger.error({ error }, "POST /auth/sign-in/start failed");
      res.status(502).json({
        error:
          error instanceof Error
            ? error.message
            : "Could not start Proton sign-in",
      });
    }
  });

  router.get("/auth/sign-in/status", async (req: Request, res: Response) => {
    const id = typeof req.query.id === "string" ? req.query.id : "";
    if (!id) {
      res.status(400).json({ error: "Missing id" });
      return;
    }
    try {
      const result = await checkDesktopLogin(id);
      if (!result.ready) {
        res.json({ ready: false, expired: result.expired === true });
        return;
      }
      try {
        updateAuthConfig({ method: result.method });
      } catch (error) {
        logger.warn(
          { error },
          "Could not persist auth.method after Proton sign-in",
        );
      }
      // Fresh sign-in → activate the saved slot, not whatever the
      // manifest points at. ADD keeps the previously active account
      // serving — a free quota probe seeds the ledger so the roster
      // shows live quota without a rename/navigate cycle.
      if (result.wasNew && hooks.onAccountAdded) {
        await hooks.onAccountAdded(result.accountId!);
      } else {
        await hooks.onAuthenticated?.(result.accountId);
      }
      res.json({
        ready: true,
        sync: result.sync,
        method: result.method,
        webappAuto: getWebappConfig().enabled,
      });
    } catch (error) {
      logger.error({ error }, "GET /auth/sign-in/status failed");
      res.status(502).json({
        error: error instanceof Error ? error.message : "Sign-in poll failed",
      });
    }
  });

  router.post("/auth/sign-in/cancel", (req: Request, res: Response) => {
    const id = typeof req.body?.id === "string" ? req.body.id : undefined;
    cancelDesktopLogin(id);
    res.json({ ok: true });
  });

  // ── Multi-account management (auth.multiAccount.enabled) ────────────
  // The /auth/ paths are open-UI (no API key); the /v1 twins sit behind
  // the API-key middleware. Same handlers, different error envelopes.

  /** Uniform 404 for roster-management routes in single-account mode. */
  const gatedOnMultiAccount =
    (handler: (req: Request, res: Response) => Promise<void>) =>
    async (req: Request, res: Response): Promise<void> => {
      if (!multiAccountEnabled()) {
        res
          .status(404)
          .json({ error: "Multi-account is disabled on this server" });
        return;
      }
      await handler(req, res);
    };

  type ErrorShaper = (
    res: Response,
  ) => (status: number, message: string, type?: string) => void;

  /** Flat {error} envelope (the /auth pages alert() the message). */
  const flatError: ErrorShaper = (res) => (status, message) => {
    res.status(status).json({ error: message });
  };

  /** OpenAI-style {error:{message,type}} envelope (the /v1 API surface);
   * `type` overrides the status-derived default. */
  const openaiError: ErrorShaper = (res) => (status, message, type) => {
    res.status(status).json({
      error: {
        message,
        type:
          type ?? (status >= 500 ? "server_error" : "invalid_request_error"),
      },
    });
  };

  /**
   * The ONE shared template behind every roster-management action route:
   * wire-guard, action, try/catch/log, error shaping. `via` labels the
   * log line with the surface the request came in on.
   */
  const runAccountAction = async (
    req: Request,
    res: Response,
    action: string,
    via: string,
    shaper: ErrorShaper,
    run: (
      id: string,
      fail: (status: number, message: string, type?: string) => void,
    ) =>
      Promise<Record<string, unknown> | void> | Record<string, unknown> | void,
  ): Promise<void> => {
    const id = String(req.params.id ?? "");
    const fail = shaper(res);
    try {
      const payload = await run(id, fail);
      if (payload === undefined) return; // fail() already responded
      res.json({ success: true, ...payload });
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : `${action.charAt(0).toUpperCase()}${action.slice(1)} failed`;
      logger.error({ error, accountId: id, via }, message);
      fail(400, message);
    }
  };

  /** Registers one action on the /auth path (plus the /v1 twin when the
   * API surface already carried one). */
  const registerAccountAction = (
    action: string,
    opts: { v1?: boolean },
    run: (
      req: Request,
      res: Response,
      via: string,
      shaper: ErrorShaper,
    ) => Promise<void>,
  ): void => {
    const surfaces: [string, string, ErrorShaper][] = [
      ["/auth", "POST /auth", flatError],
    ];
    if (opts.v1) {
      surfaces.push(["/v1/auth", "POST /v1", openaiError]);
    }
    for (const [pathPrefix, via, shaper] of surfaces) {
      router.post(
        `${pathPrefix}/accounts/:id/${action}`,
        gatedOnMultiAccount((req, res) => run(req, res, via, shaper)),
      );
    }
  };

  registerAccountAction(
    "activate",
    { v1: true },
    async (req, res, via, shaper) =>
      runAccountAction(req, res, "activate", via, shaper, async (id, fail) => {
        const outcome = await activateAccount(id, hooks, via);
        if (!outcome.ok) {
          // Both surfaces report failures with code "server_error":
          // activation is an account-state mutation the caller cannot
          // repair client-side, so no finer-grained error code is owed.
          fail(outcome.status, outcome.error, "server_error");
          return undefined;
        }
        return { activeId: id };
      }),
  );

  registerAccountAction("rename", { v1: true }, async (req, res, via, shaper) =>
    runAccountAction(req, res, "rename", via, shaper, async (id, fail) => {
      if (!hooks.onAccountRenamed) {
        fail(500, "Account rename is not wired on this server");
        return undefined;
      }
      const label = typeof req.body?.label === "string" ? req.body.label : "";
      return {
        id,
        label: await hooks.onAccountRenamed(id, label),
      };
    }),
  );

  registerAccountAction(
    "reorder",
    { v1: true },
    async (req, res, via, shaper) =>
      runAccountAction(req, res, "reorder", via, shaper, async (id, fail) => {
        const delta =
          req.body?.delta === -1 || req.body?.delta === "-1"
            ? -1
            : req.body?.delta === 1 || req.body?.delta === "1"
              ? 1
              : 0;
        if (delta === 0) {
          fail(400, "delta must be -1 or 1");
          return undefined;
        }
        if (!hooks.onAccountReordered) {
          fail(500, "Account reorder is not wired on this server");
          return undefined;
        }
        await hooks.onAccountReordered(id, delta);
        return { id, delta };
      }),
  );

  registerAccountAction("primary", {}, async (req, res, via, shaper) =>
    runAccountAction(req, res, "primary", via, shaper, async (id, fail) => {
      if (!hooks.setAccountPrimary) {
        fail(500, "Account home selection is not wired on this server");
        return undefined;
      }
      await hooks.setAccountPrimary(id);
      return { id };
    }),
  );

  // Serve (bucket routing only): move per-tier serving POINTERS — the
  // pointer-turn of the activate route. Account routing refuses: the
  // whole-account swap there is a session reboot, never a pointer move,
  // so a serve call is a mode error with a clear message (400, not 500).
  registerAccountAction("serve", {}, async (req, res, via, shaper) =>
    runAccountAction(req, res, "serve", via, shaper, async (id, fail) => {
      const multiAccount = safeConfig(() => getMultiAccountConfig(), null);
      if (!multiAccount?.enabled || multiAccount.routing !== "bucket") {
        fail(400, "serve requires bucket routing");
        return undefined;
      }
      const raw = Array.isArray(req.body?.buckets)
        ? (req.body.buckets as unknown[])
        : [];
      const buckets = [
        ...new Set(
          raw.filter((b): b is "max" | "lite" => b === "max" || b === "lite"),
        ),
      ];
      if (!buckets.length) {
        fail(400, 'buckets must be a non-empty subset of ["max", "lite"]');
        return undefined;
      }
      if (!hooks.serveAccount) {
        fail(500, "Account serving is not wired on this server");
        return undefined;
      }
      await hooks.serveAccount(id, buckets);
      return { id, buckets };
    }),
  );

  registerAccountAction("remove", {}, async (req, res, via, shaper) =>
    runAccountAction(req, res, "remove", via, shaper, async (id, fail) => {
      const outcome = await removeAccount(id, hooks, via);
      if (!outcome.ok) {
        fail(outcome.status, outcome.error ?? "Account removal failed");
        return undefined;
      }
      return { activeId: outcome.activeId };
    }),
  );

  // Floors work in BOTH modes: a lone account with a floor renders the
  // same 429 Proton would send, so agents back off and the reserved
  // quota stays untouched by the box.
  router.post(
    "/auth/accounts/:id/floors",
    async (req: Request, res: Response) => {
      const id = String(req.params.id ?? "");
      const body = req.body?.floors;
      if (!body || typeof body !== "object") {
        res.status(400).json({ error: "floors must be an object" });
        return;
      }
      const floors: Partial<Record<QuotaBucketName, number>> = {};
      for (const bucket of QUOTA_BUCKETS) {
        const value = body[bucket];
        if (value === undefined || value === null || value === "") continue;
        const num = Number(value);
        if (!Number.isInteger(num) || num < 0) {
          res.status(400).json({
            error: `floors.${bucket} must be an integer >= 0`,
          });
          return;
        }
        floors[bucket] = num;
      }
      await runAccountAction(
        req,
        res,
        "floors",
        "POST /auth",
        flatError,
        async (_id, fail) => {
          if (!hooks.setAccountFloors) {
            fail(500, "Account floors are not wired on this server");
            return undefined;
          }
          await hooks.setAccountFloors(String(req.params.id ?? ""), floors);
          return { id: String(req.params.id ?? ""), floors };
        },
      );
    },
  );

  // Failover opt-out, same shape as the floors route (both modes):
  // whether the box may fail over TO this account and re-probe it at all.
  // Body: {enabled: boolean}.
  router.post(
    "/auth/accounts/:id/failover",
    async (req: Request, res: Response) => {
      await runAccountAction(
        req,
        res,
        "failover",
        "POST /auth",
        flatError,
        async (id, fail) => {
          if (typeof req.body?.enabled !== "boolean") {
            fail(400, "enabled must be a boolean");
            return undefined;
          }
          if (!hooks.setAccountFailover) {
            fail(500, "Account failover opt-out is not wired on this server");
            return undefined;
          }
          await hooks.setAccountFailover(id, req.body.enabled);
          return { id, enabled: req.body.enabled };
        },
      );
    },
  );

  router.get(
    "/v1/auth/accounts",
    gatedOnMultiAccount(async (_req, res) => {
      try {
        const accounts = await listKnownAccounts(hooks);
        const activeId = await currentActiveId(hooks);
        // Live quota per account rides along (null when no tracker yet).
        const quota: Record<
          string,
          ReturnType<NonNullable<AuthRouterHooks["accountQuota"]>>
        > = {};
        if (hooks.accountQuota) {
          for (const a of accounts) {
            quota[a.id] = hooks.accountQuota(a.id);
          }
        }
        res.json({
          accounts,
          activeId,
          quota: Object.keys(quota).length ? quota : undefined,
        });
      } catch (error) {
        logger.error({ error }, "GET /v1/auth/accounts failed");
        res.status(500).json({
          error: {
            message: error instanceof Error ? error.message : "Listing failed",
            type: "server_error",
          },
        });
      }
    }),
  );

  // POST /v1/auth/logout: revoke the session, delete tokens, exit the process.
  router.post("/v1/auth/logout", async (req: Request, res: Response) => {
    try {
      if (!deps.authManager || !deps.vaultPath) {
        res.status(500).json({
          error: {
            message: "Auth manager not available",
            type: "server_error",
          },
        });
        return;
      }

      // Stop auto-sync if running
      const autoSync = peekAutoSyncService();
      autoSync?.stop();

      await deps.authManager.logout();

      logger.info("Logout via API successful");

      // Exit only after the response is fully sent
      res.on("finish", () => {
        logger.info("Shutting down after logout...");
        process.exit(0);
      });

      res.json({
        success: true,
        message:
          "Logged out successfully. Session revoked and tokens deleted. Server shutting down...",
      });
    } catch (error) {
      logger.error({ error }, "Logout API failed");
      res.status(500).json({
        error: {
          message: error instanceof Error ? error.message : "Logout failed",
          type: "server_error",
        },
      });
    }
  });

  // POST /v1/auth/refresh: manually trigger a token refresh.
  router.post("/v1/auth/refresh", async (req: Request, res: Response) => {
    try {
      if (!deps.authManager) {
        res.status(500).json({
          error: {
            message: "Auth manager not available",
            type: "server_error",
          },
        });
        return;
      }

      await deps.authManager.refreshNow();

      logger.info("Token refresh via API successful");

      res.json({
        success: true,
        message: "Tokens refreshed successfully.",
      });
    } catch (error) {
      logger.error({ error }, "Token refresh API failed");
      if (!deps.authManager) {
        sendAuthRequired(req, res);
        return;
      }
      res.status(500).json({
        error: {
          message: error instanceof Error ? error.message : "Refresh failed",
          type: "server_error",
        },
      });
    }
  });

  // GET /v1/auth/status: current authentication status.
  router.get("/v1/auth/status", (req: Request, res: Response) => {
    if (!deps.authManager) {
      res.status(500).json({
        error: {
          message: "Auth manager not available",
          type: "server_error",
        },
      });
      return;
    }

    const provider = deps.authManager.getProvider();
    const status = provider.getStatus();

    res.json({
      method: status.method,
      valid: status.valid,
      source: status.source,
      details: status.details,
      warnings: status.warnings,
    });
  });

  router.get("/auth/quota-live", async (req: Request, res: Response) => {
    if (!deps.authManager?.getProvider().isValid()) {
      res.status(401).json({ error: "not authenticated" });
      return;
    }
    const accounts = await listKnownAccounts(hooks);
    const activeId = await currentActiveId(hooks);
    const snapOf = (id: string) =>
      hooks.accountQuota ? hooks.accountQuota(id) : null;
    res.json({
      activeId,
      accounts: accounts.map((a) => ({
        id: a.id,
        bars: renderBars(snapOf(a.id)),
        chip: lastCheckChip(snapOf(a.id)),
      })),
    });
  });

  // ── Usage page (quota + reservation floors) ──────────────────────

  // Usage merged into the account roster on /auth (single surface: quota
  // bars, floors, failover toggle per account). Old links redirect.
  router.get("/usage", (req: Request, res: Response) => {
    res.redirect("/auth");
  });

  return router;
}
