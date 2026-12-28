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

`GET /auth`, `POST /auth/sign-in/*`, and `POST /auth/logout` do not need an API key. After a successful sign-in the page shows the account board (see below): with `auth.multiAccount.enabled: false` it holds the one signed-in account, its **Show details** row carrying **Rename** and **Log out** (revokes the session and deletes the stored tokens). **Log out** signs out and leaves the server running so you can switch accounts; there is no standalone Log out button on the page. Settings is `/config`.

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

**Shared vault setups:** the atomic vault write follows symlinks, so a symlinked `sessions/vault.enc` (several instances sharing one login) always lands on the link target and survives restarts.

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

**Account board's Log out (in an account's Show details row) or `POST /auth/logout`:** revokes Proton, deletes the vault, and **keeps the server running** so you can log in as someone else. `POST /auth/logout` needs no API key; the per-account form is `POST /auth/accounts/<id>/logout` (no API key, multi-account only; in single-account mode the board's Log out calls `POST /auth/logout`).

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

Sign in at `/auth` as usual, then use **+ Add account** to sign in with the next account (the sign-in card opens right below the roster; the active session keeps running). A login only becomes the active account when nothing is serving yet (the first account after install, or a re-login while signed out) or when it re-authenticates the account that is already active. Any other login — a new account or one of the other stored accounts — is saved to its slot and joins the roster passively; the active account keeps serving until you switch with **Use**. The account board lists every stored account with **Use** (make it active), **Rename** (cosmetic label — ids, vaults and the session never change) and **Log out** (revokes the session and deletes the stored tokens) buttons; the list respects `auth.multiAccount.maxAccounts`.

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

Logging an account out revokes its session on Proton, deletes its stored tokens, and activates the next stored account; logging out the last one lands you back on the login form. With the proxied web app enabled, every switch also tells open webapp tabs to clear the old account's session and sign in against the new one (`box:account_switched`), and the nav-rail account switcher offers the same roster inside the app.

### Quota burn graph (account detail row)

Each account's **Show details** row carries a 48-hour quota burn timeline (24h of past burn plus the mirrored 24h of returns) in 5-minute ticks, stacked by bucket (MAX / LITE / IMG). The solid bars are **box turns** — completions this box sent, counted at the usage chunk that names the billed bucket (including the box's own title and compaction completions) — because the box routes that traffic and knows each one exactly. The translucent cap on a bar is the **estimated** share: an observed remaining-count drop that no box turn explains (another client on the same Proton account, or a gap between observations). A quota probe that returns a drop with no box turn is estimated, never box burn. Ticks older than 48 hours are pruned from the ledger; the burn half of the graph is 24 hours.

The timeline is **48 hours**: 24h of burn left of a dashed **now** marker, and the same burn mirrored forward 24h to the right — Proton frees each chat message exactly 24h after it was sent, so a bar at age a returns at +24h − a. The **estimated** share in the past half is drawn as a **hatched bar** — 45° diagonal lines in the bucket color, inside a solid outline, slightly translucent (55% opacity), so a guess never reads as an exact bar. **Recovery bars** (the future half) are the same bars filled solid in the bucket color at 55% opacity — never hatched — set off by the now line and the `+` axis. The legend keys mirror that: «est.» is a hatched swatch with a solid border at 55% opacity, «returns after 24h» is the max→lite gradient at 55% opacity. The single time axis reads −24h … now … +24h. Hovering a bar or a return bar shows its time, counts and the return time (`back HH:MM`, future bars `+N back · max 4, lite 2` — MAX and LITE are separate allowances that return separately, so the split is always named, and in the combined graph each account's share after it); the caption adds how much chat quota is freed within the next 6h, per bucket (`next 6h: max 2, lite 3 back`). The weekly image allowance does not run on the 24h clock, so IMG bars are never projected forward and carry no return time.

The whole 48h window is always shown in the card: the plot fits its width, so there is nothing to scroll unzoomed. Zooming in (mouse wheel over the plot, or pinch on a touch screen) scales the timeline past the card, up to 12×, anchored at the cursor or pinch midpoint — only then does it scroll (drag sideways with the mouse, Shift+wheel, or a finger). Ctrl+wheel keeps the browser's page zoom. The zoom factor survives the 10-second live refresh; a corner button over the plot (shown only while zoomed in) returns to the whole-window view at 1×.

Every legend entry is a chip: hovering or focusing it keeps the slices it stands for at full strength and dims the rest — the bucket keys (`max`, `lite`, `img`) match on the bucket, `est.` on the estimated slices, `returns after 24h` on the future-half bars, and the account chips on the layer. **Clicking** a chip pins it: several chips can be pinned at once, chips of the same kind combine as _either_ (two accounts) and different kinds narrow each other (an account and the `max` bucket leave that account's max slices), so e.g. two accounts plus a bucket stays marked while the pointer moves away. Pinned chips are highlighted, survive the 10-second refresh like zoom and scroll, and a clicked chip clears again; Enter/Space toggle a focused chip, and a `clear` button in the legend (shown only while something is pinned) unpins them all.

Burn is counted per bucket only: MAX, LITE and IMG are the separate allowances Proton tracks, and the box's own routing label (`lumo-max-thinking` etc.) is not a Proton model and is not shown. Every tick is one 5-minute window, so a quiet hour is simply empty space between bars; the tooltip of a bar lists the bucket counts and the estimated share. The header above the plot carries the totals as separate chips — `24h Lumo-Box`, `24h est.` and `next 6h back` — each naming its counts per bucket in the bucket color. The hover readout under the plot is a segmented strip: time, then one segment per tooltip part with the bucket counts in their colors and the return time in the ok color. The legend is grouped (`buckets` | `shading`), with one pill per entry. The combined graph is set in the same surface, type size and padding as the graph inside a detail row. The graph refreshes with the board's 10-second `/auth/quota-live` poll.

The board is the same in both modes: with `auth.multiAccount.enabled: false` it holds the one signed-in account — same table, `#1` rank, expandable detail row with floors, failover toggle and this graph; only the roster-only actions (reorder, Add account, set default, serve) are hidden. Rename and **Log out** work on a lone account too (Log out signs the account out via `POST /auth/logout`); the other roster routes answer 404 while multi-account is disabled.

In multi-account mode the board adds one **combined graph** below the table: all accounts stacked into the same 48h timeline (the buckets add up per tick, so the total burn and total returns of the whole roster are one picture). Slices stack **by bucket first, then by account**: every account's `max` share sits in one band, then every account's `lite`, then `img`, rather than one account per block. The colours stay the bucket colours; each slice carries its account, so hovering a tick names the accounts that burned in it (`RA max 2 · LU max 3, lite 1`). The account chips in the legend dim every slice of the other accounts while hovered (or focused), so one account can be picked out of a stacked bar; the bucket, `est.` and `returns after 24h` chips work the same way here. Estimated burn is projected forward too, so each account's returns show up in the future half. The combined graph swaps in place on the 10-second poll like the per-account ones and keeps its zoom.

**Incompatible with `conversations.enableSync`.** Sync state (local IndexedDB archives, project spaces, remote conversation ids) is bound to exactly one Proton account; running both would push one account's chats through another account's session. The server refuses to start with both enabled — pick one. Chat itself is unaffected: without sync, each account's requests simply go upstream as normal completions (no shared ids ever reach Proton).
