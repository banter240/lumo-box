# Multi-Account Design

> Status: SPEC (implementation target) · Owner: lumo-box · 2026-12-14

Goal: keep several Proton accounts logged in at once, each with its own
encrypted vault, and switch the ACTIVE account without a logout/login
round-trip through account.proton.me. Server (container) and proxied web
app must stay on the same active account at all times.

Primary use case: quota exhaustion on Visionary account 1 → switch to
account 2 (manually or automatically) without spamming Proton's login
page with fresh sessions.

## Configuration

New `auth.multiAccount` block (defaults in `config.defaults.yaml`):

```yaml
auth:
  multiAccount:
    enabled: false # false = legacy single-vault behavior (byte-identical paths)
    maxAccounts: 3 # hard cap INCLUDING the active account; sign-in is refused beyond it
    failoverOnQuota: false # opt-in: auto-activate the next stored account when upstream says quota exhausted
    refreshInactive: true # background token refresh for ALL stored accounts (rotating refresh tokens die otherwise)
```

- `enabled: false` MUST bypass every new code path. No manifest read,
  no directory layout, existing `sessions/vault.enc` keeps working.
- `maxAccounts: 0` = unlimited (internal convenience; config copy
  documents ≥1).
- Zod schema `multiAccountConfigSchema` in `src/app/config.ts`, folded
  into `authConfigSchema` as optional object with defaults. Config editor
  copy (`config-editor-copy.ts`) gets descriptions like other expert
  fields.

## Storage layout (enabled: true)

```
<sessions dir>/
  accounts.json            # manifest: { version: 1, activeId, accounts: [{id, label, userId, method, createdAt, lastRefreshAt}] }
  accounts/
    <accountId>/vault.enc  # StoredTokens, same AES-256-GCM format, SAME vault key
```

- `accountId` = `userKeys[0].ID` (stable across sessions) with uid as
  fallback. Same account logging in again UPDATES the slot (rotation of
  that account's tokens), never duplicates.
- Manifest is plaintext JSON (contains NO secrets — ids and labels only).
- Vault key (`key-provider.ts`) stays GLOBAL — encryption protects at
  rest, account separation is done by directory + manifest.

### Migration (one-time, on first access with enabled: true)

1. If `sessions/accounts.json` missing AND legacy `sessions/vault.enc`
   exists: read legacy vault, derive accountId, move (not copy) the file
   to `sessions/accounts/<id>/vault.enc`, write manifest with
   `activeId = <id>`, delete legacy path.
2. Migration must be idempotent and crash-safe (write manifest LAST;
   the moved vault is the source of truth in the window before it).

## Core module: `src/auth/accounts/`

- `manifest.ts` — read/write `accounts.json` (atomic tmp+rename), typed.
- `store.ts` — `AccountStore` façade:
  - `list(): AccountMeta[]` (id, label, active flag)
  - `saveAccount(tokens: StoredTokens): { id, isNew }` — upsert by id,
    respects `maxAccounts` (throws typed `MaxAccountsError` when full
    and the account is new)
  - `deleteAccount(id)` — deletes slot + manifest entry
  - `activate(id)` — sets `activeId`
  - `activeVaultPath(): string | null`
  - `switchAndLoad(id)` helper used by Application
- Everything goes through `configuredVault()` for the key config;
  per-account vaultPath is `resolveDataPath(<accounts dir>/<id>/vault.enc)`.

### Changed core flows

- `desktop-login.ts forkTokens()` and `rclone/authenticate.ts`: on
  `multiAccount.enabled` write via `AccountStore.saveAccount` instead of
  plain `writeVault`. After key fetch the account id is known
  (`userKeys[0].ID ?? uid`).
- `providers/provider.ts AuthProvider.create()`: accept an explicit
  `vaultPath` (or accept tokens + config), no longer hard-wired to
  `configuredVault().vaultPath` when multiAccount is on.
- `app/index.ts Application`:
  - `vaultExists()` / boot: active vault from `AccountStore`.
  - `applyVaultAuth(accountId?)` — existing mechanism, extended to pick
    the account's vault.
  - Background refresh loop (only when `refreshInactive`): simple
    interval (reuse `intervalHours`) iterating non-active accounts with
    `refreshWithRefreshToken`, writing back through `AccountStore`.
    Failures are logged, never delete an inactive account's vault
    (inactivity ≠ session death; deletion only on explicit user action).
  - In-memory refresh state (`AuthManager`) stays per active account.

## HTTP surface

### /auth page (HTML)

When signed in (both modes — the board is the same, single-account holds a
roster of one):

- Account board: each row shows label (email-ish derived label or
  `Account <short id>`), active pill, "Use" button, detail row with
  "Log out" button (confirm). "+" → starts the normal Proton sign-in
  (add-account). Disabled with tooltip when `maxAccounts` reached.
- Switch: `POST /auth/accounts/<id>/activate` (no API key, like /auth)
  → activate + `app.applyVaultAuth(id)` + bridge broadcast. Page
  reloads.
- Log out: `POST /auth/accounts/<id>/logout` (`/remove` stays as an
  alias) → logout semantics of the
  user's choice ("klassisch löschen"): revoke remote session, delete
  vault slot + manifest entry. If it was active: activate next stored
  account if any, else show the login form (current behavior).
  Confirmation via JS confirm().

### /v1 API (API key required, machine clients / OpenCode / HA)

- `GET  /v1/auth/accounts` — list
- `POST /v1/auth/accounts/<id>/activate` — switch (idempotent)
- Quota failover (`failoverOnQuota`): in chat-completions and responses
  routes, when the emitter produced the quota-exhausted terminal state
  (`FINISH_STATE_LIMIT_REACHED` / `QUOTA_EXHAUSTED_MESSAGE`) AND another
  account is stored AND enabled in config: activate next account
  (round-robin from current), broadcast, then transparently retry the
  request ONCE on the new session. If the retry also hits quota, do not
  chain — surface the quota error as today. Metric counter
  `lumo_account_failovers_total` (labels: from,to).

## Webapp synchronization

Invariant: active account of the box == logged-in account of the
proxied web app.

1. **Server → app**: bridge event `box:account_switched` {accountId}.
   New inject module (webapp/account-switch.ts, injected like
   settings-tab): clears app-origin storage
   (localStorage/sessionStorage/IndexedDB + best-effort cookie expiry),
   then navigates to `/webapp-signin/auto`, which mints the fork from
   the NEW active server session (mechanism exists).
2. **App → server**: nav-rail injection gains an account switcher
   (label + dropdown of accounts via `get_account_list` bridge command);
   switching invokes the same activate endpoint through a new bridge
   command `set_active_account {accountId}` (currently a no-op stub —
   implement it), which triggers the same activate+broadcast path, so
   the initiating tab and all others converge.
3. **Guard rails**: throttled exactly like signin-banner heal
   (60s window) to avoid redemption loops; skip clearing while the app
   is on `/login` (mid-redemption).
4. `is_account_signed_in` and the fork harvest
   (`observeForkRedemption`) must route through `AccountStore` so a
   webapp login ALSO lands in the correct slot (webapp on another
   account than the box must never overwrite the active vault blindly —
   if the harvested account differs from active, save to ITS slot and
   leave activeId alone, but broadcast a notice).

## Skill cache isolation

`lumo-bridge.ts skillAccount()` currently returns the constant
`"vault"`. With multiAccount: return the active account id (or
`"legacy"` when disabled) so plaintext skill bundles never cross
account boundaries. Skill runtime in `server.ts` follows via
`accountFor(deps)` — extend its account derivation the same way.

## Logout semantics (user decision: klassisch löschen)

- `POST /auth/logout` and `POST /v1/auth/logout` operate on the ACTIVE
  account: revoke + delete slot. With other accounts stored, the box
  activates the next one (stay-running philosophy of /auth/logout);
  `/v1/auth/logout` keeps its exit-process behavior.
- Removing a NON-active account does not disturb the session.

## Failure & edge behavior

- Dead refresh token on an INACTIVE account: mark
  `lastRefreshFailure` in manifest metadata, surface in `/auth` list
  ("needs re-login"), never delete data.
- Race: two sign-ins harvesting simultaneously — AccountStore serializes
  writes via a simple in-module promise chain.
- `webapp.enabled: false`: account switching still works (server-only);
  the broadcast is a no-op.
- All new UI strings English, style consistent with existing pages.

## Testing

Unit tests (`tests/unit/`):

- manifest read/write/atomic, migration (legacy vault → slot), upsert
  dedupe, maxAccounts refusal
- config schema: defaults, `enabled:false` leaves every code path
  legacy
- failover decision function (pure): quota signal + accounts + config →
  next account or null
  Integration-style tests mirroring existing patterns for the activate
  endpoint are a plus but not required in tranche 1.

## Docs

Update `docs/authentication.md` (Multi-Account section), README feature
bullet, `config.defaults.yaml` comments.
