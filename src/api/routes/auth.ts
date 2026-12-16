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
import { sendAuthRequired } from "../error-handler.js";
import { htmlPage } from "../web-ui.js";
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

export interface AuthRouterHooks {
  onAuthenticated?: (accountId?: string) => Promise<void>;
  onLoggedOut?: () => void | Promise<void>;
  getSessionNotice?: () => string | null;
  /** Boot the given account slot into the running server (multi-account
   * activate). Wired to app.applyVaultAuth + refreshAuthBindings. */
  onAccountActivated?: (id: string) => Promise<void>;
  /** Boot the next account (or clear auth) after the active slot was
   * removed; mirrors what onAccountActivated does, minus broadcast. */
  onAccountRemoved?: (id: string | null) => Promise<string | null | undefined>;
  /** Account roster + active id for the /auth account list. */
  listAccounts?: () => Promise<{
    accounts: AccountMeta[];
    activeId: string | null;
  }>;
  /** Live quota per account (multi-account; wired to the QuotaTracker).
   * Optional so tests and single-account servers can omit it. */
  accountQuota?: (
    id: string,
    /** Declared plan of that account; flows into the percent denominator
     * so the renderer never has to fall back to the learned high-water
     * mark (which sits below the plan total whenever usage happens in
     * other sessions/apps). */
    plan?: "free" | "basic" | "plus" | "ultra" | "visionary",
  ) => {
    buckets: Record<
      string,
      {
        remaining: number | null;
        updatedAt: number;
        maxObserved: number;
        percent: number | null;
        denominator: number | null;
        plan: string | null;
        eta: { readyAt: number | null; learned: boolean | null };
      }
    >;
  } | null;
  /** Declared plan per account id from the manifest (drives the percent
   * denominator before the ledger learned a plan size). */
  declaredPlans?: () => Promise<
    Record<
      string,
      "free" | "basic" | "plus" | "ultra" | "visionary" | undefined
    >
  >;
  /** Persist the user-selected plan on an account. */
  setAccountPlan?: (
    id: string,
    plan: "free" | "basic" | "plus" | "ultra" | "visionary",
  ) => Promise<void>;
  /** Plan-aware quota snapshot: same shape as accountQuota but the
   * implementation feeds the account's DECLARED plan into the percent
   * denominator. Preferred for rendering; accountQuota stays for the
   * JSON endpoints (no plan resolution there). */
  accountQuotaFor?: (
    id: string,
  ) => Promise<ReturnType<NonNullable<AuthRouterHooks["accountQuota"]>>>;
  /** Cosmetic label rename (multi-account). Manifest-only, never touches
   * slots or the active session. Wired to AccountStore.renameAccount. */
  onAccountRenamed?: (id: string, label: string) => Promise<string>;
  /** Roster reorder (multi-account). Manifest order only — it decides the
   * round-robin failover sequence. delta -1 = up, +1 = down. */
  onAccountReordered?: (id: string, delta: -1 | 1) => Promise<void>;
}

/** Signed-in card. Sync deliberately has no status here: it is a pure
 * config toggle (/config → Sync chats to Proton), off by default, and
 * incompatible with multi-account — the /auth page mirrors no config
 * state. What belongs here is what /auth owns: the session itself.
 * Log out hides while a multi-account roster is rendered: Remove per
 * account does the same job and picks the successor properly; the lone
 * remaining account still gets the classic button via this card.
 *
 * Single-account mode passes the manifest account id: quota bars and a
 * plan dropdown work exactly like the multi-account roster rows. */
function signedInCard(
  method?: string,
  hasRoster = false,
  quota: ReturnType<NonNullable<AuthRouterHooks["accountQuota"]>> = null,
  plan: string | undefined = undefined,
  accountId?: string,
): string {
  const how = method === "rclone" ? "rclone" : "Proton sign-in";
  const bars = quota
    ? quotaBar("Max", quota.buckets.max) +
      quotaBar("Lite", quota.buckets.lite) +
      quotaBar("Images", quota.buckets.images)
    : "";
  const planRow = accountId
    ? `<div class="stat-top" style="margin-top:0.5rem"><span>Plan</span>${planSelect(accountId, plan)}</div>`
    : plan
      ? `<div class="stat-top" style="margin-top:0.5rem"><span>Plan</span><span class="pill pill-off">${plan[0].toUpperCase()}${plan.slice(1)}</span></div>`
      : "";
  return `<div class="card">
    <p class="signed-kicker">Signed in</p>
    <h2 class="signed-title">${how}</h2>
    <div class="stats">
      <div class="stat">
        <div class="stat-top"><span>Lumo API</span><span class="pill pill-ok">Ready</span></div>
        <p class="stat-note">Clients can call this server (Home Assistant, OpenCode, …).</p>
        ${planRow}
      </div>
      ${bars ? `<div class="acct-bars">${bars}</div>` : ""}
    </div>
    <a class="btn" href="/config" style="width:100%">Settings</a>
    ${hasRoster ? "" : `<button type="button" class="secondary" id="logout" style="width:100%;margin-top:0.5rem">Log out</button>`}
  </div>`;
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (ch) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        ch
      ] ?? ch,
  );
}

/** Multi-account roster on the signed-in card (auth.multiAccount.enabled).
 * Rows: label + active pill + Use/Rename/Remove; "+ Add account" navigates
 * to /auth?add=1 where the sign-in card below starts the same Proton login
 * flow as the logged-out page (a fresh sign-in lands in a new slot). */
/** One quota chip per bucket: "Max 869" or "Max 0 · ready ~HH:MM" when
 * depleted. Buckets the tracker has never seen render nothing (fresh
 * account, no completion yet) rather than a wrong zero. ETA clock is
 * computed server-side so the markup stays dumb. */
const PLANS = ["free", "basic", "plus", "ultra", "visionary"] as const;

/** Ledger pseudo-id that single-account mode (multiAccount off) observes
 * under; must match SINGLE_ACCOUNT_QUOTA_ID in src/app/index.ts. Real
 * account ids all start with "x-", so this can never collide. */
const SINGLE_ACCOUNT_QUOTA_VIEW_ID = "active-single";

/** One quota BAR: "Max ▓▓▓▓░░░ 335 · 34%". Green fill while >20%, amber
 * ≤20%, flat track at 0 with the ETA. Percent shows only when a
 * denominator exists (official total, declared plan or learned mark).
 * Buckets never seen render nothing — no lying zeros. */
function quotaBar(
  bucket: string,
  q:
    | {
        remaining: number | null;
        updatedAt: number;
        percent?: number | null;
        eta: { readyAt: number | null; learned: boolean | null };
      }
    | undefined,
): string {
  if (!q || q.updatedAt === 0) return "";
  const pct = typeof q.percent === "number" ? q.percent : null;
  if (q.remaining !== null && q.remaining > 0) {
    const tone = pct !== null && pct <= 20 ? " qbar-low" : "";
    const width = pct !== null ? Math.max(pct, 2) : 100;
    return `<div class="qbar${tone}">
      <span class="qbar-label">${bucket}</span>
      <div class="qbar-track"><div class="qbar-fill" style="width:${width}%"></div></div>
      <span class="qbar-num">${q.remaining}${pct !== null ? ` · ${pct}%` : ""}</span>
    </div>`;
  }
  const eta =
    q.eta.readyAt !== null
      ? ` · ~${new Date(q.eta.readyAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}${q.eta.learned === false ? "?" : ""}`
      : "";
  return `<div class="qbar qbar-empty">
    <span class="qbar-label">${bucket}</span>
    <div class="qbar-track"><div class="qbar-fill qbar-dead" style="width:0%"></div></div>
    <span class="qbar-num">0${eta}</span>
  </div>`;
}

/** Plan dropdown for one row. Fires on change; "—" clears the declaration
 * and falls back to learned/inferred plan. */
function planSelect(id: string, plan: string | undefined): string {
  const opts = [`<option value=""${!plan ? " selected" : ""}>Plan —</option>`]
    .concat(
      PLANS.map(
        (p) =>
          `<option value="${p}"${plan === p ? " selected" : ""}>${p[0].toUpperCase()}${p.slice(1)}</option>`,
      ),
    )
    .join("");
  return `<select class="acct-plan" data-id="${escapeHtml(id)}" title="Your Proton plan — sets the % denominator before the box learned it">${opts}</select>`;
}

function accountsSection(
  accounts: AccountMeta[],
  activeId: string | null,
  maxAccounts: number,
  showAddForm = false,
  quota: (
    id: string,
  ) => ReturnType<NonNullable<AuthRouterHooks["accountQuota"]>> = () => null,
): string {
  const rows = accounts
    .map((a, i) => {
      const active = a.id === activeId;
      const q = quota(a.id);
      const bars = q
        ? quotaBar("Max", q.buckets.max) +
          quotaBar("Lite", q.buckets.lite) +
          quotaBar("Images", q.buckets.images)
        : "";
      return `      <div class="acct-card${active ? " acct-active" : ""}" data-id="${escapeHtml(a.id)}">
        <div class="acct-top">
          <div class="acct-id">
            <span class="acct-name">${escapeHtml(a.label)}</span>
            ${active ? '<span class="pill pill-ok">Active</span>' : ""}
          </div>
          <div class="acct-ctl">
            ${i > 0 ? `<button type="button" class="secondary acct-up" title="Move up (earlier in the failover round)">↑</button>` : ""}
            ${i < accounts.length - 1 ? `<button type="button" class="secondary acct-down" title="Move down (later in the failover round)">↓</button>` : ""}
            ${active ? "" : `<button type="button" class="secondary acct-use">Use</button>`}
            <button type="button" class="secondary acct-rename" title="Rename account">Rename</button>
            <button type="button" class="secondary acct-remove" title="Remove account">✕</button>
          </div>
        </div>
        ${bars ? `<div class="acct-bars">${bars}</div>` : ""}
        <div class="acct-meta">
          ${planSelect(a.id, a.plan)}
        </div>
      </div>`;
    })
    .join("\n");
  const full = maxAccounts > 0 && accounts.length >= maxAccounts;
  const addTitle = full
    ? `Account limit reached (${maxAccounts}). Remove an account first.`
    : "Sign in with another Proton account";
  return `
    <div class="accounts">
      <div class="acct-head"><span>Accounts</span><span class="acct-count">${accounts.length}${maxAccounts > 0 ? ` / ${maxAccounts}` : ""}</span></div>
${rows}
${showAddForm ? `<p class="hint" style="margin:0.5rem 0 0">Sign in below with the new account — it becomes the active one; switch back anytime via the roster.</p>` : `<button type="button" class="secondary acct-add" id="addAccountBtn" style="width:100%;margin-top:0.5rem"${full ? " disabled" : ""} title="${escapeHtml(addTitle)}">+ Add account</button>`}
    </div>`;
}

/** Inline JS for the account list: Use/Remove clicks and Add account.
 * Like LOGOUT_BIND, the page simply reloads after every action. */
const ACCOUNTS_BIND = `(function(){var list=document.querySelector('.accounts');if(!list)return;list.addEventListener('change',function(ev){var sel=ev.target;if(!sel||!sel.classList||!sel.classList.contains('acct-plan'))return;fetch('/auth/accounts/'+encodeURIComponent(sel.getAttribute('data-id'))+'/plan',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({plan:sel.value})}).catch(function(){}).then(function(r){return r&&r.ok?location.reload():r.json();}).then(function(d){if(d&&d.error){alert(d.error);}});});list.addEventListener('click',function(ev){var btn=ev.target.closest('button');if(!btn)return;if(btn.classList.contains('acct-add')){location.href='/auth?add=1';return;}var row=btn.closest('.acct-card');if(!row)return;var id=row.getAttribute('data-id');if(!id)return;if(btn.classList.contains('acct-up')||btn.classList.contains('acct-down')){btn.disabled=true;fetch('/auth/accounts/'+encodeURIComponent(id)+'/reorder',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({delta:btn.classList.contains('acct-up')?-1:1})}).catch(function(){}).then(function(){location.reload();});return;}if(btn.classList.contains('acct-use')){btn.disabled=true;fetch('/auth/accounts/'+encodeURIComponent(id)+'/activate',{method:'POST'}).catch(function(){}).then(function(){location.reload();});return;}if(btn.classList.contains('acct-rename')){var label=row.querySelector('.acct-name');var current=label?label.textContent:id;var name=prompt('Name for this account:',current);if(name===null)return;name=name.trim().slice(0,60);if(!name||name===current)return;btn.disabled=true;fetch('/auth/accounts/'+encodeURIComponent(id)+'/rename',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({label:name})}).catch(function(){}).then(function(r){return r&&r.ok?location.reload():r.json();}).then(function(d){if(d&&d.error){alert(d.error);btn.disabled=false;}});return;}if(btn.classList.contains('acct-remove')){var label2=row.querySelector('.acct-name');var name2=label2?label2.textContent:id;if(!confirm('Remove '+name2+' from lumo-box? Its Proton session is revoked and its stored tokens are deleted.'))return;btn.disabled=true;fetch('/auth/accounts/'+encodeURIComponent(id)+'/remove',{method:'POST'}).catch(function(){}).then(function(){location.reload();});}});})();`;

/** Plan dropdown on the single-account signed-in card: same POST as the
 * roster rows, delegated at document level (the card has no .accounts
 * container). Route accepts it in BOTH modes. */
const PLAN_BIND = `(function(){document.addEventListener('change',function(ev){var sel=ev.target;if(!sel||!sel.classList||!sel.classList.contains('acct-plan'))return;fetch('/auth/accounts/'+encodeURIComponent(sel.getAttribute('data-id'))+'/plan',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({plan:sel.value})}).catch(function(){}).then(function(r){return r&&r.ok?location.reload():r.json();}).then(function(d){if(d&&d.error){alert(d.error);}});});})();`;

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
  /** Live quota per account (multi-account); renders chips + ETA. */
  quota?: (
    id: string,
    plan?: "free" | "basic" | "plus" | "ultra" | "visionary",
  ) => ReturnType<NonNullable<AuthRouterHooks["accountQuota"]>>;
  /** Declared plans per account id; the renderer passes each account's
   * plan into quota(id, plan) so percent math uses the plan total, not
   * the learned high-water mark. */
  declaredPlans?: Record<
    string,
    "free" | "basic" | "plus" | "ultra" | "visionary" | undefined
  >;
  /** Declared plan of the signed-in account (single-account card). */
  plan?: "free" | "basic" | "plus" | "ultra" | "visionary";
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
    .pill { font-size: 0.68rem; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; padding: 0.18rem 0.5rem; border-radius: 999px; }
    .pill-ok { background: var(--ok-soft); color: var(--ok); }
    .pill-off { background: var(--purple-soft); color: var(--purple); }
    .pill-no { background: var(--line); color: var(--muted); }
    .accounts { margin: 0.95rem 0 1.05rem; border-top: 1px solid var(--line); padding-top: 0.85rem; }
    .acct-head { display: flex; justify-content: space-between; align-items: center; font-size: 0.82rem; font-weight: 650; }
    .acct-count { color: var(--muted); font-size: 0.78rem; font-weight: 600; }
    /* Account CARDS: name owns its own line, controls top-right, bars full-width. */
    .acct-card { border: 1px solid var(--line); border-radius: 10px; padding: 0.65rem 0.75rem; margin: 0.5rem 0; background: var(--card, #1d1a26); }
    .acct-card.acct-active { border-color: var(--ok); box-shadow: 0 0 0 1px var(--ok-soft); }
    .acct-top { display: flex; justify-content: space-between; align-items: center; gap: 0.6rem; }
    .acct-id { display: flex; align-items: center; gap: 0.5rem; min-width: 0; }
    .acct-name { font-size: 0.95rem; font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 11rem; }
    .acct-ctl { display: flex; align-items: center; gap: 0.35rem; flex: none; margin-left: auto; }
    .acct-ctl button { padding: 0.22rem 0.55rem; font-size: 0.76rem; margin-top: 0; width: auto; }
    .acct-bars { display: flex; flex-direction: column; gap: 0.3rem; margin-top: 0.55rem; }
    .acct-meta { display: flex; align-items: center; gap: 0.4rem; margin-top: 0.5rem; }
    .acct-plan { font: 600 0.74rem/1.2 system-ui, sans-serif; padding: 0.15rem 0.35rem; border-radius: 6px; border: 1px solid var(--line); background: var(--card, #1d1a26); color: var(--muted); }
    /* Quota BARS: label | track | numbers, one row per bucket. */
    .qbar { display: grid; grid-template-columns: 3.2rem 1fr auto; align-items: center; gap: 0.5rem; }
    .qbar-label { font: 650 0.68rem/1 system-ui, sans-serif; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); }
    .qbar-track { height: 6px; border-radius: 999px; background: var(--line); overflow: hidden; }
    .qbar-fill { height: 100%; border-radius: 999px; background: var(--ok); transition: width .3s ease; }
    .qbar-low .qbar-fill { background: #c98b00; }
    .qbar-dead { background: var(--muted); }
    .qbar-num { font: 600 0.74rem/1 system-ui, sans-serif; color: var(--text); white-space: nowrap; }
  `;
  const inner = state.loggedIn
    ? `${signedInCard(
        state.method,
        !!state.accounts,
        // Single-account mode (no roster): the signed-in card IS the quota
        // surface; multi-account rosters carry their bars per card.
        state.accounts
          ? null
          : (state.quota?.(
              state.activeId ?? SINGLE_ACCOUNT_QUOTA_VIEW_ID,
              state.plan,
            ) ?? null),
        state.accounts ? undefined : state.plan,
        // Manifest id of the booted account (single mode): enables the
        // plan dropdown on the card. Absent for pure-legacy installs.
        state.accounts ? undefined : (state.activeId ?? undefined),
      )}${
        state.accounts
          ? accountsSection(
              state.accounts,
              state.activeId ?? null,
              state.maxAccounts ?? 0,
              state.showAddForm,
              // Plan-aware: the row's declared plan flows into the percent
              // denominator (fixes the 62%-on-Ultra bug).
              (id) => state.quota?.(id, state.declaredPlans?.[id]) ?? null,
            ) + `<script>${ACCOUNTS_BIND}</script>`
          : ""
      }` +
      (state.showAddForm
        ? signInCard(state.sessionNotice) + `<script>${SIGNIN_BIND}</script>`
        : "") +
      (state.accounts ? "" : `<script>${PLAN_BIND}</script>`)
    : signInCard(state.sessionNotice) + `<script>${SIGNIN_BIND}</script>`;
  return htmlPage({
    title: "Sign in · lumo-box",
    body: inner,
    extraCss,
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
            location.reload();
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
  try {
    return getMultiAccountConfig().enabled;
  } catch {
    return false;
  }
}

/** Roster through the hook; empty list when no hook is wired (tests). */
async function listKnownAccounts(
  hooks: AuthRouterHooks,
): Promise<AccountMeta[]> {
  if (!hooks.listAccounts) return [];
  return (await hooks.listAccounts()).accounts;
}

/** The box's active account id, when multi-account is on and a hook exists. */
async function currentActiveId(hooks: AuthRouterHooks): Promise<string | null> {
  if (!hooks.listAccounts) return null;
  return (await hooks.listAccounts()).activeId;
}

/** Single-account mode: the manifest may still hold the adopted slot's
 * plan declaration; surface it on the signed-in card. Falls back to
 * undefined when there is no manifest entry (fresh install). */
async function peekSingleAccountPlan(
  hooks: AuthRouterHooks,
): Promise<"free" | "basic" | "plus" | "ultra" | "visionary" | undefined> {
  try {
    const plans = hooks.declaredPlans ? await hooks.declaredPlans() : {};
    const ids = Object.keys(plans);
    return ids.length ? plans[ids[0]] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Activate + boot + broadcast. Idempotent: activating the already-active
 * account still runs the boot path but skips the broadcast (nothing changed
 * for webapp tabs). Shared by /auth and /v1 twins.
 */
async function activateAccount(
  id: string,
  hooks: AuthRouterHooks,
  via: string,
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  try {
    const accounts = await listKnownAccounts(hooks);
    const known = accounts.some((a) => a.id === id);
    if (!known) {
      return { ok: false, status: 404, error: `Unknown account: ${id}` };
    }
    const wasActive = (await currentActiveId(hooks)) === id;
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
 * delete slot + manifest entry, boot next account or clear auth) because
 * vault ownership (AccountStore, Application session) lives in server.ts.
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
          ...(accountsBlock && multiAccount.enabled
            ? {
                accounts: accountsBlock.accounts,
                activeId: accountsBlock.activeId,
                maxAccounts: multiAccount.maxAccounts,
              }
            : {}),
          ...(hooks.accountQuota && multiAccount.enabled
            ? {
                // Plan-aware snapshot: the declared plan flows into the
                // percent denominator (the 62%-bug: without it the render
                // fell back to the learned high-water mark).
                quota: (
                  id: string,
                  plan?: "free" | "basic" | "plus" | "ultra" | "visionary",
                ) => hooks.accountQuota!(id, plan),
                declaredPlans: await hooks.declaredPlans?.().catch(() => ({})),
              }
            : {}),
          ...(hooks.accountQuota && !multiAccount.enabled
            ? {
                // Single-account mode (multiAccount off): the tracker
                // observes the booted account under its manifest id
                // (seedSingleAccountQuota + onUsage); show it on the
                // signed-in card WITH the plan dropdown so the percent
                // denominator is settable — parity with roster rows.
                quota: hooks.accountQuota,
                plan: await peekSingleAccountPlan(hooks),
                activeId: accountsBlock?.activeId ?? null,
              }
            : {}),
          ...(addRequested &&
          accountsBlock &&
          multiAccount.enabled &&
          !rosterFull
            ? { showAddForm: true }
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
      // Fresh sign-in → activate the account that was JUST saved, not
      // whatever the manifest points at (add-flow relies on the old one
      // staying put; a plain login when the roster is empty saves the
      // first account and must become active — both handled by the id).
      await hooks.onAuthenticated?.(result.accountId);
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
  // These routes sit under /auth/ (open-UI path, no API key) like every
  // other /auth action; /v1 twins below carry the API-key gate instead.

  router.post(
    "/auth/accounts/:id/activate",
    async (req: Request, res: Response) => {
      if (!multiAccountEnabled()) {
        res
          .status(404)
          .json({ error: "Multi-account is disabled on this server" });
        return;
      }
      const id = String(req.params.id ?? "");
      const outcome = await activateAccount(id, hooks, "POST /auth");
      if (outcome.ok) {
        res.json({ success: true, activeId: id });
      } else {
        res.status(outcome.status).json({ error: outcome.error });
      }
    },
  );

  router.post(
    "/auth/accounts/:id/rename",
    async (req: Request, res: Response) => {
      if (!multiAccountEnabled()) {
        res
          .status(404)
          .json({ error: "Multi-account is disabled on this server" });
        return;
      }
      const id = String(req.params.id ?? "");
      const label = typeof req.body?.label === "string" ? req.body.label : "";
      if (!hooks.onAccountRenamed) {
        res
          .status(500)
          .json({ error: "Account rename is not wired on this server" });
        return;
      }
      try {
        const finalLabel = await hooks.onAccountRenamed(id, label);
        res.json({ success: true, id, label: finalLabel });
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Account rename failed";
        logger.error({ error, accountId: id }, "Account rename failed");
        res.status(400).json({ error: message });
      }
    },
  );

  router.post(
    "/auth/accounts/:id/reorder",
    async (req: Request, res: Response) => {
      if (!multiAccountEnabled()) {
        res
          .status(404)
          .json({ error: "Multi-account is disabled on this server" });
        return;
      }
      const id = String(req.params.id ?? "");
      const delta =
        req.body?.delta === -1 || req.body?.delta === "-1"
          ? -1
          : req.body?.delta === 1 || req.body?.delta === "1"
            ? 1
            : 0;
      if (delta === 0) {
        res.status(400).json({ error: "delta must be -1 or 1" });
        return;
      }
      if (!hooks.onAccountReordered) {
        res
          .status(500)
          .json({ error: "Account reorder is not wired on this server" });
        return;
      }
      try {
        await hooks.onAccountReordered(id, delta);
        res.json({ success: true, id, delta });
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Account reorder failed";
        logger.error({ error, accountId: id }, "Account reorder failed");
        res.status(400).json({ error: message });
      }
    },
  );

  router.post(
    "/auth/accounts/:id/plan",
    async (req: Request, res: Response) => {
      // Plan declarations work in BOTH modes: single-account installs
      // have exactly one manifest entry and its percent math benefits
      // identically. (Renaming/roster management stay multi-account-only.)
      const id = String(req.params.id ?? "");
      const plan = String(req.body?.plan ?? "");
      if (
        plan !== "free" &&
        plan !== "basic" &&
        plan !== "plus" &&
        plan !== "ultra" &&
        plan !== "visionary"
      ) {
        res
          .status(400)
          .json({ error: "plan must be free|basic|plus|ultra|visionary" });
        return;
      }
      if (!hooks.setAccountPlan) {
        res
          .status(500)
          .json({ error: "Account plan is not wired on this server" });
        return;
      }
      try {
        await hooks.setAccountPlan(
          id,
          plan as "free" | "basic" | "plus" | "ultra" | "visionary",
        );
        res.json({ success: true, id, plan });
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Account plan save failed";
        logger.error({ error, accountId: id }, "Account plan save failed");
        res.status(400).json({ error: message });
      }
    },
  );

  router.post(
    "/auth/accounts/:id/remove",
    async (req: Request, res: Response) => {
      if (!multiAccountEnabled()) {
        res
          .status(404)
          .json({ error: "Multi-account is disabled on this server" });
        return;
      }
      const id = String(req.params.id ?? "");
      const outcome = await removeAccount(id, hooks, "POST /auth");
      if (outcome.ok) {
        res.json({ success: true, activeId: outcome.activeId });
      } else {
        res.status(outcome.status).json({ error: outcome.error });
      }
    },
  );

  router.get("/v1/auth/accounts", async (req: Request, res: Response) => {
    if (!multiAccountEnabled()) {
      res
        .status(404)
        .json({ error: "Multi-account is disabled on this server" });
      return;
    }
    try {
      const accounts = await listKnownAccounts(hooks);
      const activeId = await currentActiveId(hooks);
      // Live quota per account rides along (null when no tracker yet —
      // single-completion boots or disabled feature).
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
  });

  router.post(
    "/v1/auth/accounts/:id/activate",
    async (req: Request, res: Response) => {
      if (!multiAccountEnabled()) {
        res
          .status(404)
          .json({ error: "Multi-account is disabled on this server" });
        return;
      }
      const id = String(req.params.id ?? "");
      const outcome = await activateAccount(id, hooks, "POST /v1");
      if (outcome.ok) {
        res.json({ success: true, activeId: id });
      } else {
        res
          .status(outcome.status)
          .json({ error: { message: outcome.error, type: "server_error" } });
      }
    },
  );

  router.post(
    "/v1/auth/accounts/:id/rename",
    async (req: Request, res: Response) => {
      if (!multiAccountEnabled()) {
        res
          .status(404)
          .json({ error: "Multi-account is disabled on this server" });
        return;
      }
      const id = String(req.params.id ?? "");
      const label = typeof req.body?.label === "string" ? req.body.label : "";
      if (!hooks.onAccountRenamed) {
        res.status(500).json({
          error: {
            message: "Account rename is not wired on this server",
            type: "server_error",
          },
        });
        return;
      }
      try {
        const finalLabel = await hooks.onAccountRenamed(id, label);
        res.json({ success: true, id, label: finalLabel });
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Account rename failed";
        logger.error({ error, accountId: id }, "Account rename failed");
        res
          .status(400)
          .json({ error: { message, type: "invalid_request_error" } });
      }
    },
  );

  router.post(
    "/v1/auth/accounts/:id/reorder",
    async (req: Request, res: Response) => {
      if (!multiAccountEnabled()) {
        res
          .status(404)
          .json({ error: "Multi-account is disabled on this server" });
        return;
      }
      const id = String(req.params.id ?? "");
      const delta =
        req.body?.delta === -1 || req.body?.delta === "-1"
          ? -1
          : req.body?.delta === 1 || req.body?.delta === "1"
            ? 1
            : 0;
      if (delta === 0) {
        res.status(400).json({
          error: {
            message: "delta must be -1 or 1",
            type: "invalid_request_error",
          },
        });
        return;
      }
      if (!hooks.onAccountReordered) {
        res.status(500).json({
          error: {
            message: "Account reorder is not wired on this server",
            type: "server_error",
          },
        });
        return;
      }
      try {
        await hooks.onAccountReordered(id, delta);
        res.json({ success: true, id, delta });
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Account reorder failed";
        logger.error({ error, accountId: id }, "Account reorder failed");
        res
          .status(400)
          .json({ error: { message, type: "invalid_request_error" } });
      }
    },
  );

  /**
   * POST /v1/auth/logout
   *
   * Revokes the current session on Proton's servers and deletes the local token cache.
   *
   * Response:
   * - 200: Logout successful
   * - 500: Logout failed
   */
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

      // Perform logout (stops refresh timer, revokes session, deletes tokens)
      await deps.authManager.logout();

      logger.info("Logout via API successful");

      // Schedule graceful shutdown after response is fully sent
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

  /**
   * POST /v1/auth/refresh
   *
   * Manually triggers a token refresh.
   *
   * Response:
   * - 200: Refresh successful
   * - 500: Refresh failed
   */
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

  /**
   * GET /v1/auth/status
   *
   * Returns current authentication status.
   *
   * Response:
   * - 200: Status object
   */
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

  return router;
}
