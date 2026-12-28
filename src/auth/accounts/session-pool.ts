/**
 * Lazy pool of per-account completion sessions for per-tier routing
 * (auth.multiAccount.routing: "bucket").
 *
 * The booted session (Application's LumoClient) stays the home account's
 * client. When a bucket pointer names a DIFFERENT account, the pool
 * builds a second authenticated client from that account's stored
 * tokens — the same plumbing probeVaultAccount proves works concurrently
 * (401 self-heal, rotated tokens persisted back).
 *
 * Account routing never instantiates the pool: every request rides the
 * booted client (classic single-active behavior).
 *
 * Attribution invariant: each pooled client freezes its account id at
 * construction — quota observations credit the account whose vault the
 * request ran on, exactly like the booted client (index.ts precedent).
 */

import { logger } from "../../app/logger.js";
import type { AccountStore } from "./store.js";
import { LumoClient } from "../../lumo-client/index.js";
import type { ProtonApi } from "../../lumo-client/types.js";
import type { StoredTokens } from "../types.js";
import type { QuotaBucketName, SessionApi } from "./plans.js";
import { boxBurnBuckets } from "./burn-ledger.js";

interface PooledSession {
  accountId: string;
  client: LumoClient;
}

/** Callbacks the pool needs from Application (cannot import it: cycle). */
export interface SessionPoolDeps {
  store: AccountStore;
  /** Builds an authenticated SessionApi with 401 self-heal for stored
   * tokens; persisting rotated pairs back into the vault. The account id
   * lets the heal re-read the vault's freshest pair before refreshing. */
  sessionApiFor: (
    tokens: StoredTokens,
    onStaleCredentials?: (fresh: StoredTokens) => Promise<void>,
    accountId?: string,
  ) => Promise<SessionApi>;
  /** Quota sensors wired per pooled client (observe/depleted under the
   * FROZEN account id — the pool passes its own frozen id, never the
   * ambient active one). */
  observeQuota: (
    accountId: string,
    limits: Record<string, number | null>,
  ) => void;
  markDepletedWithLocks: (accountId: string, bucket: string) => void;
  /** Exact box burn: one completion this pooled client sent. */
  recordBoxBurn: (
    accountId: string,
    buckets: QuotaBucketName[],
    options?: { count?: number },
  ) => void;
  probeAccountQuota: (
    accountId: string,
  ) => Promise<Record<string, number | null> | null>;
  /** Canonical rotated-token persistence (Application seam): merge over
   * the freshest vault state, keep the newest refresh token. */
  persistFreshVault: (
    accountId: string,
    fresh: StoredTokens,
    tokens: StoredTokens,
  ) => Promise<void>;
}

export class AccountSessionPool {
  private entries = new Map<string, PooledSession>();

  constructor(private deps: SessionPoolDeps) {}

  /** Client bound to the given account, built lazily from its vault.
   * Null when the vault is unreadable — callers fall back to the
   * booted client or render exhaustion. */
  async clientFor(accountId: string): Promise<LumoClient | null> {
    const existing = this.entries.get(accountId);
    if (existing) return existing.client;

    const tokens = await this.deps.store.readVaultFor(accountId);
    if (!tokens) {
      logger.warn({ accountId }, "Pooled session: vault unreadable");
      return null;
    }
    const persistFresh = (fresh: StoredTokens): Promise<void> =>
      this.deps.persistFreshVault(accountId, fresh, tokens);
    const api = await this.deps.sessionApiFor(tokens, persistFresh, accountId);
    // Frozen at construction: crediting usage to whatever account
    // happens to be active at observation time would corrupt ledgers.
    const frozenAccountId = accountId;
    const client = new LumoClient(api as unknown as ProtonApi, {
      onUsage: (usage) => {
        this.deps.recordBoxBurn(frozenAccountId, boxBurnBuckets(usage));
        if (!usage.remaining_limits) return;
        this.deps.observeQuota(frozenAccountId, usage.remaining_limits);
      },
      onQuotaExhausted: (bucket) => {
        this.deps.markDepletedWithLocks(frozenAccountId, bucket);
        logger.warn(
          { accountId: frozenAccountId, bucket },
          "Quota exhausted on a pooled serving account",
        );
      },
      quotaProbe: () => this.deps.probeAccountQuota(frozenAccountId),
    });
    this.entries.set(accountId, { accountId, client });
    logger.info({ accountId }, "Pooled serving session built");
    return client;
  }

  /** Drop one account's pooled session (account removed / pointer moved
   * away). In-flight streams keep their transport — same semantics as
   * the booted client on a whole-account swap. */
  evict(accountId: string): void {
    this.entries.delete(accountId);
  }

  clear(): void {
    this.entries.clear();
  }
}
