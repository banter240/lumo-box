# Development

## Setup

```bash
npm install
npm run build
pre-commit install   # commit gate: tsc + unit + integration + e2e + cargo + clippy
```

**Install the git hooks.** Fresh clones have no `.git/hooks/pre-commit` —
without it, commits leave the machine unchecked, and the GitHub CI finds
what the working copy hid. Both gates together mirror the remote CI
end-to-end, so a locally green push is a green run:

- **pre-commit** (`scripts/ci-local.sh`): the full test chain on every
  commit. Ambient env (`BOX_HOME`, `BOX_VAULT_KEY_FILE`, …) is stripped
  inside the test setup (`tests/setup-env.ts`) before any config module
  loads — local runs behave like the keychain-less CI runner, no shadow
  production config can mask failures.
- **pre-push** (`.git/hooks/pre-push`, copy from below): the Docker
  release build — the one CI job the commit gate cannot cover, and the
  profile where release-only warnings surface. Fails on any compiler
  warning; documented adoption allowances (`#[allow(dead_code)]` with an
  upstream pointer) pass. Pushes to `main` are refused outright.

```bash
# .git/hooks/pre-push — hooks are not tracked by git, recreate per clone
cat > .git/hooks/pre-push <<'EOF'
#!/bin/bash
set -euo pipefail
REMOTE="$1"
if [ "$(git rev-parse --abbrev-ref HEAD)" = "main" ]; then
  echo "pre-push: refusing to push 'main' directly" >&2; exit 1
fi
if [ "$REMOTE" != "origin" ] && [ "$REMOTE" != "$(git remote get-url origin)" ]; then
  exit 0
fi
if ! command -v docker >/dev/null 2>&1; then exit 0; fi
echo "== pre-push: docker release build =="
docker build -t lumo-box:pre-push . 2>&1 | tee /tmp/lumo-box-pre-push-docker.log >/dev/null
if grep -qE "^(warning|error):" /tmp/lumo-box-pre-push-docker.log; then
  grep -E "^(warning|error):" /tmp/lumo-box-pre-push-docker.log | sort -u | head -10 >&2
  echo "Fix warnings before pushing (documented adoptions: #[allow] + comment)." >&2
  exit 1
fi
echo "OK — pushing."
EOF
chmod +x .git/hooks/pre-push
```

Skipping either gate is deliberate and visible: `git commit --no-verify`
shows in the reflog, `git push --no-verify` builds nothing. CI and the
Docker image use Node 22. User files (`config.yaml`, `sessions/`, logs)
live next to the install by default; override with `BOX_HOME` or
`lumo_box --home /path`.

See the [README](../README.md) for authentication setup.

## Dev Commands

```bash
npm run dev:server           # API server with hot reload (tsx watch)
npm run dev:cli              # CLI

npm run dev:server:debug     # API server with Node inspector (port 9229)
npm run dev:cli:debug        # CLI with Node inspector
```

Hot reload uses `tsx watch`. Edit, save, done.

To attach a debugger, open `chrome://inspect` in Chrome and add `localhost:9229`.

## Isolated dev instance

Box keeps user data (`config.yaml`, `sessions/`, logs) next to the install by default. For development, redirect all of it into a gitignored `.local/` directory so your dev checkout never touches a running instance:

```bash
mkdir -p .local
cp config.local.example.yaml .local/config.yaml
BOX_HOME=.local npm run dev:server
```

`.local/` is gitignored (`config.yaml`, vault, `lumo-box.log`, `dump-api.jsonl`).

Mock is on in the example (`historyToolEcho` streams `Done read` plus args JSON). Check the detector without Proton:

```bash
curl -sS http://127.0.0.1:3003/v1/chat/completions \
  -H 'Authorization: Bearer local-dev-key' \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "lumo",
    "messages": [{"role": "user", "content": "read the file"}],
    "tools": [{"type": "function", "function": {"name": "read", "parameters": {"type": "object", "properties": {"filePath": {"type": "string"}}}}}]
  }'
```

Expect `tool_calls` with `name: read`, not the string `Done read` in `content`. Watch `.local/lumo-box.log` while testing.

To test against the real Lumo backend, set `test.mock.enabled: false` in `.local/config.yaml`, restart the server, and log in once via `http://127.0.0.1:3003/auth` in a browser. Credentials and vault keys stay on your machine — do not paste them into chats or issues. The logger redacts login fields (email, username, passwords, tokens, uid, cookies); for debugging, look for `Tool call detected` / `Bouncing` lines (`messageContent` stays false).

### Using OpenCode as a client

Any OpenAI-compatible client works against the dev server. For OpenCode specifically, point it at `http://127.0.0.1:3003/v1` with API key `local-dev-key` (see `docs/opencode.md`).

## Build

```bash
npm run build                # TypeScript compilation + alias resolution

# Optional: Go binary for the login auth method
npm run build:login          # or build:all (TS + Go)
```

## Project Structure

```
packages/
├── lumo/                      # @lumo/* - synced from Proton WebClients/applications/lumo/src/app/ (do not edit)
└── proton/                    # @proton/* - synced from Proton WebClients/packages (do not edit)
crates/
├── lumo-tools-core/           # Rust tool engine — vendored from ProtonLumo/lumo-desktop
│                              # src-tauri/src/tools (DO NOT EDIT; see crates/lumo-tools-core/UPSTREAM.md,
│                              # refreshed by scripts/upstream/sync-tools-core.sh; seam deltas live in patches/)
├── lumo-privacy/              # Privacy guard — synced from ProtonLumo/lumo-code
│                              # crates/lumo-llm/src/privacy (patterns only; DO NOT EDIT;
│                              # see crates/lumo-privacy/UPSTREAM.md, sync-lumo-privacy.sh)
└── lumo-tools-core-napi/      # NAPI bindings exposing the crates to Node
src/
├── box.ts                   # Entry point (CLI, server, auth)
├── api/                       # OpenAI-compatible API
│   ├── routes/                # /v1/responses, /v1/chat/completions, /v1/config (+export/import),
│   │                          # /v1/logs, /v1/update, /v1/models, /v1/images/*, /v1/auth/*,
│   │                          # /auth/* (webapp sign-in), /health, /metrics, webapp.ts (proxied web app)
│   ├── model-windows.ts       # Live per-model context windows from Proton (fallback: constants)
│   ├── tools/                 # Custom-tool detection, streaming tool-call scanner, bounce logic
│   └── web-ui.ts              # Shared page shell (theme, chips, toasts)
├── app/                       # Shared application logic
│   ├── config.ts              # Configuration management + schema
│   ├── config-editor.ts       # /config field walker, edit planner, YAML document writer
│   ├── config-editor-copy.ts  # Labels/hints/categories for /config
│   ├── config-transfer.ts     # Config export/import snapshots
│   ├── config-file.ts         # config.yaml read/write (comment-preserving)
│   ├── updates.ts             # GitHub release checks + channel tracks
│   ├── docker-update.ts       # docker.sock self-update (pull + one-shot updater)
│   ├── log-broadcast.ts       # Redacted ring buffer feeding /v1/logs
│   ├── commands.ts            # Slash commands (/save, /help, /logout, /update, etc.)
│   ├── token-estimate.ts      # prompt_tokens FALLBACK estimate (real values pass through)
│   └── logger.ts              # Pino logger
├── cli/                       # CLI client (interactive mode, file ops, code execution)
│   └── local-actions/         # bash/read/edit block handlers
├── auth/                      # Authentication (login, browser)
│   ├── browser/               # CDP-based browser token extraction
│   ├── login/                 # Go SRP binary integration
│   ├── rclone/                # Rclone config parsing
│   ├── session-keys.ts        # Persisted-session blob decryption (payloadVersion 1/2/3)
│   └── vault/                 # Encrypted credential storage (symlink-safe atomic writes)
├── connectors/                # Host-side connector registry + approval gate (filesystem, bash, browser)
├── skills/                    # Server-side Lumo skills: sync service, cache, native tool family
├── proton/                    # Proton wire mirrors (chat-completions body, skill serialization, images)
├── schedules/                 # Server-side schedule runner (webapp.schedules)
├── webapp/                    # Desktop-parity webapp bridges
├── lumo-client/               # Bridge to Proton. Chat is U2L-encrypted by default
├── mock/                      # Mock mode: simulated API responses (encryption off)
├── conversations/             # Store + optional Proton sync (AEAD when sync is on)
│   ├── key-manager.ts         # User / space keys for sync
│   └── fallback/sync/         # Default store; encryption-codec.ts for synced payloads
└── shims/                     # Non-Proton polyfills (IndexedDB, lodash, etc.)
```

Note: CI pins Node 22; `package.json` has no `engines` field, so older Node versions are untested rather than forbidden.

See [upstream.md](upstream.md) for details on upstream files and shims.

### Client compaction formats

Every client harness compacts its history into a summary turn its own way.
The box recognises those shapes through one registry,
`src/lumo-client/compaction-formats.ts` (`COMPACTION_FORMATS`): per harness
an `isSummaryTurn` predicate and the opening of its compaction-summary
request prompt. Both the compaction classifier and the checkpoint folding
(`hasLargeClientCheckpoint`) read from there, so supporting a new client is a
single registry entry — no changes to the classifier, the folding or the
store guards. Share a summary prefix upstream where one exists (the Lumo
web/desktop app and Lumo Code both use `SUMMARY_TURN_PREFIX`); the Lumo
prompt opening is owned upstream (`buildCompactionPrompt`), the registry only
pins its first words in a unit test so a reword fails loudly.

## Upstream Sync

```bash
npm run sync-upstream

# With a visual diff tool:
DIFF_TOOL=meld npm run sync-upstream
```

Fetches files from GitHub, compares with local copies, and provides an interactive menu to review changes, update files, and track the upstream commit.

See [upstream.md](upstream.md) for file mappings.

## Mock Mode

Bypass authentication and use simulated Lumo responses for development:

```yaml
# config.yaml
test:
  mock:
    enabled: true
    scenario: "success" # success, error, timeout, rejected, toolCall, misroutedToolCall, nativeClientToolCall, skillToolCall, mixedClientSkillCall, historyToolEcho, weeklyLimit, cycle, imageGeneration
```

Encryption and conversation sync are disabled automatically. Scenarios are adapted from Proton WebClients `applications/lumo/src/app/mocks/handlers.ts`.

## Testing

Framework: Vitest.

```bash
npm test              # All tests (unit + integration + e2e)
npm run test:unit     # Unit tests only
npm run test:integration  # Integration tests only
npm run test:ci       # Same as GitHub: tsc + unit + integration (no e2e)
pre-commit install   # run test:ci on every commit
```

### Test Structure

```
tests/
├── unit/             # Pure function/class tests
├── integration/      # HTTP endpoint tests
├── e2e/              # OpenAI SDK compatibility, CLI smoke tests
├── helpers/
│   └── test-server.ts  # Express app with mock dependencies
└── setup.ts          # Initializes config, silences logger
```

### Key Points

- Tests inject `createMockProtonApi()` directly, bypassing Application and config.yaml
- `tests/helpers/test-server.ts` creates an Express app with mock dependencies for integration tests
- `tests/setup.ts` initializes config and silences the logger for all tests

## API dump

Set `log.dumpApiPath` to append one redacted JSON line per Proton call. Auth headers are never written. Empty path keeps dumping off.

## Metrics

The server can expose Prometheus-compatible metrics at `/metrics`. To enable and configure:  
`config.yaml`:

```yaml
server:
  metrics:
    enabled: true
    collectDefaultMetrics: true
    prefix: "lumo_"
```

A Grafana dashboard is included at [`grafana-lumo-box-dashboard.json`](../grafana-lumo-box-dashboard.json).

## Release

Push to `dev` or `main` runs tests, then semantic-release (tag, CHANGELOG, GitHub Release).

- `dev` → `vX.Y.Z-dev.N` and `…/lumo-box:dev` (pre-release)
- `main` → `vX.Y.Z` and `…/lumo-box:latest`

Each image architecture is built natively on its own runner (amd64 and
arm64 in parallel, no QEMU emulation) and pushed by digest; a final job
assembles the multi-arch manifest list and tags it.

The host runs a **pinned image**, not a git branch. Copy `.env.example` to `.env` and set `BOX_IMAGE` (`:latest` / main, or `:dev`). Create `config.yaml` before the first `compose up` (Docker would otherwise create a directory at that path).

Self-update uses the Docker socket on the lumo_box container (see [Updates](updates.md)). There is no standing updater.

```bash
docker pull ghcr.io/banter240/lumo-box:latest   # or :dev / :<released-version>
docker compose up -d lumo_box
```
