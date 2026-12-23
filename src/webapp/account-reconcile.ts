/**
 * Pure decision logic for "the tab's app session is on a different account
 * than the box's active slot". Lives apart from the injected listener so
 * the rules stay unit-testable without a DOM.
 *
 * Identity is Proton UserID (`User.ID`, stored by the app as `ps-N.UserID`),
 * not the manifest's PGP key id (`userKeys[0].ID`).
 */

import { LOGIN_PATH_PREFIX } from "./session-guard.js";

export type AccountEntry = {
  id: string;
  isActive: boolean;
  protonUserId?: string;
};

/** Paths where navigating away would abort an in-flight sign-in. */
export function isSigninPath(pathname: string): boolean {
  return (
    pathname.startsWith(LOGIN_PATH_PREFIX) ||
    pathname.startsWith("/webapp-signin")
  );
}

export interface ReconcileInput {
  /** Proton UserID the app is signed in as, or null when guest. */
  appUserId: string | null;
  accounts: AccountEntry[] | undefined | null;
  pathname: string;
  throttled: (id: string) => boolean;
}

/** The active account to switch to, or null to do nothing. */
export function reconcileTarget(
  input: ReconcileInput,
): AccountEntry | null {
  const { appUserId, accounts, pathname, throttled } = input;
  if (isSigninPath(pathname) || !appUserId) return null;
  const active = accounts?.find((a) => a && a.isActive) ?? null;
  if (!active?.protonUserId || active.protonUserId === appUserId) return null;
  if (throttled(active.id)) return null;
  return active;
}

/**
 * The app's persisted session slot (`ps-<n>`) for a Proton UserID, or null.
 * Present means `llid` + `/u/<n>/` resumes it without a fork redemption.
 */
export function findSessionSlot(
  getItem: (key: string) => string | null,
  keys: string[],
  protonUserId: string,
): number | null {
  for (const key of keys) {
    const m = /^ps-(\d+)$/.exec(key);
    const raw = m ? getItem(key) : null;
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as { UserID?: unknown };
      if (parsed?.UserID === protonUserId) return Number(m![1]);
    } catch {
      /* unparsable slot: ignore */
    }
  }
  return null;
}
