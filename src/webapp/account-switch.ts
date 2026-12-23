/**
 * Keeps a proxied webapp tab signed in as the box's active account.
 *
 * When the app's session UserID differs from the active account's, the tab
 * resumes the app's stored slot for that account if one exists (`llid` +
 * `/u/<n>/`, no re-login), otherwise goes through `/webapp-signin/switch-reset`
 * (wipes cookies/storage, re-signs via `/webapp-signin/auto`).
 *
 * Triggers: the `box:account_switched` broadcast and load/focus/visibility/poll
 * (covers a page opened after the switch, where the broadcast is gone).
 * Switches are throttled per target id via `window.name`, which survives the
 * reset's Clear-Site-Data, so a failing switch cannot loop.
 */

import { EVT_ACCOUNT_SWITCHED } from "./bridge-constants.js";
import {
  findSessionSlot,
  isSigninPath,
  reconcileTarget,
} from "./account-reconcile.js";

(function () {
  "use strict";

  const SWITCH_THROTTLE_MS = 60_000;
  const POLL_MS = 30_000;

  if (typeof window === "undefined" || window.top !== window) return;
  const tauri = window.__TAURI__;
  if (!tauri?.event?.listen) return;

  function onSigninPath(): boolean {
    return isSigninPath(window.location.pathname);
  }

  function windowNameThrottled(id: string): boolean {
    try {
      const m = /^box-sw:([^:]*):(\d+)$/.exec(window.name || "");
      return !!m && m[1] === id && Date.now() - Number(m[2]) < SWITCH_THROTTLE_MS;
    } catch {
      return false;
    }
  }

  function markWindowName(id: string): void {
    try {
      window.name = `box-sw:${id}:${Date.now()}`;
    } catch {
      /* ignore */
    }
  }

  function resumeStoredSlot(protonUserId: string): boolean {
    try {
      const slot = findSessionSlot(
        (k) => localStorage.getItem(k),
        Object.keys(localStorage),
        protonUserId,
      );
      if (slot === null) return false;
      localStorage.setItem("llid", String(slot));
      window.location.href = `/u/${slot}/`;
      return true;
    } catch {
      return false;
    }
  }

  function appUserId(): string | null {
    try {
      return window.__lumoAccountIdentity?.resolve?.().userId ?? null;
    } catch {
      return null;
    }
  }

  let checking = false;

  async function reconcile(): Promise<void> {
    if (checking || onSigninPath()) return;
    checking = true;
    try {
      const invoke = window.__TAURI_INTERNALS__?.invoke;
      if (!invoke) return;
      const list = await invoke<{
        accounts?: {
          id: string;
          isActive: boolean;
          protonUserId?: string;
        }[];
      }>("get_account_list");
      const target = reconcileTarget({
        appUserId: appUserId(),
        accounts: list?.accounts,
        pathname: window.location.pathname,
        throttled: windowNameThrottled,
      });
      if (!target) return;
      markWindowName(target.id);
      if (target.protonUserId && resumeStoredSlot(target.protonUserId)) return;
      window.location.href = "/webapp-signin/switch-reset";
    } catch {
      /* bridge unreachable: retried on the next tick */
    } finally {
      checking = false;
    }
  }

  void tauri.event
    .listen(EVT_ACCOUNT_SWITCHED, () => void reconcile())
    .catch(() => {});

  void reconcile();
  setInterval(() => void reconcile(), POLL_MS);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void reconcile();
  });
  window.addEventListener("focus", () => void reconcile());
})();
