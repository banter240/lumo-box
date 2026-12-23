/**
 * Multi-account switch listener for the proxied web app.
 *
 * The server broadcasts box:account_switched {accountId} whenever the
 * active account slot changes (via /auth, the nav-rail switcher, or
 * quota failover). The app still holds the OLD account's session
 * (ps-* slots, llid, cookies), so this listener clears app-origin
 * storage and re-signs the tab in against the new server session
 * (/webapp-signin/auto mints the fork from the ACTIVE account).
 *
 * Guard rails (mirroring signin-banner.ts):
 * - throttled to one switch per SWITCH_THROTTLE_MS per tab: a failed
 *   fork redemption must not loop clear -> auto -> clear forever;
 * - skipped on /login (the app may be mid-redemption; navigating
 *   would abort it);
 * - best-effort: the listener only runs where the bridge transport
 *   (window.__TAURI__) exists, i.e. injected lumo pages.
 */

import { EVT_ACCOUNT_SWITCHED } from "./bridge-constants.js";
import { onLoginPath, throttled } from "./session-guard.js";

(function () {
  "use strict";

  const SWITCH_THROTTLE_MS = 60_000;
  const switchThrottle = throttled("box-acct-switch-at", SWITCH_THROTTLE_MS);

  if (typeof window === "undefined") return;
  if (window.top !== window) return;
  const tauri = window.__TAURI__;
  if (!tauri?.event?.listen) return;

  /** Best-effort cookie expiry: app sessions ride HttpOnly cookies we
   * cannot read, but expiring everything we CAN see is still a net win
   * (some slots ride readable cookies depending on upstream policy). */
  function expireCookies(): void {
    try {
      for (const cookie of document.cookie.split(";")) {
        const name = cookie.split("=")[0]?.trim();
        if (!name) continue;
        document.cookie = `${name}=;expires=Thu, 01 Jan 1970 00:00:00 GMT;path=/`;
        document.cookie = `${name}=;expires=Thu, 01 Jan 1970 00:00:00 GMT`;
      }
    } catch {
      /* opaque origins: nothing to do */
    }
  }

  function clearAppStorage(): void {
    try {
      localStorage.clear();
    } catch {}
    try {
      sessionStorage.clear();
    } catch {}
    try {
      // IndexedDB holds the app's local caches; sweep every database.
      void indexedDB
        .databases()
        .then((dbs) => {
          for (const db of dbs) {
            if (db.name) indexedDB.deleteDatabase(db.name);
          }
        })
        .catch(() => {});
    } catch {}
    expireCookies();
  }

  void tauri.event
    .listen(EVT_ACCOUNT_SWITCHED, (event: { payload?: unknown }) => {
      if (onLoginPath()) return;
      if (switchThrottle.throttled()) return;
      switchThrottle.mark();
      // Server-mediated reset FIRST: HttpOnly session cookies (the app's
      // Proton slots) are unreachable from JS, so clearAppStorage() alone
      // leaves a stale session that hijacks the next redemption. The
      // endpoint wipes cookies server-side + Clear-Site-Data, then bounces
      // to /webapp-signin/auto. The local clear below sweeps anything
      // the redirect leaves behind.
      window.location.href = "/webapp-signin/switch-reset";
    })
    .catch(() => {
      /* transport gone (webapp disabled mid-flight): nothing to do */
    });
})();
