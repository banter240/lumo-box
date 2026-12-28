# Configuration

All options live in [`config.defaults.yaml`](../config.defaults.yaml). Copy what you need into `config.yaml`. Do not edit the defaults file.

User files (`config.yaml`, `sessions/`, logs) sit next to the install. Override with `BOX_HOME` or `lumo_box --home /path`.

## Web UI

`http://<host>:3003/config` edits `config.yaml` in the browser. The docked side bar (shared with the web app) carries navigation and server actions: updates, auth status, theme, restart, shutdown and lock; the page header keeps only the brand.

- Left nav is five groups: Setup (Connectors, Lumo Web App, Server, Sign-in, Skills), Daily use (Commands, Conversations, Models, Prompts, Tools), Maintenance (Logging, Updates), Niche surfaces (CLI) and Internals (Expert). Titles run alphabetically inside a group, `General` leads every parent's sub-list, and inside a leaf a gate (an `enabled` switch or the setting it depends on) sits directly above the fields it hides. A parent row only expands/collapses; a leaf navigates. The pane shows one leaf at a time; search matches labels and YAML keys across everything.
- **Prompts**: the instruction text Lumo actually sees (`forTools`, fallback, injection point). Drop-in module fields (Home Assistant) render below the base prompts they extend.
- **Expert**: Handlebars `template` glue, vault paths, mock. Leave it.
- Each row has a human title, a short description, the control, and **Default** on the right (not on secrets with a placeholder default, like the API key). Default is teal when a click would restore `config.defaults.yaml`, muted when the value is already the default. **Undo** appears after you edit a field or press Default, and restores the last saved value.
- Secrets never echo their stored value. Saving with the field blank keeps it. Secrets whose default is empty (the GitHub token) show **Clear** instead of Default — one click queues removing the stored value.
- **Export** opens a dialog with a JSON snapshot of every override (`$format`, `version`, `exportedAt`, `changes`). Copy it to the clipboard or paste it on another instance. Secrets are excluded unless you tick _Include secrets_.
- **Import** pastes such a snapshot. **Validate** previews the result without writing: each setting as `old → new`, renames applied from older versions, unknown paths listed as ignored, type errors as warnings. **Apply** merges — settings absent from the snapshot keep their local value. A snapshot from a newer version imports too, with a warning.
- The YAML key is always visible under the description. **More** / **Example(s)** sits next to it only when there is extra copy or a sample; opening it does not move that line. A single-value field has one sample. Two samples are labeled Example 1 / Example 2 (extra model aliases, desktop vs Docker CDP, …). Model lists are comma-separated (`lumo, lumo-max`); extra models are a JSON array.
- **Save**, **Restart**, and **Reset to defaults** sit in the toolbar. Save writes only overrides and hot-reloads in-memory settings (update channel takes effect immediately; the header chip re-checks GitHub). Restart is only needed for listen port / process. Reset restores `config.defaults.yaml` except `server.apiKey` (confirm first, then Save).

Own model names (`server.extraModels`): `id` + `model` (`lumo` / `lumo-lite` / `lumo-max` / `apertus-15`) + optional `reasoning` (`none` / `high`). Example: `lumo-lite-thinking` → Lite with thinking on. Request `reasoning_effort` still wins.

- The page has no login (same as `/auth`). Anyone who can reach the port can change settings.
- `server.apiKey` is a password field and is **never** sent back to the browser. Leave it blank to keep the current key. To read the key, open the file on the host (SSH / Portainer).
- Changing `server.port` here does not update `docker-compose.yml`.
- **Updates** stay in `config.yaml` (channel, repo, interval, auto-apply, socket path). The image pin is `BOX_IMAGE` in `.env`, same as before. Apply uses the Docker socket on this container — no extra updater. See [Updates](updates.md).

```
GET  /config      HTML form
GET  /v1/config   field tree (apiKey redacted)
PUT  /v1/config   apply edits or { resetAll: true } (keeps apiKey); hot-reloads (Restart still needed for port)
GET  /v1/config/export   snapshot of overrides (?secrets=true includes them)
POST /v1/config/import   { snapshot, dryRun } — merge a snapshot; dryRun:true validates only
POST /v1/restart  exit so Docker/tsx-watch can bring the process back
POST /v1/shutdown stop for good — nothing respawns the process (Docker restart policy still applies); the nav-bar button asks for confirmation first
```

## File

```yaml
# config.yaml — only overrides
server:
  apiKey: "your-secret-api-key-here"
```

Common sections: `auth`, `server`, `cli`, `log`, `conversations`, `commands`, `updates`. See the defaults file for every key.

Dependency note: `auth.multiAccount.routing: "bucket"` (per-tier serving pools) requires `auth.multiAccount.enabled: true` — the server refuses to start otherwise.

A key that no longer exists in `config.defaults.yaml` is ignored on load and removed on the next save from the Settings page. A value of the wrong type makes the config fail to load, so the box exits at start; for a file edited by hand on the host run `lumo_box config clean` (drops unknown keys and leaves whose value fails the schema, keeps the previous file as `config.yaml.bak`). The Home Assistant app entrypoint runs the same cleanup on every start.

## Privacy guard (`server.privacy`)

Opt-in, off by default. Masks personal data in what goes **up** to Lumo and restores it in the reply, using Proton's own pattern recognizers synced from lumo-code (`crates/lumo-privacy`, the same code Lumo Code's privacy mode runs — patterns only, no name-finding model).

```yaml
server:
  privacy:
    enabled: true
    entities: [] # empty = all: EMAIL_ADDRESS, PHONE_NUMBER, CREDIT_CARD, US_SSN, IBAN_CODE, IP_ADDRESS, SECRET
    deny: ["Jane Doe"] # exact terms, case-insensitive
    allow: ["help@acme.io"] # exact strings never masked
```

- Each hit becomes a placeholder like `<EMAIL_ADDRESS_1>`. The same value keeps the same placeholder within a conversation (stable per conversation id), so the model can still reason about "the same email".
- Masking happens on the request copy only, after compaction and instruction injection, before encryption. Persisted history and the conversation store never contain placeholders.
- Placeholders in the reply (text, reasoning, tool-call arguments, tool descriptions and parameter schemas) are swapped back. Placeholders split across streamed chunks are held until complete.
- Masking failures fail the request — nothing is sent unmasked.
- Only structured data is found: emails, phone numbers, payment cards (Luhn), IBANs (checksum), US SSNs, IP addresses, and credentials (AWS/GitHub/GitLab/Stripe/Google/HF/npm/Slack/OpenAI keys, JWTs, private key blocks, keyed `password=`/`api_key`/Bearer/URL-credential values) plus your deny list — not names or organisations.

## Remote devices and TLS

The proxied web app encrypts end-to-end in the browser with WebCrypto, which browsers only provide in **secure contexts**: `https://` or `localhost`. Opening `http://<lan-ip>:3003` from another device therefore shows the app's "Unsupported browser" page — the browser is fine, the origin is not.

Fixes, in order of preference:

1. `server.tls.enabled: "auto"` (default) — the box itself serves https on the same port whenever it listens on a non-loopback host (LAN/Docker); `"on"` forces it, `"off"` disables it. With `certFile`/`keyFile` empty it generates a self-signed certificate (SANs: loopbacks + `server.host`, 825 days) next to its data on first start; each browser asks once to proceed. Point both fields at real CA files (step-ca, Caddy, pfSense, …) to serve those instead. Restart required.
2. An SSH tunnel: `ssh -L 3003:localhost:3003 <host>` — then browse `http://localhost:3003`.
3. Your own reverse proxy doing TLS in front of the box.

The unlock gate and API keep working identically over https; only the scheme changes.

### Plain-HTTP API port (`server.apiHttp.enabled` + `server.apiPort`)

HTTPS-on-LAN has one casualty: API clients that validate certificates — Home Assistant's OpenAI integration, among others — reject the self-signed cert with no way to proceed. `server.apiHttp.enabled` (default false) opens a second listener, bound to the same host, that serves the identical API over plain HTTP while the main listener keeps serving https. Both listeners share routes, auth, everything — only the transport differs.

```yaml
server:
  apiHttp:
    enabled: true
  apiPort: 3004
```

In the web config editor (Server category) the toggle shows the port field only while enabled. A restart applies either change.

To change the port:

1. Set `server.apiPort` (any free port) and restart.
2. **Docker only:** edit the `3004:3004` line in `docker-compose.yml` to match and run `docker compose up -d`. Container ports cannot publish themselves — a changed `apiPort` stays unreachable from outside until the compose mapping follows. This does not apply to the default 3004, which the shipped compose already publishes.
3. Point the client at `http://<host>:<port>/v1`.

Verify:

```bash
curl http://<host>:3004/v1/models -H "Authorization: Bearer <api-key>"
```

Security: this port speaks plain http, so the API key travels unencrypted to whoever can reach it. Keep it on a trusted LAN or firewall it — same advice as for the main port in the no-TLS case.
