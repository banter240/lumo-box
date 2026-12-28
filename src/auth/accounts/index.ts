export {
  AccountStore,
  MaxAccountsError,
  accountIdFromTokens,
  sanitizeAccountId,
  defaultLabelFor,
  chooseBootAccountId,
  accountStorePaths,
  DEAD_VAULT_TRIP_THRESHOLD,
  DEAD_VAULT_COOLDOWN_MS,
  isBreakerTripped,
  isBreakerCooldownElapsed,
  isHalfOpenRetryInFlight,
  isDeadAccount,
  aliveAccounts,
  deadAccountError,
} from "./store.js";
export type { AccountStorePaths, SaveAccountResult } from "./store.js";
export {
  readManifest,
  writeManifest,
  emptyManifest,
  MANIFEST_VERSION,
  type AccountMeta,
  type AccountsManifest,
} from "./manifest.js";
export { resolveBootSession, type BootSession } from "./boot.js";
export { shouldActivateOnSignIn } from "./sign-in-activation.js";
export { decideFailover, type FailoverDecision } from "./failover.js";
export {
  setAccountSwitchBroadcaster,
  broadcastAccountSwitched,
  type AccountSwitchBroadcaster,
} from "./broadcast.js";
