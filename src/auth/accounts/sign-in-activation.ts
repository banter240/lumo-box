/**
 * Whether a completed sign-in becomes the active account.
 *
 * A login only takes over the active session when there is nothing to
 * keep serving: no live session (fresh install, signed-out re-login) or
 * no active account yet. A login that re-authenticates the account that
 * is already active keeps it active. Every other login (a new account,
 * or a re-login of a different stored slot) is stored and joins the
 * roster passively; the active account keeps serving until the user
 * switches on the board.
 */
export function shouldActivateOnSignIn(input: {
  liveSession: boolean;
  activeId: string | null | undefined;
  accountId: string;
}): boolean {
  const { liveSession, activeId, accountId } = input;
  if (!liveSession) return true;
  if (!activeId) return true;
  return activeId === accountId;
}
