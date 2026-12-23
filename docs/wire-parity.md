# Lumo Wire Protocol: Desktop App, Web App, and lumo-box

> **Audience:** Anyone — human or AI — who maintains, extends, or debugs lumo-box and needs to
> understand exactly how the real Proton Lumo clients talk to the Proton backend, and how
> lumo-box bridges an OpenAI-compatible agent (OpenCode) onto that wire.
>
> **Reference revisions:** WebClients `764bb92` (2026-12-11) · lumo-desktop `0.5.12` (Tauri) ·
> lumo-box `4113e184`. Line numbers refer to those revisions; re-verify after upstream syncs.

---

## 1. Executive summary

The Lumo desktop app is **not a separate client**. It is a Tauri (Rust) shell that hosts the
*web app* (`WebClients/applications/lumo`) as a webview, running the exact same JS bundles as
the browser. The web app detects the shell purely through injected globals and adjusts two
things: the `x-pm-appversion` HTTP header (gains build metadata) and the `lumo.client_type`
body field (says `lumo_desktop` instead of `frontend`). Everything else — login, sessions,
SSE streaming, conversation sync — is identical code.

lumo-box exploits this: it **is** the web app's client stack (lumo-api-client, Redux sagas,
IndexedDB persistence) running headless in Node, with an OpenAI-compatible HTTP facade
(`/v1/chat/completions`, `/v1/responses`) in front. OpenCode talks OpenAI; lumo-box talks the
native Lumo wire; Proton sees a desktop client. Conversations created by coding sessions
appear 1:1 in the real Lumo web app because the sync layer is the same one the web app uses.

```
OpenCode (agent CLI) ──OpenAI wire──▶ lumo-box ──Lumo wire──▶ Proton backend
                                         ▲                       │
                                         └── web-app sync stack ─┘
                                             (redux sagas + IndexedDB,
                                              same as browser/desktop)
```

---

## 2. The upstream architecture in detail

### 2.1 What the Tauri shell injects before the web app boots

`lumo-desktop/src-tauri/src/main_window.rs` (lines 42-52) registers initialization scripts
that run before any web bundle executes:

| Injection | Effect |
|---|---|
| `window.lumoDesktopVersion = "<semver>"` | Desktop build version, taken from the Cargo package version (e.g. `0.5.12`). Consumed by web app config to build the appversion header. |
| `window.isTauri = true` | Set by Tauri itself (`withGlobalTauri: true` in `tauri.conf.json`). Generic shell detection. |
| `connectors.js`, `account-identity.js`, `schedules.js`, `notifications.js`, `skills.js`, `quick-ask.js`, … | Build `window.__TAURI__.external_tools` / `window.LumoConnectors`: the desktop bridge object exposing local tools (filesystem, shell, browser) over Tauri IPC. |

### 2.2 How the web app detects the desktop environment

Three independent signals, consumed at different places:

```ts
// packages/shared/lib/helpers/desktop.ts:25
export const isTauriApp = typeof window !== 'undefined' && window.isTauri === true;

// packages/lumo-api-client/core/desktop-tools.ts:174
function getDesktopBridge(): DesktopExternalTools | null {
    return window.__TAURI__?.external_tools ?? window.LumoConnectors ?? null;
}
// :359
export function isDesktopEnvironment(): boolean {
    return typeof window !== 'undefined' && getDesktopBridge() !== null;
}
```

Note the subtlety: `client_type` is decided by **bridge presence** (`isDesktopEnvironment()`),
not by `isTauriApp`. A desktop shell whose connector scripts failed to load would report
`frontend` to the backend. lumo-box pins the value explicitly (§3.3) and therefore sidesteps
this entirely.

### 2.3 The appversion header (the one real HTTP-level difference)

`packages/shared/lib/fetch/headers.ts` builds the header for every API call:

```ts
// :20-27
export const getAppVersionStr = (clientID, _appVersion) =>
    `${clientID}@${appVersion}`;             // e.g. "web-lumo@5.0.0"
export const getAppVersionHeader = (appVersion) => ({ 'x-pm-appversion': appVersion });
```

The client ID comes from `getClientID(APP_NAME)` with `APP_NAME = 'proton-lumo'` → `'web-lumo'`.

The desktop build metadata merge happens in `applications/lumo/src/app/config.ts:12-21`:

```ts
const injectedDesktopVersion = isTauriApp ? window.lumoDesktopVersion : undefined;
const desktopVersionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

if (typeof injectedDesktopVersion === 'string' && desktopVersionPattern.test(injectedDesktopVersion)) {
    config.APP_VERSION = config.APP_VERSION + '+' + injectedDesktopVersion.replace(/\+/g, '.');
}
```

Resulting header values:

| Environment | `x-pm-appversion` |
|---|---|
| Browser web app | `web-lumo@5.0.0` |
| Desktop app | `web-lumo@5.0.0+0.5.12` |

`APP_VERSION` ('5.0.0') is the *web bundle* version injected by the build. The desktop version
follows the desktop app's semver. Malformed injections are silently ignored (fallback to plain
web version).

### 2.4 Session/login flow (web app and desktop are identical here)

1. The user signs in in a browser **as the Lumo web app** (`web-lumo`), obtaining a session
   scoped to Lumo (not Mail). lumo-box replicates this in `src/auth/` (SRP login paths) and
   `src/proton/webapp-fork.ts`.
2. The desktop shell reserves a session fork **anonymously**:
   `lumo-desktop/src-tauri/src/browser_login.rs:196-207` calls
       `GET /api/auth/v4/sessions/forks` with header `x-pm-appversion: <platform>-lumo@<cargo-version>`
       (e.g. `linux-lumo@0.5.12`) — the *only* request in the entire flow that identifies as the
       platform client rather than `web-lumo` (`PLATFORM_CLIENT_ID = macos/windows/linux-lumo`, :26).
       lumo-box mirrors this in `src/auth/desktop-login.ts` (`desktopAppVersionHeader()`,
       `platformClientId()` from `src/lumo-client/wire-constants.ts`).
3. The fork selector is redeemed in the webview with `pullForkSession(selector)` — carried by
   `applications/lumo/src/app/remote/externalSession.ts` (`pushForkSession({ChildClientID:
   <web-lumo>, Independent: 0})` → `pullForkSession` → `getLatestID` for an event cursor).
   This yields the session UID + refresh token the desktop then uses.
4. From here on, **every** API call goes out with `x-pm-uid`, `Authorization: Bearer …`, and
   `x-pm-appversion: web-lumo@…[+desktop]`.

### 2.5 Standard request header set

Built by `packages/shared/lib/fetch/headers.ts`:

| Header | Value | Notes |
|---|---|---|
| `x-pm-appversion` | `web-lumo@<version>[+<desktop>]` | §2.3 |
| `x-pm-uid` | session UID | `getUIDHeaders()` |
| `Authorization` | `Bearer <access token>` | `getAuthHeaders()` |
| `x-pm-locale` | locale code | UI locale |
| `Accept` | `text/event-stream` | on streaming chat calls |
| `x-lumo-resume-token` | recovery token | only when resuming a generation (§2.8) |
| `X-PM-OV`, human-verification, CRO headers | situational | not used by lumo-box flows |

### 2.6 Chat completion request body

`packages/lumo-api-client/core/chat-completions.ts` (`toChatCompletionsBody`, lines 259-288)
builds the POST body for `ai/v1/chat/completions` (endpoint constants in `core/network.ts:11-13`;
the Api layer prefixes `/api/`):

```jsonc
{
  "model": "lumo-max",                      // lumo-lite | lumo-max | apertus-15 | lumo-preview
  "messages": [                             // serialized WireTurns
    { "role": "user", "content": "…", "encrypted": true }   // encrypted per message…
    // multimodal: content parts array, each part carries its own encrypted flag
  ],
  "stream": true,
  "stream_options": { "include_usage": true },  // final usage chunk (prompt_tokens etc.)
  "reasoning_effort": "high",               // or "none"
  "tools": [ /* server tools (name-only, e.g. web_search) + client function tools (OpenAI shape) */ ],
  "tool_choice": "auto",                    // only when tools present
  "response_format": { /* optional */ },
  "lumo": {                                 // the Lumo extension object — see §2.7
  }
}
```

Roles: user / assistant / system. Tool execution is client-side for function tools: the
server emits `tool_calls` in the stream, the client executes locally (desktop: via the Tauri
bridge; browser: via the web app's own tools) and sends results back in the next turn.
**The backend never executes the client tools — it only relays the OpenAI-shaped declarations.**

### 2.7 The `lumo` extension object (the identity carrier)

`buildLumoExtension` (chat-completions.ts:218-255):

| Field | Value | Meaning |
|---|---|---|
| `client_type` | `lumo_desktop` \| `frontend` | The primary identity signal. Desktop decides via `isDesktopEnvironment()` (bridge presence), overridable per call. |
| `target` | `message` \| `title` \| … | What the completion is for. Titles ride a separate small-model call with extracted source text. |
| `request_key`, `request_id` | base64, UUID | U2L encryption params: symmetric request key encrypted to the server's public key (`encryptRequestKey(this.config.lumoPubKey)`, client.ts:694). Enables end-to-end encryption of user content; the response stream is decrypted client-side. Both fields must be set together or they're dropped with a console warning. |
| `feature_flags` | `{ "LumoXyz": "true"\|"false"\|"<variant>"\|"<payload>"\|"<variant>\|<payload>" }` | Live Unleash toggle snapshot, serialized by `applications/lumo/src/app/util/unleashFeatureFlags.ts` (prefix `Lumo`, neutral variants `default`/`disabled`). Wired through `lumoApiClientRedux.ts:154`. |
| `answer_now` | `true` + flag `LumoAnswerNow: 'true'` | "Answer now" UX: commit early headers while the model queues. Only when the user invoked it. |
| `image_aspect_ratio` | string | image generation option |
| `job_id`, `resumable` | recovery params | only on resume (§2.8) |

### 2.8 Streaming (SSE) and generation recovery

`callChatEndpoint` (`core/network.ts:18-55`) posts with `output: 'stream'`, `silence: true`,
`timeout: 60_000` (deliberately larger than the scheduler's 30s queue wait so the scheduler's
structured timeout wins — see comment there).

Client-side stream pipeline (`core/client.ts:545+`):

```
response bytes
  → makeAbortTransformStream(signal)          // abort handling
  → utf8 decoding
  → chunk parser capture                       // SSE → chunk objects (target-aware)
  → decryption transform                       // U2L response decryption
  → image logger                               // observability of image_data chunks
  → context updater                            // bookkeeping (tokens, context length)
  → smoothing                                  // human-feeling rendering cadence
  → finish sink                                // terminal chunk ('done'), status resolution
```

Recovery: interrupted generations can resume server-side. `resumeChatEndpoint` re-POSTs the
original payload extended with `lumo.job_id` + `lumo.resumable: true` and header
`x-lumo-resume-token`; `makeRecoverableStream` re-parses the resumed stream. State is
persisted via the generation recovery store (48h TTL in the local DB).

### 2.9 What is desktop-only (invisible on the wire)

Local connectors (filesystem/shell/browser via Tauri IPC), tool approval UI/events
(`lumo:tool-approval-request/resolved`), notifications, schedules, quick-ask, skills
management, PDF export, downloads. **None of this changes what Proton sees** beyond the tool
declarations in the request body and the identity fields described above.

---

## 3. lumo-box: the bridge

### 3.1 Design principle

lumo-box runs the *actual upstream client code* — the lumo-api-client package, the Redux
saga sync stack, and the IndexedDB persistence layer (via `indexeddbshim` on SQLite) —
inside a Node process. Upstream files are mirrored in `packages/lumo/src` and
`packages/proton/src`; local divergences are maintained as a **DEP-3 patch suite**
(`packages/lumo/patches/`, applied automatically after every upstream sync) so that
`scripts/upstream/sync.sh` can pull new upstream code and every deviation stays reviewable.

On top sits an OpenAI-compatible HTTP API (`src/api/routes/`): `/v1/chat/completions` and
`/v1/responses` translate agent traffic into Lumo generation requests and translate the SSE
stream back into OpenAI chunks. `src/api/request-prep.ts` owns the shared request
preparation: tool flattening (`tryPrepareTools`), conversation-id resolution, turn
persistence (`persistInboundTurns`), project-space routing, and title-request detection.

### 3.2 Translation path, step by step

1. Agent POSTs OpenAI-shaped messages to `/v1/chat/completions` (or the Responses API shape
   to `/v1/responses`).
2. `request-prep.ts` resolves the conversation: explicit id, `x-lumo-conversation` header, or
   hash of the session's opening user prompt. OpenCode's internal title-summarize request
   (detected by its template markers via `isAgentInternalTitleRequest`) is routed
   **stateless** — answered but never persisted, preventing junk "New Conversation" chats.
3. `x-lumo-project` header (sent by the launcher, see §4.2) selects a per-project space via
   `resolveProjectName` + `ConversationStore.forProject()` + `findOrCreateSpace`
   (`src/conversations/spaces.ts`). Absent header → default space from config
   (`conversations.projectName`).
4. `src/lumo-client/client.ts` builds the upstream generation request
   (`toChatCompletionsBody`) with `clientType` pinned from config (§3.3), U2L encryption
   when available, target `message`, and the configured model tier.
5. Outbound HTTP is routed through the authenticated Proton API adapter
   (`src/auth/api-factory.ts`): sets `x-pm-uid`, `x-pm-appversion`, `Authorization`,
   cookie-based auth where applicable. Relative `/api/...` URLs coming from upstream code are
   intercepted by `src/shims/fetch-adapter.ts` and mapped onto the real Proton host; this
   shim also maps delete-space 2501 responses to 404 and triggers space reconciliation
   (`src/conversations/space-reconcile.ts`).
6. The SSE stream is parsed and re-emitted as OpenAI chunks; the final `usage` chunk feeds
   the request-budget calibration (upstream llm/requestCalibration.ts: EMA
   over the real/estimate ratio, clamped 1–2) that drives compaction and
   advertised context windows.

### 3.3 Identity mapping — every wire element

| Wire element | Real desktop | lumo-box | lumo-box implementation |
|---|---|---|---|
| `x-pm-appversion` | `web-lumo@5.0.0+0.5.12` | same, via env | `packages/lumo/src/config.ts` — upstream merge logic ported; `LUMO_DESKTOP_VERSION` env (Node) or `window.lumoDesktopVersion` (browser contexts); validated with upstream's `desktopVersionPattern`; unset/malformed → plain `web-lumo@5.0.0` (exact browser fallback). The sync-layer's `protonHeaders()` (`packages/lumo/src/remote/api.ts:186-193`) uses `getAppVersionHeaders(getClientID('proton-lumo'), …)`, identical to upstream. |
| `x-pm-uid`, `Authorization` | forked browser session | same mechanism | `src/auth/` (login, token refresh), `src/proton/webapp-fork.ts` (`FORK_CHILD_CLIENT_ID = "web-lumo"`) |
| `lumo.client_type` | `lumo_desktop` (bridge-derived) | `lumo_desktop` (pinned) | `src/app/config.ts` `server.clientType` (default `lumo_desktop`), consumed in `src/lumo-client/client.ts:642-644` |
| `lumo.target` | `message`/`title` | same | title generation rides a separate lumo-lite call, source text extracted like the web app |
| `lumo.request_key`/`request_id` (U2L) | yes | yes | encryption layer ported; response stream decrypted the same way |
| `lumo.feature_flags` | live Unleash snapshot | **deliberately absent** | §3.5 |
| `lumo.answer_now` | when invoked | **never** | §3.5 |
| `x-lumo-resume-token`, `job_id` | resume supported | storage present, chat-path resume not wired | §3.5 |
| `x-lumo-project` | *does not exist upstream* | our extension | launcher-stamped project name → per-project spaces in Proton; purely additive header the backend ignores |
| SSE consumption | full pipeline incl. smoothing | same chunk parser + decryption; smoothing irrelevant headless | `src/lumo-client/` |

### 3.4 Why conversations show up in the real web app

Because lumo-box persists through the same saga stack the web app uses: spaces,
conversations, messages, attachments are written to local IndexedDB, marked dirty, pushed by
the push sagas, and pulled/merged by the pull sagas — with tombstones, conflict ids, and
compaction alignment identical to a logged-in client. That's also why remotely deleting a
space in the web app must reconcile locally (2501 → local cascade delete, `init.ts` saga
wiring) and why the saga layer is supervised (`onError` logging + root-saga restart) — a
sync failure must never kill the bridge process (see commit `27a5820`).

### 3.5 Deliberate gaps and their rationale

1. **`feature_flags` absent.** The web app serializes *live* Unleash toggles with real
   variant/payload semantics. Faking them means guessing experiment arms (`"A"` vs. payload
   strings vs. `true`) — a wrong guess is a *stronger* fingerprint than sending nothing.
   Revisit only if observed server behavior distinguishes clients by these flags.
2. **`answer_now` never set.** It exists for an interactive "give me something now" UX. A
   coding agent explicitly wants full answers; the scheduler semantics (early header commit)
   also interact poorly with headless consumers.
3. **Generation resume not wired on the chat path.** The storage (`generationRecoveryDb`)
   and upstream client machinery exist; bridging OpenCode abort/retry onto Lumo resume
   (job_id, resume token) is future work. An aborted answer in lumo-box is simply a killed
   stream.
4. **User-Agent.** Browsers send their UA implicitly; Node's fetch stack does not replicate
   a browser UA on Proton API calls. The API endpoints used here don't appear to gate on it,
   but if Proton ever starts enforcing web-UA consistency, the fix would go in
   `src/auth/api-factory.ts` alongside the other headers.
5. **Sentry/telemetry absent.** Not part of the API wire; irrelevant for backend perception.

### 3.6 Quota, budgets, and context windows

- Upstream `stream_options.include_usage` yields a final usage chunk; lumo-box uses
  `prompt_tokens` to calibrate the per-conversation request budget (reserve 10%, floor 8k,
  every request through `src/lumo-client/request-budget.ts` (thin adapter over the
  vendored upstream `llm/requestBudget.ts` / `requestCalibration.ts`; the old
  box-local EMA-0.5/div-1.15 formula is gone);
  which in turn drives cache-stable monotone compaction and the advertised window
  (`/v1/models` reports `inputBudget - 1k` so agents compact roughly where the web app
  would).
- `lumo.client_type` is plausibly used server-side for quota categorization; lumo-box
  reports `lumo_desktop` (configurable via `server.clientType` if server treatment of
  desktop vs. browser clients ever needs comparing).
- Upstream `limit_reached` errors surface as `429`/`rate_limit_error` to the agent instead
  of burning retries (commit history: `f00a13b`, folded into the client-parity commit).

---

## 4. Operations

### 4.1 Configuration knobs

```yaml
# .local/config.yaml (shared by slots via symlink)
server:
  clientType: "lumo_desktop"     # lumo.client_type in every body
conversations:
  projectName: lumo-box           # default space name when no x-lumo-project header
  enableSync: true
  useFallbackStore: false
```

Environment (set by the launcher):

| Var | Default | Purpose |
|---|---|---|
| `LUMO_DESKTOP_VERSION` | `0.5.12` (Dockerfile/compose default) | Appended as build metadata to `x-pm-appversion`. Unset/malformed → plain web header. Keep in sync with `DESKTOP_APP_VERSION` (wire-constants.ts). |
| `LUMO_PROJECT_HEADER` | `1` | `0` disables the launcher's stamping of the project name into the slot's opencode.json. |
| `BOX_PORT`, `BOX_HOME` | launcher-managed | Slot port (3003+) and slot state dir. |

### 4.2 Launcher integration (`ai-core/bin/dev-opencode.sh`)

- Allocates a free slot (`slot-<port>`), exports `BOX_PORT`/`BOX_HOME`, and exports
  `LUMO_DESKTOP_VERSION="${LUMO_DESKTOP_VERSION:-0.5.12}"`.
- Heals the slot's `opencode.json` on every start (port sed, template regeneration) and —
  unless `LUMO_PROJECT_HEADER=0` — stamps `provider.options.headers["x-lumo-project"]` with
  the sanitized `basename` of the project directory OpenCode is started from (trimmed,
  `[alnum]._ -`, ≤100 chars, fallback `opencode-slot-<port>`). Slots are reused across
  projects, hence re-stamped every start.
- Starts the box server from `dist/src/box.js` as a detached child with death-signal linkage.

### 4.3 Verification and debugging recipes

```bash
# What appversion is actually being sent?
grep -o 'web-lumo@[0-9.+]*' <slot>/lumo-tamer.log | sort | uniq -c
# expect: web-lumo@5.0.0+0.5.12  (desktop parity) on slots started with the new env

# Quota / rate-limit behavior
grep -iE 'quota|rate_limit|remaining' <slot>/lumo-tamer.log | tail

# Sync / space lifecycle
grep -E 'Space created|Creating new project space|deleting stale' <slot>/lumo-tamer.log

# Agent-internal title requests (should appear once per new agent session)
grep 'Agent-internal title request' <slot>/server.stdout.log

# Is the slot alive?
ss -tlnp | grep :<port>; curl -sf http://127.0.0.1:<port>/health
```

### 4.4 Keeping parity through upstream syncs

- `scripts/upstream/sync.sh` pulls the pinned WebClients revision, re-applies the patch suite
  (`packages/lumo/patches/series`), and **warns when upstream `APP_VERSION` changes** —
  after bumping `packages/lumo/src/config.ts`, re-verify the header recipes above. The
  desktop metadata version (`LUMO_DESKTOP_VERSION` default in the launcher) should track
  the real lumo-desktop release — the pinned reference clone's `package.json` → `version`
  (`npm run upstream:refs` materialises the pins).
- After any wire-touching change: `npx tsc --noEmit`, `npm test`, copy changed sources to
  the production tree (production has its own source copy — no git checkout there),
  `npm run build` in the production root, restart affected slots with the documented env
  (`BOX_PORT`, `BOX_HOME`, `LUMO_DESKTOP_VERSION`).

### 4.5 Adding a new wire element (checklist for AI assistants)

1. Find the upstream implementation in `proton-webclients` (grep for the field/header name).
2. Decide: mirror file exists in `packages/lumo/src` or `packages/proton/src`?
   - Yes → change the local file; if it must diverge, check whether the divergence is
     already captured in a patch under `packages/lumo/patches/` and regenerate the patch
     against the freshly synced upstream file (DEP-3 header, applies clean, reproduces the
     local file byte-for-byte).
   - No (bridge-only behavior) → implement in `src/` (routes, lumo-client, request-prep).
3. Preserve the identity invariants (§3.3): never send guessed `feature_flags`, keep the
   appversion merge logic byte-compatible with upstream, keep `client_type` configurable.
4. Add/adjust tests under `tests/unit/`; run tsc + full suite; commit with a
   conventional-style message explaining the *why*; document deltas in this file.

---

## 5. File map (quick reference)

**Upstream (WebClients):**

| Path | Role |
|---|---|
| `applications/lumo/src/app/config.ts` | version + desktop metadata merge |
| `packages/shared/lib/fetch/headers.ts` | `x-pm-*` header builders |
| `packages/shared/lib/helpers/desktop.ts` | `isTauriApp` |
| `packages/lumo-api-client/core/chat-completions.ts` | request body builder + `lumo` extension |
| `packages/lumo-api-client/core/client.ts` | stream orchestration, clientType passthrough, U2L keys |
| `packages/lumo-api-client/core/network.ts` | endpoints, resume-token handling |
| `packages/lumo-api-client/core/desktop-tools.ts` | `isDesktopEnvironment()` / bridge |
| `applications/lumo/src/app/util/unleashFeatureFlags.ts` | feature_flags serialization |
| `applications/lumo/src/app/remote/externalSession.ts` | fork/pull session flow |

**Desktop app (lumo-desktop):**

| Path | Role |
|---|---|
| `src-tauri/src/main_window.rs` | webview + `window.lumoDesktopVersion` injection |
| `src-tauri/src/browser_login.rs` | anonymous fork reserve (`lumo@…`) |
| `src-tauri/tauri.conf.json` | `withGlobalTauri` → `window.isTauri` |

**lumo-box (this repo):**

| Path | Role |
|---|---|
| `packages/lumo/src/config.ts` | config shim: APP_VERSION, header with desktop metadata (`LUMO_DESKTOP_VERSION`) |
| `packages/lumo/src/remote/api.ts` | sync-layer REST client (`protonHeaders()`, limit handling) |
| `packages/lumo/patches/` | DEP-3 patch suite over upstream sync |
| `src/lumo-client/client.ts` | generation client (clientType, target, U2L, tiers) |
| `src/auth/` + `src/proton/webapp-fork.ts` | login/fork as web-lumo |
| `src/api/request-prep.ts` | agent request prep, conversation resolution, project routing, title detection |
| `src/api/routes/{chat-completions,responses}/` | OpenAI-compatible facades |
| `src/shims/fetch-adapter.ts` | `/api/` interception, 2501→404 space healing |
| `src/conversations/` | stores, spaces, reconcile, saga supervision |
| `scripts/upstream/sync.sh` | upstream sync + patch application + APP_VERSION watch |

**Launcher:** a local wrapper script (slots, env, project header); not part of this repo.
