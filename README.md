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

This tree is a fork of [ZeroTricks/lumo-tamer](https://github.com/ZeroTricks/lumo-tamer). Credit for the original project belongs there.

## Acknowledgements

Proton-derived code lives in three places, each attributed at its location (see also [Upstream Files](docs/upstream.md), which carries the full map):

- `packages/lumo-webview/` — vendored 1:1 from [ProtonLumo/lumo-desktop](https://github.com/ProtonLumo/lumo-desktop), the official Lumo desktop app: webview bridges, shared modules, and the bundled local pages (login, search, full settings UI). Refreshed via `scripts/upstream/sync-webview.sh`, kept pristine; provenance in `packages/lumo-webview/UPSTREAM`.
- `packages/lumo/` and `packages/proton/` — synced from [ProtonMail/WebClients](https://github.com/ProtonMail/WebClients) via `npm run sync-upstream`, with documented shims and patches; provenance in each package's `UPSTREAM`.
- `src/proton/` and derivatives such as `src/skills/` — local adapters and ports of Proton wire logic and desktop behaviour; each file carries a header naming the upstream source and every intentional divergence.

All of that code is © Proton / ProtonLumo contributors, licensed under GPL-3.0 (the full text ships in each `LICENSE`).

## Features

- The `/config` web editor: category sidebar with search, per-field Default/Undo, config **export/import** as portable JSON (secrets opt-in), live toasts, light/dark/system theme.
- The `/logs` live log viewer: redacted ring buffer, level filter, pause/clear/auto-scroll.
- OpenAI-compatible API server with native function calling: client `tools[]` ride the request as real function schemas and tool calls stream back as `delta.tool_calls` (`legacy` text-protocol transport remains as a config rollback).
- Proxied Lumo web app (`webapp.enabled`): the official web app served through this server, with single sign-in — the `/auth` login produces the app session via a server-side fork push, no second login. A guest shell with a live server session self-heals into the signed-in app automatically. The docked sidebar can switch the app's theme (light/dark/system) by writing its E2E-encrypted server user settings — the same store the app's own appearance UI uses. Server actions (restart, shutdown, updates) live in the docked side bar.
- Desktop-parity skills bridge: skill bundles synced by the web app land in a validated, size-limited, account-isolated plaintext cache and execute through the shell connector's approval gate with a literal argument vector — the same IPC contract as the official desktop app (`skill_sync_bundle` / `skill_execute_script` / `skill_cache_retain`).
- Select the Lumo 2.0 model tier (Lite/Max) and thinking mode per request, via the OpenAI `model` and `reasoning_effort` fields.
- Interactive CLI, let Lumo help you execute commands, read, create and edit files.
- Optional conversation sync to https://lumo.proton.me (needs a Lumo-scoped browser session, not `/auth`).
- U2L encryption on every real (non-mock) completion. Mock mode is the only path that turns it off.
- Human-like request pacing: a configurable minimum interval plus random jitter between outgoing Proton requests, so agent tool loops don't hammer the API back-to-back. On by default.

## Project Status

This is an unofficial, personal project in early stages of development, not affiliated with or endorsed by Proton. Rough edges are to be expected. Only tested on Linux.

In a Reddit thread about lumo-box, a member of Proton's support team [stated](https://www.reddit.com/r/lumo/comments/1siwz4c/comment/og3upqf/):

> "As long as you keep in mind that this is unofficial and not supported or endorsed by Proton in any way, it should be fine to use."

Note that this is an informal statement by support staff, not an amendment to Proton's Terms of Service, and it does not exempt anyone from rate limiting or automated abuse detection. See [Full Disclaimer](#full-disclaimer) below.

## Prerequisites

- A Proton account (free works; [Lumo Plus](https://lumo.proton.me/) gives unlimited daily chats)
- Node.js 18+ & npm (CI and the Docker image use Node 22)
- Go 1.25+ (for the `login` auth method)
- Docker (optional, for containerized setup)

## Quick Start

### 1. Install

```bash
git clone https://github.com/banter240/lumo-box.git
cd lumo-box
git checkout dev
npm install && npm run build:all
# Optionally install command `lumo_box` globally
# If you don't, replace "lumo_box" with "npx lumo-box" in all commands
npm link
```

For Docker installation, see [Docker](#docker).

User files (`config.yaml`, `sessions/`, logs) live next to the install by default. Override with `BOX_HOME` or `lumo_box --home /path`.

### 2. Authenticate

```bash
lumo_box auth
```

Opens `/auth`. Use **Start Proton sign-in** (any device) or password on that page. Tokens are saved. No extra browser container.

`/auth` is enough to chat through the API. It does **not** load or sync Proton chat history (`lumo.proton.me` threads).

**Chat history (desktop):** in `config.yaml` set `auth.browser.launch: true` and `conversations.enableSync: true`, then:

```bash
lumo_box auth browser
```

A Chromium window opens. Log in at **lumo.proton.me** (not `/auth`). When the Lumo chat is visible, lumo_box extracts cookies and closes the window.

**Chat history (Docker):** start the browser sidecar, log in at `http://<host>:3001` on lumo.proton.me, then `docker compose run --rm -it lumo_box auth browser`. Full steps: [authentication](docs/authentication.md#browser).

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

### 3. Run

```bash
# One-shot: ask a question directly
lumo_box "What is 2+2?"

# Interactive CLI
lumo_box

# Start server
lumo_box server
```

## Usage

### Server

Set an API key in `config.yaml`:

```yaml
server:
  apiKey: my-super-secret-key
  host: "127.0.0.1" #Optional, default. "0.0.0.0" to accept other devices
  port: 3003 #Optional, change listening port
  bodyLimit: "10mb" #Optional, default is 10mb (large contexts and base64 image input)
```

Then run:

```bash
lumo_box server
```

Then, point your favorite OpenAI-compatible app to `http://yourhost:3003/v1` and provide your API key.
See [API clients](#api-clients) for some inspiration.

> **Security:** Keep your API key private and make sure lumo-box is only accessible from your local network, not the internet.

#### Security and privacy defaults

- **This machine only.** The server listens on `127.0.0.1` by default. Set `server.host: "0.0.0.0"` (or `BOX_HOST`) to accept other devices, and use a long random API key: lumo-box warns at startup when the key is the example value or short.
- **Web UI.** `/config`, `/auth`, `/logs`, `/health`, `/metrics`, restart and update open without a key only from this machine, addressed as `localhost` / `127.0.0.1`. Other devices are sent to `/ui-login`, which asks for the API key once and sets an HttpOnly, `SameSite=Strict` cookie (derived from the key, not the key itself). Requests naming another host are refused (DNS rebinding), and state-changing requests from other sites are refused (CSRF). Scripts can still use `Authorization: Bearer <key>`.
- **Host-only settings.** Settings that could hand over the machine or the Proton session can only be changed in `config.yaml` on the host. The web UI shows them read-only, and `PUT /v1/config` and import refuse them. They cover the update source (`updates.repository`, `updates.dockerSocket`), spawned executables (`auth.login.binaryPath`), the browser that receives the Proton session (`auth.browser.*`), secret and log paths, `log.messageContent` and `server.host`.
- **No Docker socket by default.** `docker-compose.yml` does not mount `/var/run/docker.sock`, which is root-equivalent on the host. See [docs/updates.md](docs/updates.md).
- **No conversation content in logs.** With `log.messageContent: false` (default), prompts, replies, tool arguments, search queries and tool results are logged only as `[hidden: N chars]`, including on the `/logs` page.
- **No third-party requests.** The web UI uses local fonts only; lumo-box talks to Proton (`lumo.proton.me`, `account.proton.me`) and, for update checks, GitHub.
- **Lumo encryption is kept.** Every request uses Lumo's U2L encryption (images included), as in Proton's own web client. See Proton's [security model](https://proton.me/blog/lumo-security-model).

> **Tip:** Run `lumo_box server` as a docker service or use a tool like nohup to run it in the background.

### CLI

Talk to Lumo from the command line like you would via the web interface:

```bash
lumo_box                   # use Lumo interactively
lumo_box "make me laugh"   # one-time prompt
```

To give Lumo access to your files and let it execute commands locally, set `cli.localActions.enabled: true` in `config.yaml` (see [Local Actions](#local-actions-cli)).  
You can ask Lumo to give you a demo of its capabilities, or see this [demo chat](docs/demo-cli-chat.md).

### In-chat commands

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

## Configuration

Add configuration options to `config.yaml`. Find all options in [`config.defaults.yaml`](config.defaults.yaml), but don't edit this file directly.

Below is a non-exhaustive overview of the most common config sections and their options. Except for some auth settings (which are set by `lumo_box auth`), all settings are optional. Sync, native web search, and native image tools stay off until you turn them on. Client `tools[]` are honored by default (`customTools.enabled: true`).

### Global options

Options in sections `log`, `conversations` and `commands` can be set globally (used by server and CLI), and can optionally be overwritten within `cli` and `server`.  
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

### Images

Lumo can generate, edit and describe images. Enable the native image tools (off by default; uses your Lumo image allowance):

```yaml
server:
  enableImageTools: true
  bodyLimit: "10mb" # images travel base64-encoded; follow-ups resend them
```

Only the image tools the latest user message calls for are offered:

- `generate_image` when it asks for a picture ("draw a cat", "generate an image of…", "create an app icon");
- `describe_image` when it attaches an image, plus `edit_image` only if it asks to change that picture ("change the shirt colour in this photo"). A screenshot attached for context is never edited;
- `edit_image` + `describe_image` when it directly answers an assistant message that showed an image and asks for a change ("make it blue").

None are offered on agent background requests (OpenCode title generation, compaction), on bounces, or on tool-loop steps after an image was generated, so agents don't get unrequested images. Each request that offers some logs `Offering image tools on this request` with the list.

Inbound (vision): OpenAI `image_url` / `input_image` parts with base64 `data:` URLs (jpeg, png, gif, webp) are forwarded as Lumo images. With encryption on (the default), image bytes are U2L-encrypted with the per-request key exactly like the web client; plaintext images are never sent. Remote http(s) URLs are not fetched (no SSRF from the proxy). Like the web client, only the 10 most recent images of a conversation are sent. Images are not persisted or synced. The default `server.bodyLimit` of `10mb` covers typical screenshots; raise it for batches of large photos.  
Outbound: generated images are streamed as markdown data URLs (`![lumo:<id>](data:image/jpeg;base64,...)`), decrypted in the proxy with the per-request key. The `lumo:<id>` alt text is the Proton image id: when the client sends that assistant message back, the proxy replays it like the web client (a `<lumo-image source="assistant">` marker plus the encrypted bytes), so a later `edit_image` / `describe_image` can find it. The stored conversation keeps only the marker, not the bytes.

### Request Pacing

To be gentle on Proton's servers, lumo-box spaces out every outgoing completion (chat, title, bounces) with human-like timing instead of firing them back-to-back. All knobs live under `server.pacing`:

```yaml
server:
  pacing:
    enabled: true
    minIntervalMs: 750 # minimum gap between two consecutive requests (ms)
    minJitterMs: 250 # random extra delay before each request (ms),
    maxJitterMs: 2000 # drawn between min and max
    jitterSkew: 1.6 # >1: mostly short waits, occasional longer ones
    longPauseChance: 0.05 # rare "got distracted" pause ...
    longPauseMinMs: 15000 # ... lasting somewhere between min and max
    longPauseMaxMs: 60000
    readingPause:
      enabled: true # wait as if skimming the previous reply first
      charsPerSec: 120 # simulated reading speed
      maxMs: 8000 # cap on that wait
    circadian:
      enabled: true # slow down at night (local time)
      multiplier: 2.5 # wait multiplier during quiet hours
      startHour: 23
      endHour: 7
    typingPause:
      enabled: true # wait as if typing the outgoing message first
      charsPerSec: 200 # simulated typing speed
      maxMs: 10000 # cap on that wait
    processingPause:
      enabled: true # short random pause for machine-fed turns
      minMs: 500 # bounces and tool-result continuations pay this
      maxMs: 2500 # instead of a (wrong) typing pause
    burst:
      enabled: true # quicker replies mid-conversation, longer after idle
      gapMs: 180000 # idle time that ends a burst
      activeIntervalMs: 400 # relaxed minimum interval inside a burst
      resumeDelayMs: 4000 # extra wait when a burst resumes
    retry:
      maxAttempts: 3 # retries with exponential backoff on 429/5xx answers
      initialDelayMs: 1000 # first backoff delay, doubles per attempt
      maxDelayMs: 30000 # cap on the doubled delay
      jitterFraction: 0.25 # +- jitter on each backoff delay
    noise:
      speedJitterFraction: 0.4 # +- on the simulated reading/typing speed
      skipReadingChance: 0.2 # chance the reading pause is skipped (a glance)
      skipTypingChance: 0.1 # chance the typing pause is skipped (a paste)
      sigma: 0.12 # multiplicative wobble on the total wait
      intervalJitterFraction: 0.35 # +- on the enforced minimum interval itself
```

The pieces stack: skewed jitter keeps most waits short with occasional dawdles, a small chance of a long distraction pause, a reading wait that scales with the previous reply, a typing wait that scales with the outgoing message, burst-aware spacing that mirrors a real back-and-forth, and a night-time multiplier. When Proton still answers with 429 or a 5xx error, the request is retried with exponential backoff instead of failing straight through, so an agent loop cannot hammer the API with immediate re-dispatches. A noise layer randomizes every otherwise-fixed component — reading and typing speed, occasional skipped pauses, even the enforced minimum interval — so observed timings neither correlate perfectly with message sizes nor repeat across sessions. The typing simulation only applies to genuine user input: bounces, title requests and tool-result continuations are machine-fed turns nobody types, so they get no typing pause at all. t-time multiplier during quiet hours.

Like `log` and `conversations`, pacing can be overridden per mode with `server.pacing:` / `cli.pacing:` in config.yaml.

### Web Search

Native web search (plus weather, stock, cryptocurrency) is off so Lumo does not hit the open web unless you want that (HA-only setups, fewer native/custom mix-ups):

```yaml
server:
  enableWebSearch: true

cli:
  enableWebSearch: true
```

In plain chat these tools are always offered. On agent requests (the client sends its own tools, e.g. OpenCode), they are only offered when the latest user message asks for something online ("search the web", "latest version of…", news, weather, stock prices, bitcoin). They are never offered on title/compaction requests or bounces, so tool-loop steps don't trigger off-topic searches. Each agent request that offers them logs `Offering web search tools on this agent request`.

### Model Tiers and Thinking Mode

lumo-box maps standard OpenAI request fields to Lumo 2.0's model tier and answer mode:

- `model`: `lumo` (Proton auto-routes), `lumo-lite`, `lumo-max`, or `apertus-15`. `apertus` and `apertus-1.5` map to `apertus-15`. These are advertised on `/v1/models`; an unknown model returns HTTP 400.
- `reasoning_effort`: accepts `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `default`. `high`/`xhigh` turn thinking on, `none`/`minimal` turn it off (aliases exist for client compatibility, e.g. OpenCode's per-model toggle), `default` uses the configured default. In the Responses API, use `reasoning.effort` instead.

Defaults and surfacing are configurable:

```yaml
server:
  # Tier used when a request omits the model field: auto, lumo-lite, lumo-max, apertus-15
  defaultModelTier: "auto"
  # Models advertised on /v1/models and accepted in the model field
  allowedModels: ["lumo", "lumo-lite", "lumo-max", "apertus-15"]
  reasoning:
    # Used when a request omits reasoning_effort: "none" or "high".
    # Default none = compact/fast. lumo-max still thinks when effort is omitted.
    default: "none"
    # Forward Lumo's thinking tokens as delta.reasoning_content (streaming)
    # or message.reasoning_content (non-streaming). On by default; thinking
    # itself stays off (reasoning.default: "none").
    surfaceThinking: true
```

Add your own names that pick a real Lumo tier and a thinking default. They show up on `/v1/models`. A request `reasoning_effort` still wins, unless the entry sets `pinned: true` — pinned models force their mode and ignore the client's effort.

With `server.reasoning.autoVariants: true` (default), every allowed model also gets an automatically advertised `-thinking` twin that always thinks, even when a client sends `reasoning_effort: "none"`.

```yaml
server:
  extraModels:
    - id: lumo-lite-thinking
      model: lumo-lite
      reasoning: high
    - id: lumo-max-reasoning
      model: lumo-max
      reasoning: high
    - id: lumo-max-fast
      model: lumo-max
      reasoning: none
```

> **Note:** Availability of `lumo-max` and thinking mode depends on your Proton plan. Requests are end-to-end encrypted the same way as the rest of lumo-box.

**Known limitations:**

- `low`/`medium`/`high` effort values are equivalent: Lumo only has binary thinking on/off.
- `"none"` is a lumo-box extension; standard OpenAI clients don't send it. Default is compact (no think). `lumo-max` still thinks when effort is omitted; send `reasoning_effort: "none"` to turn that off.
- `reasoning_content` follows Deepseek's convention, not the OpenAI spec. It works with clients that support it (Cursor, Open WebUI with Deepseek config). With `server.reasoning.surfaceThinking: true`, the Responses API emits `reasoning_text` parts.

### Context window

Yes: the window is **256.0K tokens**. That is what the Lumo app shows as "context use for this conversation". The OpenAI facade has no such meter (`/v1/models` is only `id` / `owned_by`).

Lumo's own copy:

> Lumo can only process a limited amount of information per conversation. This is what currently occupies that space; when it is full, older messages are automatically summarized so you can keep chatting.

Example from the app:

|                                 |        |
| ------------------------------- | ------ |
| **99.0K / 256.0K tokens (39%)** |        |
| Conversation                    | 99.0K  |
| Files                           | 0      |
| Reserved, to keep chatting      | 25.6K  |
| Free space                      | 131.4K |

25.6K reserved + conversation + files + free = 256.0K. The reserve is 10% of the window, so chatting can continue; when the bar is full, Lumo summarizes older messages. lumo-box does not run that summarizer.

Client catalogs need integers. **256.0K = 262144** (256 × 1024). **25.6K = 26214**. Set those as OpenCode `limit.context` / `limit.output` or OpenClaw `contextWindow` / `maxTokens`. See [OpenCode](docs/opencode.md) and [OpenClaw](docs/openclaw.md).

### Instructions

Customize instructions with `server.instructions.template` and `cli.instructions.template`. See [`config.defaults.yaml`](config.defaults.yaml) for more options.

Instructions from API clients will be inserted in the main template. If you can, put instructions on personal preferences within your API client and only use `server.instructions` to define the internal interaction between Lumo and lumo-box.

> **Note:** Under the hood, lumo-box injects instructions into normal messages (the same way it is done in Lumo's webclient). Instructions set in the webclient's personal or project settings will be ignored and left unchanged.

### Custom Tools (Server)

Let Lumo use tools provided by your OpenAI-compatible client. On by default.

```yaml
server:
  customTools:
    enabled: true # default; set false to ignore client tools[]
```

`tool_choice` (`auto` / `none` / `required` / named function) is honored via extra instructions. Lumo must emit one raw JSON line (`{"name":"user:…","arguments":{…}}`). See [Custom Tools](docs/custom-tools.md).

> **Warning:** Custom tool support is experimental and can fail in various ways. Experiment with `server.instructions` settings to improve results.

### Local Actions (CLI)

Let Lumo read, create and edit files, and execute commands on your machine:

```yaml
cli:
  localActions:
    enabled: true
    fileReads:
      enabled: true
    executors:
      bash: ["bash", "-c"]
      python: ["python", "-c"]
```

The CLI always asks for confirmation before executing commands or applying file changes. File reads are automatic.  
Configure available languages for your system in `executors`. By default, `bash`, `python`, and `sh` are enabled.  
See [Local Actions](docs/local-actions.md) for further configuration and troubleshooting.

### Conversation Sync

```yaml
conversations:
  enableSync: true
  projectName: "lumo-box" # project conversations will belong to
```

> **Note:** Sync needs a Lumo-scoped session: browser cookies, or password/`/auth` login that got Lumo scope (not the CAPTCHA Drive fallback).

> **Warning:** Projects in Lumo have a limit on the number of conversations per project. When hit, sync will fail. Deleting conversations won't help. Use a new `projectName` as a workaround. See [#16](https://github.com/banter240/lumo-box/issues/16).

## API clients

The server implements a subset of OpenAI-compatible endpoints and has so far been tested with a handful of clients only.

| Endpoint                    | Description                                                                                                                                                                                                                  |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/chat/completions` | [OpenAI chat completions](https://platform.openai.com/docs/api-reference/chat/create) (`response_format` json_schema / json_object is emulated)                                                                              |
| `POST /v1/responses`        | [OpenAI responses API](https://platform.openai.com/docs/api-reference/responses/create)                                                                                                                                      |
| `GET /v1/models`            | List available models (`lumo`, `lumo-lite`, `lumo-max`, `apertus-15`; `-thinking` variants appear automatically when `reasoning.autoVariants` is on). Each entry includes `context_window` (262144) and `max_tokens` (26214) |
| `GET /v1/models/:id`        | Single model                                                                                                                                                                                                                 |
| `GET /health`               | Health check (`status`, version, queue, auth, update)                                                                                                                                                                        |
| `GET /v1/update`            | GitHub update check (`?refresh=1` to bypass cache)                                                                                                                                                                           |
| `POST /v1/update`           | Pull GHCR and recreate this container (needs docker.sock)                                                                                                                                                                    |
| `GET /auth`                 | Proton login page (Docker / Portainer)                                                                                                                                                                                       |
| `POST /auth/login`          | Same login, JSON body                                                                                                                                                                                                        |
| `POST /auth/logout`         | Sign out (no API key; server stays up)                                                                                                                                                                                       |
| `GET /config`               | Edit `config.yaml` (toggles / text; API key is write-only)                                                                                                                                                                   |
| `GET /v1/config`            | Config fields as JSON (`server.apiKey` is never returned)                                                                                                                                                                    |
| `PUT /v1/config`            | Save selected keys or `{ resetAll: true }` (keeps apiKey); hot-reloads in-memory settings (restart only needed for the listen port)                                                                                          |
| `GET /v1/config/export`     | JSON snapshot of every override (`?secrets=true` to include them)                                                                                                                                                            |
| `POST /v1/config/import`    | Merge a snapshot (`{ snapshot, dryRun }` — dryRun validates and reports without writing)                                                                                                                                     |
| `GET /logs`                 | Live log viewer page (level filter, search, auto-scroll)                                                                                                                                                                     |
| `GET /v1/logs`              | Log stream (SSE, `?level=` filter; redacted ring buffer)                                                                                                                                                                     |
| `GET /v1/auth/status`       | Session / sync-capability                                                                                                                                                                                                    |
| `POST /v1/auth/refresh`     | Force token refresh                                                                                                                                                                                                          |
| `POST /v1/auth/logout`      | Revoke session and exit the process                                                                                                                                                                                          |
| `GET /metrics`              | [Prometheus metrics](docs/development.md#metrics) (off by default)                                                                                                                                                           |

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

It is recommended to run lumo-box's server in a Docker container.

### Install

```bash
git clone https://github.com/banter240/lumo-box.git
cd lumo-box
git checkout dev
# Create secret key to encrypt the token vault (or alternatively, use another secrets manager)
mkdir -p secrets && chmod 700 secrets
openssl rand -base64 32 > secrets/lumo-vault-key
chmod 600 secrets/lumo-vault-key
cp -n .env.example .env
# Compose bind-mounts this file. If it is missing, Docker creates a directory.
touch config.yaml
```

The lumo_box runs the GHCR tag in `.env` (`BOX_IMAGE`), not the git branch. Default is `:latest` (main / stable). **dev** is `:dev`.

Self-update is optional and uses **this** container plus the Docker socket (no extra updater). Full split: [Updates](docs/updates.md).

```bash
# .env — which GHCR image tag to run (stable/main → :latest, dev → :dev)
# BOX_IMAGE=ghcr.io/banter240/lumo-box:latest
```

Update with `docker compose pull && docker compose up -d`. The **Update** button / `/update apply` (pull that tag and recreate `lumo-box`) need the Docker socket, which is root-equivalent on the host, so `docker-compose.yml` leaves that mount commented out. See [docs/updates.md](docs/updates.md) before enabling it.

Manual pull still works:

```bash
docker pull ghcr.io/banter240/lumo-box:latest
docker compose up -d lumo_box
```

`docker compose build lumo_box` is only if you build the image yourself.

### Configure

Create `config.yaml`:

```yaml
server:
  apiKey: "your-secret-api-key-here"
```

> **Security:** Keep your API key private and make sure lumo-box is only accessible from your local network, not the internet. Disable docker port forwarding if API clients belong to the same docker network.
>
> The image sets `BOX_HOST=0.0.0.0` so the published port works. Requests from outside the container count as other devices: the web UI at `http://<host>:3003/config` first asks for the API key at `/ui-login`. To keep the port off your network, publish it as `127.0.0.1:3003:3003`.

### Authenticate

Start only `lumo_box`, then open the login page in any browser (your laptop, phone, Portainer host, whatever):

```bash
docker compose up -d lumo_box
# open http://<host>:3003/auth
```

Type your Proton email, password, and 2FA if you use it. No extra Chromium container.

Settings UI: `http://<host>:3003/config` (see [Configuration](docs/config.md)).

<details>
<summary><strong>CAPTCHA, 2028 abuse lock, or hardware-key login</strong></summary>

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

## Further Reading

See [docs/](docs/) for detailed documentation:

- [Authentication](docs/authentication.md): Auth methods, setup and troubleshooting
- [Configuration](docs/config.md): `config.yaml` and the `/config` page
- [Updates](docs/updates.md): GitHub check, Docker-socket self-update, Update button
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
