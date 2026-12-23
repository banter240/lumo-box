/**
 * Multi-account broadcast hook.
 *
 * The bridge's SSE broadcast is owned by the Bridge instance inside
 * createLumoBridgeRouter; auth routes and quota failover live elsewhere
 * and need to tell every connected webapp tab that the active account
 * changed. Same module-hook pattern as webapp-signin's setAppSignOutHook:
 * server.ts wires the real broadcaster at mount time, tests stay free of
 * any bridge. No-op when unset (webapp.disabled mounts nothing).
 */

export type AccountSwitchBroadcaster = (accountId: string) => void;

let broadcaster: AccountSwitchBroadcaster | undefined;

export function setAccountSwitchBroadcaster(
  fn: AccountSwitchBroadcaster | undefined,
): void {
  broadcaster = fn;
}

export function broadcastAccountSwitched(accountId: string): void {
  try {
    broadcaster?.(accountId);
  } catch (error) {
    // Broadcast must never take down the caller (activation already
    // succeeded at this point). Keep the broadcaster wired: one dead
    // SSE client must not silence every later switch.
    void error;
  }
}
