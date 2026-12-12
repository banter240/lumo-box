# Security and privacy defaults

lumo-box ships with hardening enabled by default. This page is the canonical overview; other pages (Docker, updates, authentication) link here instead of repeating it.

- **This machine only.** The server listens on `127.0.0.1` by default. Set `server.host: "0.0.0.0"` (or `BOX_HOST`) to accept other devices. The Docker image sets `BOX_HOST=0.0.0.0` so the published port works; to keep the port off your network, publish it as `127.0.0.1:3003:3003` instead.
- **API key.** The key guards BOTH the API and the remote web UI (`/ui-login` unlocks config/auth/logs from other devices). The shipped default `your-secret-api-key-here` is public — generate your own (`openssl rand -hex 32`, or via the web UI at `/config`) before exposing the box beyond `127.0.0.1`, and mirror the new value in every client (a mismatch fails with `401 invalid api key`). lumo-box warns at startup when the key is the example value or short.
- **Web UI.** `/config`, `/auth`, `/logs`, `/health`, `/metrics`, restart and update open without a key only from this machine, addressed as `localhost` / `127.0.0.1`. Other devices are sent to `/ui-login`, which asks for the API key once and sets an HttpOnly, `SameSite=Strict` cookie (derived from the key, not the key itself). Requests naming another host are refused (DNS rebinding), and state-changing requests from other sites are refused (CSRF). Scripts can still use `Authorization: Bearer <key>`.
- **Host-only settings.** Settings that could hand over the machine or the Proton session can only be changed in `config.yaml` on the host. The web UI shows them read-only, and `PUT /v1/config` and import refuse them. They cover the update source (`updates.repository`, `updates.dockerSocket`), spawned executables (`auth.login.binaryPath`), the browser that receives the Proton session (`auth.browser.*`), secret and log paths, `log.messageContent` and `server.host`.
- **No Docker socket by default.** `docker-compose.yml` does not mount `/var/run/docker.sock`, which is root-equivalent on the host. The self-update feature needs it — see [Updates](updates.md) before enabling it.
- **The vault is your session.** The login vault (`.local/vault-key` + `vault.enc`) holds a live Proton session: treat both files like your account itself.
- **No conversation content in logs.** With `log.messageContent: false` (default), prompts, replies, tool arguments, search queries and tool results are logged only as `[hidden: N chars]`, including on the `/logs` page.
- **No third-party requests.** The web UI uses local fonts only; lumo-box talks to Proton (`lumo.proton.me`, `account.proton.me`) and, for update checks, GitHub.
- **Keep lumo-box off the internet.** Make sure it is only reachable from your local network, not the internet. If your API clients belong to the same Docker network, disable Docker port forwarding.
- **Lumo encryption is kept.** Every request uses Lumo's U2L encryption (images included), as in Proton's own web client. See Proton's [security model](https://proton.me/blog/lumo-security-model).

[Back to README](../README.md)
