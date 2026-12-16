/**
 * Multi-account store exports
 */

export {
  AccountStore,
  MaxAccountsError,
  accountIdFromTokens,
  sanitizeAccountId,
  defaultLabelFor,
  accountStorePaths,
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
export { decideFailover, type FailoverDecision } from "./failover.js";
export {
  setAccountSwitchBroadcaster,
  broadcastAccountSwitched,
  type AccountSwitchBroadcaster,
} from "./broadcast.js";
