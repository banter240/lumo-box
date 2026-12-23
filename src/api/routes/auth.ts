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
import {
  getMultiAccountConfig,
  getWebappConfig,
} from "../../app/config.js";
import {
  renderAccountBoard,
  boardMiniBars,
  boardBucketBar,
  boardChecked,
  accountErrorState,
  ACCOUNT_BOARD_CSS,
  ACCOUNT_BOARD_BIND,
  type BoardSnapshot,
} from "./auth-board.js";
import { APP, PORTS } from "../../app/const.js";
import {
  broadcastAccountSwitched,
  aliveAccounts,
  isDeadAccount,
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
  /** Effective serving map (bucket routing: resolved pointers; account
   * routing: active on every bucket) — one hook so the board, the gallery
   * and the stats page cannot disagree. */
  serving?: () => Promise<{
    serving: Record<string, string | null>;
    activeId: string | null;
  }>;
}


/** The Proton sign-in card + its binding script. */
/** Loose variant of the tracker's snapshot view for the /auth hooks:
 * string-keyed buckets (partial fixture maps stay assignable), per-bucket
 * shape pinned to the SSOT view. */
export interface QuotaSnapLoose {
  checkedAt?: number;
  checkError?: string | null;
  buckets: Partial<Record<string, TrackerBucketView>>;
}

type QuotaSnap = QuotaSnapLoose;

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
  serving?: Record<string, string | null> | null;
}): string {
  const multi = safeConfig(() => getMultiAccountConfig(), null);
  const routing = multi?.routing ?? "account";
  const board = state.accounts?.length
    ? `<span hidden data-page-active="${escapeHtml(state.activeId ?? "")}"></span>` +
      `<span hidden data-page-serving="${escapeHtml(JSON.stringify(state.serving ?? {}))}"></span>` +
      renderAccountBoard({
        accounts: state.accounts,
        activeId: state.activeId ?? null,
        maxAccounts: state.maxAccounts ?? 0,
        singleMode: state.singleMode ?? false,
        showAddForm: state.showAddForm ?? false,
        quota: state.quota ?? null,
        serving: state.serving ?? null,
        routing,
      }) +
      `<script>${ACCOUNT_BOARD_BIND}</script>`
    : `<button type="button" class="secondary" id="logout" style="margin-top:0.5rem">Log out</button>`;
  const inner = state.loggedIn
    ? board +
      (state.showAddForm
        ? signInCard(state.sessionNotice, true) + `<script>${SIGNIN_BIND}</script>`
        : "")
    : signInCard(state.sessionNotice) + `<script>${SIGNIN_BIND}</script>`;
  return htmlPage({
    title: "Account · lumo-box",
    body: inner,
    extraCss: ACCOUNT_BOARD_CSS,
    wide: true,
    page: "auth",
    version: VERSION,
    localUi: state.localUi,
  });
}


/** The Proton sign-in card + its binding script. Rendered standalone on the
 * logged-out page and (via /auth?add=1) below the account board to add
 * another account — the flow and endpoints are identical either way. */
function signInCard(sessionNotice?: string, closable = false): string {
  return `<div class="card"${closable ? ` id="signInCard"` : ""}>
  ${closable ? `<button type="button" class="signin-close" id="signInClose" title="Close" aria-label="Close add account"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>` : ""}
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
      <p><strong>QR code sign-in must be enabled</strong> on the account — the sign-in link only works then. Open <a href="https://account.proton.me/recovery/qr-code" target="_blank" rel="noopener noreferrer"><strong>account.proton.me/recovery/qr-code</strong></a>, pick the account, then scan the QR code with the Proton app under <em>Recovery → QR code sign-in</em>. Then tap “New link” here.</p>
    </div>
  </details>
  </div>`;
}

const SIGNIN_BIND = `
    (function(){
    const msg = document.getElementById('msg');
    const fail = document.getElementById('fail');
    const signInBtn = document.getElementById('signInBtn');
    const signInClose = document.getElementById('signInClose');
    if (signInClose) signInClose.addEventListener('click', () => { location.href = location.pathname; });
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
    const known = accounts.some((a) => a.id === id && !isDeadAccount(a));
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

  router.get("/auth", (req, res) => handleAuthPage(req, res));
  router.get("/account", (req, res) => handleAuthPage(req, res));

  const handleAuthPage = async (
    req: Request,
    res: Response,
  ): Promise<void> => {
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
      // Relogin of a dead account reuses the add form: signing in again with
      // the same account upserts its slot (tokens + breaker reset, label and
      // floors kept), so the roster is not full for this flow.
      const reloginRequested = req.query.relogin === "1";
      const rosterFull =
        multiAccount.maxAccounts > 0 &&
        (accountsBlock?.accounts.length ?? 0) >= multiAccount.maxAccounts;
      const servingState = hooks.serving
        ? await hooks.serving().catch(() => null)
        : null;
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
                ...(servingState ? { serving: servingState.serving } : {}),
                ...((addRequested && !rosterFull) || reloginRequested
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
  };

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
      const target = (await listKnownAccounts(hooks)).find((a) => a.id === id);
      if (!target || isDeadAccount(target)) {
        fail(404, `Unknown account: ${id}`);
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
    const accounts = aliveAccounts(await listKnownAccounts(hooks));
    const activeId = await currentActiveId(hooks);
    const snapOf = (id: string) =>
      hooks.accountQuota ? hooks.accountQuota(id) : null;
    const servingState = hooks.serving
      ? await hooks.serving().catch(() => null)
      : null;
    res.json({
      activeId,
      serving: servingState?.serving ?? null,
      accounts: accounts.map((a) => ({
        id: a.id,
        q: boardMiniBars(snapOf(a.id)),
        b: QUOTA_BUCKETS.map((bucket) => boardBucketBar(snapOf(a.id), bucket)),
        chk: boardChecked(snapOf(a.id)),
        err: accountErrorState(a, snapOf(a.id)),
      })),
    });
  });

  // ── Usage page (quota + reservation floors) ──────────────────────

  // Usage merged into the account roster on /auth (single surface: quota
  // bars, floors, failover toggle per account). Old links redirect.
  router.get("/usage", (req: Request, res: Response) => {
    res.redirect("/account");
  });

  return router;
}
