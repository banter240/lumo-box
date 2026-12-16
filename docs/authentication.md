# Authentication

Authenticating to Proton is not straightforward: different flows depending on user settings (2FA, hardware keys), CAPTCHA challenges, and auth tokens not having the necessary scopes. The good news is you only have to log in once; after that, secrets are securely saved in an encrypted vault and tokens are refreshed automatically.

## Security

**Passwords are never logged or stored.** They are used only during the authentication handshake and immediately discarded.

**Tokens are encrypted at rest.** All authentication data (access tokens, refresh tokens, key passwords) is stored in an AES-256-GCM encrypted vault (`sessions/vault.enc`). The encryption key is stored separately in your OS keychain (Linux: Secret Service/GNOME Keyring, macOS: Keychain, Windows: Credential Manager) or in a Docker secret file for headless environments. If there is no keychain and `auth.vault.keyFilePath` is missing, the first `/auth` login writes a 32-byte file there (mode 0600). Docker Compose still expects `secrets/lumo-vault-key` on the host because it mounts that path.

## Quick Start

```bash
lumo_box auth
# Opens /auth. Use Start Proton sign-in (any device).
# Fallback: lumo_box auth rclone
```

After successful authentication, `config.yaml` is updated with your selected method.

---

## Proton sign-in (`/auth`)

The `/auth` page starts a Proton desktop sign-in: lumo_box creates a session fork on Proton's API (trying `lumo.proton.me/api` with app `lumo`, then `mail.proton.me/api` with `proton-lumo`), shows the `account.proton.me/desktop/login` URL — open it on any device (phone is fine) and approve. While you wait, lumo_box polls the fork; on approval it decrypts the payload (AES-256-GCM) and writes the vault. The pending fork expires after **10 minutes** — just start over if it lapses.

Tokens from the mail endpoint are Drive-scoped: chat works, `lumo.proton.me` history does not, and lumo_box generates local sync keys if the Proton keys are missing. If sync keys ARE present (Lumo-scoped fork), conversations sync to `lumo.proton.me` under `conversations.enableSync: true`.

`GET /auth`, `POST /auth/sign-in/*`, and `POST /auth/logout` do not need an API key. After a successful sign-in the page shows **Lumo API Ready** and **lumo.proton.me** On / Off / Unavailable (capability × `conversations.enableSync`). Settings is `/config`. **Log out** signs out and leaves the server running so you can switch accounts.

### Limitations

- **Drive-scoped forks** (mail endpoint): no Proton chat history — threads on lumo.proton.me stay untouched
- **10-minute window**: approve on your device before the fork lapses

## Rclone

Use rclone to log in and copy the tokens from its config file. No conversation sync.

### Why Rclone?

- **No Go toolchain**: Just paste config from existing rclone setup
- **CAPTCHA bypass**: rclone handles CAPTCHA during `rclone config`
- **Full keyPassword**: rclone stores the derived mailbox password

### Setup

1. Install rclone
2. Add a "proton drive" remote named "lumo-box" as described here: https://rclone.org/protondrive/. If you hit a CAPTCHA, try logging in to Proton in any regular browser from the same IP first. See [rclone remote setup](https://rclone.org/remote_setup/) for extra ways to login into rclone.
3. Test if rclone succeeds: `rclone about lumo-box:`
4. Find your rclone config file: `~/.config/rclone/rclone.conf` (Linux/macOS) or `%APPDATA%\rclone\rclone.conf` (Windows)
5. Copy the tokens under lumo-box manually or `grep -A 6 "lumo-box" rclone.conf`
6. Run `lumo_box auth rclone`.
7. Paste your rclone config section when prompted.

> **Warning:** This method reuses tokens/keys that are stored insecurely by rclone. Use it as a fallback if the other two methods don't work. If you already use rclone for Proton Drive, add a separate remote for lumo-box, as lumo-box will refresh tokens and invalidate the ones used by rclone.

### Config Format

Paste the INI section from your rclone config:

```ini
[lumo-box]
type = protondrive
client_uid = abc123...
client_access_token = xyz789...
client_refresh_token = def456...
client_salted_key_pass = base64encodedKeyPassword==
```

### Limitations

- **No conversation sync**: Cannot fetch userKeys/masterKeys due to API scope restrictions
- **Manual paste**: Must paste config section each time (not auto-read from file)

### Troubleshooting

**"Remote is not a protondrive type"**

- Ensure you're pasting a protondrive section, not another remote type

**"Missing required fields"**

- Your rclone config may need refresh: `rclone config reconnect lumo-box:`

---

## Comparison

| Feature            | Proton sign-in                         | Rclone           |
| ------------------ | -------------------------------------- | ---------------- |
| Conversation sync  | Yes (when the fork carries Lumo scope) | No               |
| keyPassword        | Yes                                    | Yes              |
| Token refresh      | Automatic                              | Automatic        |
| 2FA support        | Any (your device)                      | Any (via rclone) |
| CAPTCHA handling   | Approve on your device                 | rclone handles   |
| Extra tools needed | None (web page)                        | rclone           |
| Setup complexity   | Low                                    | Low              |

### Conversation Sync

Conversation sync needs a session with Lumo API scope plus real Proton keys:

- **Proton sign-in**: when the fork carries Lumo scope (tries `lumo.proton.me/api` first)
- **Rclone**: no Lumo scope

---

## Token Refresh

All auth methods support automatic token refresh:

```yaml
auth:
  autoRefresh:
    enabled: true # Enable automatic refresh (default: true)
    intervalHours: 20 # Scheduled refresh interval (default: 20)
    onError: true # Refresh on 401 errors (default: true)
```

### How It Works

All methods store a `refreshToken` and use Proton's `/auth/refresh` endpoint:

- On a schedule (every `intervalHours`)
- On 401 errors (if `onError: true`)

If Proton rejects the refresh (401/403/422) or there is no refresh token, lumo_box **drops the session**: the vault is deleted, chat returns 503, `/health` shows `auth.available: false`, and `/auth` shows the login form with “Proton session expired… Log in again.” That is the re-login. Transient errors (network, 5xx) retry; three failures in a row also drop the session. When the refresh token is already dead, the remote revoke is deliberately skipped (nothing left to revoke) — the vault disappears without a call to Proton.

**Shared vault setups:** the atomic vault write follows symlinks, so a symlinked `sessions/vault.enc` (several instances sharing one login, slot-style setups) always lands on the link target and survives restarts.

Do not expect `/auth` to stay “signed in” with a dead refresh token. Log in on that page (or the Docker sidecar if Proton 2028 blocks the password form).

### Manual Refresh

- **CLI command**: `/refreshtokens`
- **API**: `POST /v1/auth/refresh` (needs the server API key, like the other `/v1/auth/*` routes. `/auth` and `/auth/*` do not.)

### Troubleshooting

When token refresh fails, make sure that:

- You don't reuse the same tokens (from rclone) across different machines.
- After a drop, `/auth` is the re-login. Chat clients should treat 401 `auth_required` / 503 the same way.

---

## Auth Status

Check current authentication status:

```bash
lumo_box auth status
```

Shows:

- Current auth method
- Token validity
- Conversation sync support status
- Any warnings

---

## Logout

**`/auth` page (or `POST /auth/logout`):** no API key. Revokes Proton, deletes the vault, and **keeps the server running** so you can log in as someone else.

**Chat `/logout`, or `POST /v1/auth/logout` (needs the server API key):** same revoke + delete, then **exits the process**. Docker `restart: unless-stopped` brings it back; a hand-started process you start again.

```bash
# Switch account — server stays up
curl -X POST http://localhost:3003/auth/logout

# API / chat — process exits
curl -X POST http://localhost:3003/v1/auth/logout \
  -H "Authorization: Bearer your-api-key"
```

---

## Multi-Account (optional, `auth.multiAccount.enabled`)

Several Proton accounts can be signed in at once; one is _active_ and serves every client. Off by default; with it off, everything behaves exactly as before.

Sign in at `/auth` as usual, then use **+ Add account** to sign in with the next account (the sign-in card opens right below the roster; the active session keeps running). The signed-in card lists every stored account with **Use** (make it active), **Rename** (cosmetic label — ids, vaults and the session never change) and **Remove** buttons; the list respects `auth.multiAccount.maxAccounts`.

Configuration (`config.yaml`):

```yaml
auth:
  multiAccount:
    enabled: true
    maxAccounts: 3
    failoverOnQuota: true # optional — off by default
    refreshInactive: true
```

- `maxAccounts`: hard cap including the active account.
- `failoverOnQuota`: **off by default** — opt in explicitly. When upstream answers quota-exhausted (`unavailable_limit_reached`) and another account is stored, the box activates the next one (round-robin), rebroadcasts the change and transparently retries the request once. Only requests that have not sent anything to the client yet are retried; streaming responses with output already flowing surface the usual rate-limit error instead. Counted per switch in the `lumo_account_failovers_total` metric (labels: `from`, `to`).
- `refreshInactive`: background token refresh for all stored accounts so rotating refresh tokens survive inactivity.

Machine clients get the same operations behind the server API key:

```bash
# List stored accounts and the active one
curl http://localhost:3003/v1/auth/accounts \
  -H "Authorization: Bearer your-api-key"

# Switch (idempotent)
curl -X POST http://localhost:3003/v1/auth/accounts/<id>/activate \
  -H "Authorization: Bearer your-api-key"

# Rename (cosmetic label, trimmed, max 60 chars)
curl -X POST http://localhost:3003/v1/auth/accounts/<id>/rename \
  -H "Authorization: Bearer your-api-key" \
  -H "Content-Type: application/json" \
  -d '{"label":"Visionary Main"}'
```

Removal revokes the account's session on Proton, deletes its stored tokens, and activates the next stored account; removing the last one lands you back on the login form. With the proxied web app enabled, every switch also tells open webapp tabs to clear the old account's session and sign in against the new one (`box:account_switched`), and the nav-rail account switcher offers the same roster inside the app.

**Incompatible with `conversations.enableSync`.** Sync state (local IndexedDB archives, project spaces, remote conversation ids) is bound to exactly one Proton account; running both would push one account's chats through another account's session. The server refuses to start with both enabled — pick one. Chat itself is unaffected: without sync, each account's requests simply go upstream as normal completions (no shared ids ever reach Proton).
