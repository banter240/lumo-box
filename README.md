<div align="center">

# lumo-box

[![Latest Release](https://img.shields.io/github/v/release/banter240/lumo-box?style=for-the-badge&color=6d4aff&logo=github)](https://github.com/banter240/lumo-box/releases/latest)
[![License](https://img.shields.io/github/license/banter240/lumo-box?style=for-the-badge&color=blue)](LICENSE)
[![Dev Process](https://img.shields.io/badge/Dev_Process-AI_Assisted-8957e5?style=for-the-badge)](#project-status)
[![Discord](https://img.shields.io/discord/1460909918482858060?logo=discord&logoColor=white&style=for-the-badge&color=5865F2)](https://discord.gg/kxUsjHyxfT)
[![Fluxer Members](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Ffluxer.com%2Fapi%2Fv1%2Finvites%2Ft5LNln9X&query=%24.member_count&label=Fluxer%20Members&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjZmZmIiBzdHJva2Utd2lkdGg9IjIiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCI%2BPHBhdGggZD0iTTIxIDExLjVhOC4zOCA4LjM4IDAgMCAwLS45LTMuNzQgOC4zNyA4LjM3IDAgMCAxLTkuNDIgMS42MiA4LjM4IDguMzggMCAwIDAtLjkuMTNiIi8%2BPHBhdGggZD0iTTQuMjQgMi4yNmMuNS0xLjM2IDEuODUtMi4xNyAzLjM4LTIuMTcgMi4wOS4wMyAzLjc1IDEuMjUgNC4zNyAyLjQ4LjU0IDEuMDkgMi4zNyAxLjMxIDMuLjM5LjI5YTEuNSAxLjUgMCAwIDEgMi4yIDIuMmMtLjQyLjQyLS45Mi44LTEuNTMgMS4xMi0yLjM5IDEuMi0zLjk5IDEuOC01LjczIDEuOTRhMTAgMTAgMCAwIDEtMi4yNS0uMTYgMTIgMTIgMCAwIDEtMi4wMy0uNThjLTMuMTQtMS4yMy00LjktMi4yMi00LjkzLTMuMDZhMTMuMDUgMTMuMDUgMCAwIDEgMy40OS0zLjVaIi8%2BPC9zdmc%2B&style=for-the-badge&color=ff7a00)](https://fluxer.gg/t5LNln9X)

[![Open Issues](https://img.shields.io/github/issues/banter240/lumo-box?style=for-the-badge&color=red&logo=github)](https://github.com/banter240/lumo-box/issues)
[![Discussions](https://img.shields.io/github/discussions/banter240/lumo-box?style=for-the-badge&logo=github&color=7289DA)](https://github.com/banter240/lumo-box/discussions)
[![Stars](https://img.shields.io/github/stars/banter240/lumo-box?style=for-the-badge&color=yellow&logo=github)](https://github.com/banter240/lumo-box/stargazers)

<a href="https://buymeacoffee.com/banter240" target="_blank"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me A Coffee" style="height: 50px !important;width: 181px !important;"></a>

</div>

```
                        ┌─────────────────┐     ┌─────────────────┐
┌─────────────────┐     │    lumo-box     │◄───►│  Home Assistant │
│  Proton Lumo    │     │                 │     └─────────────────┘
│                 │     │   Translation   │     ┌─────────────────┐
│  Your favorite  │◄───►│   Encryption    │◄───►│  Open WebUI     │
│  private AI     │     │   Tooling       │     └─────────────────┘
│                 │     │                 │     ┌─────────────────┐
└─────────────────┘     │                 │◄───►│   CLI           │
                        └─────────────────┘     └─────────────────┘
```

Use [Proton Lumo](https://lumo.proton.me/) in your favorite AI-enabled app or on the command line.

> **Official API support [is coming](https://www.reddit.com/r/lumo/comments/1qsa8xq/comment/o304ez3/) to Lumo!**  
> lumo-box will be ported to use the new API when it becomes available, and obsolete parts will be stripped out (depending on API features such as OpenAI compatibility, tools, conversation support). If you can't wait, give lumo-box a go!

[Lumo](https://lumo.proton.me/about) is Proton's privacy-first AI assistant, powered by open-source LLMs running exclusively on Proton-controlled servers. Your prompts and responses are never logged, stored, or used for training. See Proton's [security model](https://proton.me/blog/lumo-security-model) and [privacy policy](https://proton.me/support/lumo-privacy) for details.

lumo-box is a lightweight local proxy that talks to Proton's Lumo API using the same protocol as the official web client. Chat is U2L-encrypted on the wire (same as the official client). Tokens sit in an AES-256-GCM vault. Think "proton-bridge for Lumo".

Need help, want to share a setup, or report something quickly? Join the [Discord](https://discord.gg/kxUsjHyxfT). If you like the project, you can support it on [Fluxer](https://fluxer.gg/t5LNln9X).

## Features

- **OpenAI-compatible API** at `/v1` — drop-in for anything that speaks OpenAI.
- **Interactive CLI** with local actions (let Lumo read, create and edit files, and run commands).
- **Home Assistant / Open WebUI / coding agents ready.**

Further highlights (kept short — details in [docs/](docs/)):

- **Human-like request pacing** spaces outgoing Proton requests so agent tool loops don't hammer the API back-to-back. On by default. See [docs/pacing.md](docs/pacing.md).
- **Images inbound and outbound**: vision input plus native generate / edit / describe tools. See [docs/images.md](docs/images.md).
- **Model tiers and thinking mode** (Lumo 2.0 Lite / Max) selectable per request via the OpenAI `model` and `reasoning_effort` fields. See [docs/models.md](docs/models.md).
- **Proxied Lumo web app** (`webapp.enabled`): the official web app served same-origin through this server on localhost/LAN-IP hosts (foreign DNS names get a 400 — the host gate keeps cookies and sign-in same-origin safe), with single sign-in, plus the `/config` web editor and the `/logs` live log viewer.
- **Desktop-parity skills bridge**: skill bundles synced by the web app execute through the shell connector's approval gate, using the same IPC contract as the official desktop app. Upstream provenance: [docs/upstream.md](docs/upstream.md).
- **Skills on the API** (`skills.enabled`): the same Lumo skills, pulled from your account by a sync service and offered to API clients (OpenCode, Home Assistant, …) as server-executed `use_skill` / `read_skill_file` / `execute_skill_script` tools — native tool-call transport, executed through the bash connector's approval gate. See [docs/custom-tools.md](docs/custom-tools.md#skills-server-executed).
- **Optional conversation sync** to https://lumo.proton.me. See [docs/conversations.md](docs/conversations.md).
- **U2L encryption on every real completion** (mock mode excepted); tokens in an AES-256-GCM vault. See [docs/security.md](docs/security.md).

## Project Status

This tree is a fork of [ZeroTricks/lumo-tamer](https://github.com/ZeroTricks/lumo-tamer) — credit for the original project belongs there. Proton-derived code and its provenance are mapped in [Upstream Files](docs/upstream.md).

This is an unofficial, personal project in early stages of development, not affiliated with or endorsed by Proton. Rough edges are to be expected. Only tested on Linux. A member of Proton's support team [stated on Reddit](https://www.reddit.com/r/lumo/comments/1siwz4c/comment/og3upqf/) that lumo-box-style clients are "fine to use" as unofficial, unsupported tools — an informal remark, not an amendment to Proton's Terms of Service, and no exemption from rate limiting or automated abuse detection. See [Full Disclaimer](#full-disclaimer) for the complete story.

## Prerequisites

- A Proton account (free works; [Lumo Plus](https://lumo.proton.me/) gives unlimited daily chats)
- Node.js 18+ & npm (CI and the Docker image use Node 22)
- Go 1.25+ (for the `login` auth method)
- Docker (optional, for containerized setup)

## Quick Start

Two tracks below. One note on branches: the **source** install checks out the `dev` branch (latest development state), while the **Docker** default runs the stable image — the container runs the GHCR tag from `.env` (`BOX_IMAGE`, default `:latest`, built from `main`), not the git branch. Pick one track and stay with it; the Docker equivalent of `dev` is `BOX_IMAGE=ghcr.io/banter240/lumo-box:dev`. Details in [Docker](#docker).

### Quick Start (Docker — recommended)

```bash
git clone https://github.com/banter240/lumo-box.git
cd lumo-box
cp -n .env.example .env                     # BOX_IMAGE defaults to :latest (stable)
mkdir -p secrets && chmod 700 secrets
openssl rand -base64 32 > secrets/lumo-vault-key   # vault key for token encryption
chmod 600 secrets/lumo-vault-key
touch config.yaml
```

Generate an API key and put it in `config.yaml`:

```bash
openssl rand -hex 32
```

```yaml
server:
  apiKey: "<generated-key>" # your own key — mirror it in every client
```

Then start the server and log in with your Proton account:

```bash
docker compose up -d lumo_box
# open http://<host>:3003/auth in any browser (laptop, phone, Portainer host — no extra Chromium container)
```

Settings UI afterwards: `http://<host>:3003/config`.

Point your favorite OpenAI-compatible app at `http://yourhost:3003/v1` with that API key — see [API clients](#api-clients).

Self-update, the optional browser sidecar and update-button caveats are covered in [Docker](#docker).

### Quick Start (from source)

```bash
git clone https://github.com/banter240/lumo-box.git
cd lumo-box
git checkout dev
npm install && npm run build:all
# Optionally install command `lumo_box` globally
# If you don't, replace "lumo_box" with "npx lumo-box" in all commands
npm link
```

```bash
lumo_box auth               # opens /auth — Proton sign-in (any device) or password; tokens are saved
lumo_box                    # interactive CLI
lumo_box "What is 2+2?"     # one-shot prompt
lumo_box server             # start the API server
```

`/auth` is enough to chat through the API. It does **not** load or sync Proton chat history (`lumo.proton.me` threads). To work with chat history, use the browser method — desktop: `auth.browser.launch: true` + `conversations.enableSync: true`, then `lumo_box auth browser`; Docker: browser sidecar, see [authentication](docs/authentication.md#browser).

User files (`config.yaml`, `sessions/`, logs) live next to the install by default. Override with `BOX_HOME` or `lumo_box --home /path`.

Login trouble? See [Troubleshooting](#troubleshooting).

## Configuration Basics

lumo-box runs fine **without** a `config.yaml` — it falls back to the defaults in [`config.defaults.yaml`](config.defaults.yaml) ("No config.yaml found, using defaults"). The file is optional; create it next to the install (or your `BOX_HOME`) only to override settings. All options are documented there — don't edit that file itself, copy the options you want into `config.yaml`.

Except for some auth settings (set by `lumo_box auth`), everything below is optional. Sync, native web search, and native image tools stay off until you turn them on. Client `tools[]` are honored by default (`customTools.enabled: true`).

The most common server options:

```yaml
server:
  apiKey: my-super-secret-key # your own key — mirror it in every client (a mismatch fails with `401 invalid api key`). Generate one: openssl rand -hex 32
  host: "127.0.0.1" # Optional, default. "0.0.0.0" to accept other devices
  port: 3003 # Optional, change listening port
  bodyLimit: "10mb" # Optional, default is 10mb (large contexts and base64 image input)
  queueConcurrency: 4 # Optional, default. Parallel completions across conversations (each conversation stays serial). 1 restores fully serial behavior.
```

> **Security:** Keep your API key private and make sure lumo-box is only accessible from your local network, not the internet. Full defaults: [docs/security.md](docs/security.md).

> **Tip:** Run `lumo_box server` as a docker service or use a tool like nohup to run it in the background.

### Overriding shared options per mode

Options in the sections `log`, `conversations`, `commands` and `pacing` can be set globally (used by server and CLI), and can optionally be overwritten within `cli` and `server`.  
For example: set the default log output to your terminal at the `info` level, while the CLI logs to a file instead.

```yaml
log:
  # Levels: trace, debug, info, warn, error, fatal
  level: "info"
  # "stdout" or "file"
  target: "stdout"

cli:
  log:
    filePath: "lumo-box-cli.log"
```

### CLI

Talk to Lumo from the command line like you would via the web interface:

```bash
lumo_box                   # use Lumo interactively
lumo_box "make me laugh"   # one-time prompt
```

To give Lumo access to your files and let it execute commands locally, set `cli.localActions.enabled: true` in `config.yaml` (see [Local Actions](#local-actions-cli)).  
You can ask Lumo to give you a demo of its capabilities, or see this [demo chat](docs/demo-cli-chat.md).

## In-chat commands

Both CLI and API accept slash commands (or the `commands.wakeword` prefix, default `lumo_box`).

| Command          | Description                                                                               |
| ---------------- | ----------------------------------------------------------------------------------------- |
| `/help`          | Show available commands                                                                   |
| `/title <text>`  | Set conversation title                                                                    |
| `/save [title]`  | Save / create a conversation on Proton (needs sync)                                       |
| `/load <id>`     | Load a conversation from Proton by ID (needs sync)                                        |
| `/private`       | Keep this conversation local; do not sync                                                 |
| `/refreshtokens` | Manually refresh auth tokens (usually unnecessary)                                        |
| `/update`        | Check GitHub for a newer release (`/update apply` pulls and recreates, needs docker.sock) |
| `/logout`        | Revoke session, delete tokens, then exit the process                                      |
| `/quit`          | Exit the app (CLI only; runs `/save` if sync is on)                                       |

## Advanced

Short overviews here; each topic links to a full page in [docs/](docs/).

### Request Pacing

To be gentle on Proton's servers, lumo-box spaces out every outgoing completion (chat, title, bounces) with human-like timing instead of firing them back-to-back: a minimum interval plus skewed random jitter, simulated reading/typing pauses, occasional long "got distracted" pauses, burst-aware spacing and a quiet-hours multiplier, with exponential backoff on 429/5xx. All knobs live under `server.pacing`. Like `log`, `conversations` and `commands`, pacing can be overridden per mode with `server.pacing:` / `cli.pacing:` in config.yaml.

Full walkthrough with the annotated YAML example: [docs/pacing.md](docs/pacing.md).

### Images

Lumo can generate, edit and describe images (enable `server.enableImageTools`; off by default, uses your Lumo image allowance). Inbound OpenAI `image_url` / `input_image` parts are forwarded as U2L-encrypted Lumo images; generated images come back as markdown data URLs and are replayed to Lumo on follow-ups. Tool selection is deliberately conservative so agents don't get unrequested images.

Full details: [docs/images.md](docs/images.md).

### Model Tiers and Thinking Mode

lumo-box maps the OpenAI `model` field to a Lumo 2.0 tier (`lumo`, `lumo-lite`, `lumo-max`, `apertus-15`) and `reasoning_effort` to Lumo's binary thinking mode. Defaults, extra model aliases and auto-advertised `-thinking` variants are configurable under `server.reasoning` / `extraModels`.

Field mappings, config example and known limitations: [docs/models.md](docs/models.md).

### Context window

Each `/v1/models` entry advertises `context_window` and `max_tokens` **live from Proton** (per-model `max_context_length` from Proton's own models endpoint; 262144/26214 as fallback if the fetch fails) — what the Lumo app shows as "context use for this conversation". When the bar is full, Lumo summarizes older messages itself; lumo-box does not run that summarizer. Use the advertised integers as OpenCode `limit.context` / `limit.output` or OpenClaw `contextWindow` / `maxTokens` — see [OpenCode](docs/opencode.md) and [OpenClaw](docs/openclaw.md).

### Web Search

Native web search (plus weather, stock, cryptocurrency) — **on by default for the API** (`server.enableWebSearch: true`), matching the desktop app; set it to `false` to keep Lumo off the open web (HA-only setups, fewer native/custom tool mix-ups). The CLI stays off by default. When enabled, the tools are offered on every request; the toggle is the single budget control (there is no per-message intent gating).

### Instructions

Customize the system instructions with `server.instructions.template` and `cli.instructions.template` (see [`config.defaults.yaml`](config.defaults.yaml) for all options). Instructions from API clients are inserted into the main template — prefer setting personal preferences in your API client and keep `server.instructions` for the internal interaction between Lumo and lumo-box.

> **Note:** Under the hood, lumo-box injects instructions into normal messages (the same way the official web client does it). Instructions set in the web client's personal or project settings will be ignored and left unchanged.

### Custom Tools (Server)

Let Lumo use tools provided by your OpenAI-compatible client (on by default, `server.customTools.enabled`). Transport default is `customTools.mode: native` — tools ride the request as real function schemas (upstream clientTools support); `legacy` is the JSON-fence fallback. `tool_choice` `auto` / `required` / named is honored via extra instructions in **legacy** mode; `none` drops `tools[]` in both modes.

> **Warning:** Custom tool support is experimental and can fail in various ways.

Setup and troubleshooting: [docs/custom-tools.md](docs/custom-tools.md).

### Skills (Server-Executed)

Pull your Lumo skills (Proton skill bundles) from your account and expose them to API clients as server-executed `use_skill` / `read_skill_file` / `execute_skill_script` tools (`skills.enabled: true`). The model loads a skill's full instructions, reads bundled reference files, and runs their scripts locally — every execution goes through the bash connector's policy and approval gate ("ask" prompts you in the web app dock). Off by default.

Details: [docs/custom-tools.md](docs/custom-tools.md#skills-server-executed).

### Local Actions (CLI)

Let Lumo read, create and edit files, and execute commands on your machine (`cli.localActions.enabled: true`). The CLI always asks for confirmation before executing commands or applying file changes; file reads are automatic. Executors (`bash`, `python`, `sh` by default) are configurable.

Further configuration and troubleshooting: [docs/local-actions.md](docs/local-actions.md).

### Conversation Sync

```yaml
conversations:
  enableSync: true
  projectName: "lumo-box" # project conversations will belong to
```

> **Note:** Sync needs a Lumo-scoped session: browser cookies, or password/`/auth` login that got Lumo scope (not the CAPTCHA Drive fallback).

> **Warning:** Projects in Lumo have a limit on the number of conversations per project. When hit, sync will fail. Deleting conversations won't help. Use a new `projectName` as a workaround. See [#16](https://github.com/banter240/lumo-box/issues/16).

More: [docs/conversations.md](docs/conversations.md).

### Security and privacy defaults

lumo-box ships hardened: the server listens on `127.0.0.1` only, the remote web UI is gated by the API key, machine- and session-critical settings are host-only, conversation content never reaches the logs, and Lumo's U2L encryption (images included) is kept on every request.

The complete list of defaults, plus Docker and vault caveats: [docs/security.md](docs/security.md).

## API clients

The server implements a subset of OpenAI-compatible endpoints (plus local endpoints for health, auth, config and logs) and has so far been tested with a handful of clients only. The full endpoint table lives in [docs/api.md](docs/api.md).

Following API clients have been tested and are known to work.

### Home Assistant

See the [full guide](docs/howto-home-assistant.md). TLDR:

- Pass the environment variable `OPENAI_BASE_URL=http://yourhost:3003/v1` to Home Assistant.
- Add the OpenAI integration and create a new Voice Assistant that uses it.
- Set the conversation model to `lumo` or `lumo-max`. Other names (`gpt-4o`, …) return HTTP 400.
- Client `tools[]` are on by default. See [Custom Tools](docs/custom-tools.md).
- Open HA Assist in your dashboard or phone and chat away.

### OpenClaw

Add Lumo to `models.providers` in your OpenClaw config. Window is 256.0K (`contextWindow` 262144). [Example](docs/openclaw.md).

### OpenCode

Add Lumo to your `opencode.json` / `opencode.jsonc`. Set each model `limit.context` to 262144 (256.0K; required for auto-compaction) and `limit.output` to 26214 (25.6K reserved). [Example](docs/opencode.md). [Context window](#context-window).

### Nanocoder

Status: very experimental.

Nanocoder sends many instructions and relies on Lumo calling **a lot** of tools. Lumo will misroute many tool calls and will retry by calling tools with wrong parameters. Basic usage works, but don't expect a fully working coding assistant experience.

### Open WebUI

For your convenience, an Open WebUI service is included in `docker-compose.yml`. Launch `docker compose --profile webui up -d` and open `http://localhost:3080`. It is not started by default.

> **Note:** Open WebUI will by default prompt Lumo for extra information (to set title and tags). Disable these in Open WebUI's settings to avoid cluttering your debugging experience.

### cURL

```bash
curl http://localhost:3003/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -d '{
    "model": "lumo",
    "messages": [{"role": "user", "content": "Tell me a joke."}],
    "stream": true
  }'
```

### Other API clients

Many clients are untested with lumo-box but should work if they only use the `/v1/responses` or `/v1/chat/completions` endpoints. As a rule of thumb: basic chatting will most likely work, but the more a client relies on custom tools, the more the experience is degraded.  
To test an API client, increase log levels on both the client and lumo-box: `server.log.level: debug` and check for errors.

Please share your experiences with new API clients (both issues and successes) in [the project discussions](https://github.com/banter240/lumo-box/discussions/new?category=general)!

## Docker

It is recommended to run lumo-box's server in a Docker container. The quick version is at the top under [Quick Start (Docker)](#quick-start-docker--recommended); this section has the details.

The `lumo_box` container runs the GHCR tag from `.env` (`BOX_IMAGE`), not the git branch. Default is `:latest` (main / stable); the dev track is `BOX_IMAGE=ghcr.io/banter240/lumo-box:dev`.

Self-update is optional and uses **this** container plus the Docker socket (no extra updater). The socket is root-equivalent on the host, so `docker-compose.yml` leaves that mount commented out — see [docs/updates.md](docs/updates.md) before enabling it. Updating without it: `docker compose pull && docker compose up -d`.

Manual pull still works:

```bash
docker pull ghcr.io/banter240/lumo-box:latest
docker compose up -d lumo_box
```

`docker compose build lumo_box` is only if you build the image yourself.

### Configure

Create `config.yaml` with an API key of your own:

```bash
openssl rand -hex 32   # paste the result below
```

```yaml
server:
  apiKey: "<generated-key>" # mirror this value in every client
```

> **Security:** The API key guards BOTH the API and the remote web UI (`/ui-login` unlocks config/auth/logs from other devices), and the login vault (`secrets/lumo-vault-key` + `vault.enc`) holds a live Proton session — treat both like your account itself. Keep lumo-box off the internet; disable Docker port forwarding if API clients belong to the same Docker network. Full defaults: [docs/security.md](docs/security.md).
>
> The image sets `BOX_HOST=0.0.0.0` so the published port works. Requests from outside the container count as other devices: the web UI at `http://<host>:3003/config` first asks for the API key at `/ui-login`. To keep the port off your network, publish it as `127.0.0.1:3003:3003`.

Settings UI: `http://<host>:3003/config` (see [Configuration](docs/config.md)).

### Authenticate

Start only `lumo_box`, then open the login page in any browser (your laptop, phone, Portainer host, whatever):

```bash
docker compose up -d lumo_box
# open http://<host>:3003/auth
```

Type your Proton email, password, and 2FA if you use it. No extra Chromium container.

<details>
<summary><strong>CAPTCHA, 2028 abuse lock, or hardware-key login (browser sidecar)</strong></summary>

First try logging in to [lumo.proton.me](https://lumo.proton.me) in a normal browser from the **same internet** as the server, then `/auth` again.

If Proton still blocks password login, start the optional Chromium sidecar (~1 GB, only for this login):

```bash
docker compose --profile browser up -d browser
# open http://<host>:3001  -> log in at lumo.proton.me
docker compose run --rm -it lumo_box auth browser   # CDP http://browser:9222
# Reload http://<host>:3003/auth — lumo_box picks up the vault. Do not restart it.
```

That writes `auth.method: browser`, `auth.browser.launch: false`, and `cdpEndpoint: http://browser:9222`. Do not set `launch: true` or `localhost:9222` inside Docker.

Then remove **only** the sidecar (leave `lumo-box` on port 3003):

```bash
docker compose --profile browser stop browser
docker compose --profile browser rm -f browser
# optional — image + Chromium profile (next start is clean):
# docker rmi $(docker images -q --filter reference='*lumo-box*browser*') 2>/dev/null
# rm -rf ./browser-data
docker ps -a --filter name=lumo-box-browser   # empty = gone
```

Portainer: start/stop/remove `lumo-box-browser` only. Console on `lumo-box` can run `lumo_box auth browser`. Do not stop the stack. Details: [authentication](docs/authentication.md#headless--docker).
</details>

### Run

Server:

```bash
docker compose up -d lumo_box
```

CLI:

```bash
docker compose run --rm -it -v ./some-dir:/dir/ lumo_box cli
```

> **Note:** Running the CLI within Docker may not be very useful:
>
> - Lumo will not have access to your files unless you mount a directory.
> - The image is Alpine-based, so your system may not have the commands Lumo tries to run. You can change config options `cli.localActions.executors` and `cli.instructions.forLocalActions` to be more explicit what commands Lumo should use, or you can rebase the `Dockerfile`.

## Troubleshooting

<details>
<summary><strong>I'm asked to enter a CAPTCHA</strong></summary>

Log in to Proton in a regular browser from the same IP first. This often clears the challenge. If you're still hit with a CAPTCHA challenge after, you might want to try an [alternative auth method](docs/authentication.md).
</details>

<details>
<summary><strong>Why do I have to enter my password?</strong></summary>

Proton's security model doesn't allow for a simple OAuth authentication. Your credentials are not saved or logged, and security tokens are stored encrypted.
Open `/auth` and use **Start Proton sign-in** (any device). Password on that page is optional. That does not sync Proton chat history. `lumo_box auth rclone` is a last-resort fallback.

See [docs/authentication.md](docs/authentication.md) for details and troubleshooting.
</details>

<details>
<summary><strong>I get an error saying no secure key storage is available.</strong></summary>

By default, lumo-box encrypts tokens with a key in your OS keychain. Without a keychain, the first `/auth` login writes `auth.vault.keyFilePath` (32 bytes, mode 0600) if that path is writable. Docker Compose still needs `secrets/lumo-vault-key` on the host because it mounts the file. To pre-create a key:

```bash
openssl rand -base64 32 > /path/to/your/lumo-vault-key
chmod 600 /path/to/your/lumo-vault-key
```

And add to `config.yaml`:

```yaml
auth:
  vault:
    keyFilePath: "/path/to/your/lumo-vault-key"
```

</details>

## Further Reading

See [docs/](docs/) for detailed documentation:

- [Authentication](docs/authentication.md): Auth methods, setup and troubleshooting
- [Configuration](docs/config.md): `config.yaml` and the `/config` page
- [Updates](docs/updates.md): GitHub check, Docker-socket self-update, Update button
- [Request Pacing](docs/pacing.md): Human-like timing, all `server.pacing` knobs
- [Images](docs/images.md): Vision input and native image tools
- [Model Tiers and Thinking Mode](docs/models.md): `model` / `reasoning_effort` mapping, extra models
- [API Endpoints](docs/api.md): Full endpoint table
- [Security](docs/security.md): Security and privacy defaults
- [Conversations](docs/conversations.md): Conversation persistence and sync
- [Custom Tools](docs/custom-tools.md): Tool support for API clients
- [Home Assistant Guide](docs/howto-home-assistant.md): Use Lumo as your Voice Assistant
- [OpenClaw](docs/openclaw.md) / [OpenCode](docs/opencode.md): Client config snippets
- [Local Actions](docs/local-actions.md): CLI file operations and code execution
- [Development](docs/development.md): Development setup and workflow
- [Upstream Files](docs/upstream.md): Proton WebClients files, shims and path aliases

## Roadmap

- **Getting feedback**: I'm curious how people use lumo-box and what they run into.
- **Test more API clients**: Test new & improve existing integrations with API clients.
- **Better auth**: CAPTCHA still forces a Drive-scoped fallback (chat only). SimpleLogin OAuth is unsolved.

## Full Disclaimer

- **Unofficial project.** This project is not affiliated with, endorsed by, or related to Proton AG in any way.
- **Terms of service.** A Proton support team member stated on Reddit that lumo-box-style clients are "fine to use" as unofficial, unsupported tools ([link](https://www.reddit.com/r/lumo/comments/1siwz4c/comment/og3upqf/)), but this is an informal remark, not an official policy or ToS amendment, and it does not protect against automated abuse detection or rate limiting. A follow-up clarification from Proton support (Nov 2026) confirmed that enforcement targets clearly non-human traffic patterns (sustained, round-the-clock or high-volume automated use), that conservative rate caps and human-in-the-loop defaults reduce problematic patterns, and that enforcement is graduated with appeal options — but the Terms govern wherever informal statements diverge. Use at your own risk.
- **Automated usage.** The Lumo Terms permit automated access only where traffic remains close to standard human client behavior. Occasional tool calls or a few requests per day are not the target; sustained, round-the-clock, or high-volume activity is. Keep sessions supervised and paced, don't run autonomous loops unattended, and never share your Lumo credentials or session tokens with others (e.g., don't run hosted instances that others log into — a local, single-user proxy is a different situation).
- **Rate limiting and token usage.** Although care was put into making the app behave, it may make many API calls, potentially getting you rate-limited, or burn through your allowed tokens quickly. I have not experienced either of these issues on Lumo Plus.
- **Enforcement and appeals.** Per Proton support (ticket, Nov 2026), enforcement under the Terms is graduated: excessive or automated-looking usage typically triggers throttling or access limits first, with notice and an opportunity to return to normal use; suspension is a last resort for repeated or serious cases. Restrictions are normally handled at the Lumo service level rather than the whole Proton account, and affected users can appeal via the Abuse Appeal Form or abuse@proton.me. None of this is guaranteed for any particular configuration — Proton evaluates the traffic actually observed.
- **Official API.** An official Lumo API is in development (no public launch date yet). Once it is available, automated and agentic integrations are expected to build on it rather than on the web client's protocol, and automated traffic to the chat endpoints may then be held to a stricter standard. lumo-tamer will migrate when it ships.
- **Security.** This app handles Proton user secrets. Although the code is vetted to the best of my knowledge and follows best practices, this is not my area of expertise. Please verify for yourself.
- **AI-assisted development.** This code was written with the extensive use of Claude Code.
- **Tool execution.** Enabling tools gives Lumo the power to execute actions client-side (API or CLI). I am not responsible for Lumo's actions. lumo-box does not prevent prompt injection.

## License

GPLv3 - See [LICENSE](LICENSE). Includes code from [Proton WebClients](https://github.com/ProtonMail/WebClients). Original project: [ZeroTricks/lumo-tamer](https://github.com/ZeroTricks/lumo-tamer).

<a href="https://buymeacoffee.com/banter240" target="_blank"><img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me A Coffee" height="50" width="181"></a>
