/**
 * Shared webapp session-guard primitives.
 *
 * Injected scripts that react to session changes (sign-in healing,
 * account switching) share three concerns: never navigate while the
 * app is redeeming a fork on /login, throttle a re-navigation so a
 * failed redemption cannot loop forever, and remember the throttle
 * across reloads via sessionStorage (with an in-memory fallback for
 * private mode where storage throws).
 */

export const LOGIN_PATH_PREFIX = "/login";

/** True when the app may be redeeming a sign-in fork right now;
 * navigating away would abort it. */
export function onLoginPath(): boolean {
  return window.location.pathname.startsWith(LOGIN_PATH_PREFIX);
}

export interface Throttle {
  /** True when the last mark() is younger than the window. */
  throttled(): boolean;
  /** Record a navigation timestamp (storage + memory fallback). */
  mark(): void;
}

/** Throttle keyed by a sessionStorage timestamp, in ms. */
export function throttled(key: string, ms: number): Throttle {
  let memAt = 0;
  return {
    throttled() {
      if (Date.now() - memAt < ms) return true;
      try {
        const at = Number(sessionStorage.getItem(key));
        return Number.isFinite(at) && Date.now() - at < ms;
      } catch {
        return false;
      }
    },
    mark() {
      memAt = Date.now();
      try {
        sessionStorage.setItem(key, String(memAt));
      } catch {
        /* private mode: the in-memory closure above still throttles */
      }
    },
  };
}
