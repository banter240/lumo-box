## [1.2.0-dev.8](https://github.com/banter240/lumo-box/compare/v1.2.0-dev.7...v1.2.0-dev.8) (2026-12-29)

### Bug Fixes

* fix(auth): drop unusable cached user keys, keep account identity

  Proton can list an Active user key whose PrivateKey carries no secret
  key packet; openpgp rejects it and every skill-sync cycle warned about
  the failed decrypt. Pin the account identity from the primary key id
  before removing such keys, so the account slot, conversation database
  name and rclone lineage stay stable, and persist the cleaned key list
  once at boot and on login.

## [1.2.0-dev.7](https://github.com/banter240/lumo-box/compare/v1.2.0-dev.6...v1.2.0-dev.7) (2026-12-28)

### Features

* feat(accounts): account board with 48h quota burn timeline on /auth

  Each account's detail row shows a 48h quota burn timeline in 5-minute ticks:
  24h of past burn left of the now marker and, for the message buckets, the
  same burn mirrored forward 24h as the recovery projection. Box turns are
  counted exactly at the usage chunk naming the billed bucket (including the
  box's own title and compaction completions); observed remaining drops that
  no box turn explains stay a separate estimated series, so quota probes and
  polls never read as box traffic. The ledger buckets by tick with 48h
  retention and the quota tracker persists it.

  The graph stacks by bucket, zoom and drag-to-scroll are explicit, estimated
  past bars are hatched and recovery bars stay solid at reduced opacity. In
  multi-account mode a combined graph stacks by bucket and then by account;
  legend chips preview on hover and pin on click (same kind combines as
  either, kinds narrow each other), with a clear button while anything is
  pinned. Burn is reported per bucket only: MAX, LITE and IMG are the separate
  allowances Proton tracks, and the box's own routing label is not a Proton
  model and is not shown.

  The account board is one layout in both modes: single-account renders the
  same table with rank, expandable detail row, floors, failover toggle and
  burn graph; roster-only actions stay hidden. Signed-out /auth keeps stored
  accounts on the page as a board with Relogin only, above the sign-in card.

  The booted session account always counts as serving, so the inactive
  refresh rotation never touches it even when every serving pointer under
  bucket routing names another account. A refresh adopts the vault's token
  pair when another rotation already replaced it, instead of sending a
  superseded refresh token; after a session death the next alive account
  boots and the server auth bindings follow the new session.

  A login becomes the active account only when nothing is being served yet
  (first account after install, or a re-login while signed out) or when it
  re-authenticates the active account; any other login joins the roster
  passively and the active account keeps serving.

  Account identity is matched on any proven identity (Proton UserID, every user
  key id, uid): a re-login can issue a fresh primary PGP key, so the id derived
  from userKeys[0].ID drifted and landed a second slot for the same account.
  saveAccount keeps the user-given metadata and folds duplicate slots away,
  reconcileIdentities heals an already-duplicated manifest at boot, and
  resolveBootSession tombstones a slot whose refresh token was permanently
  rejected and boots the next alive account.

  The detail-row remove action is the logout: it is labelled Log out, registers
  POST /auth/accounts/:id/logout (remove stays as an alias), shows on a lone
  account too, and replaces the separate sign-out button on the board and the
  fallback auth page. Page titles and bars name the product Lumo-Box.
* feat(compaction): fold after a client compaction on calibrated estimates

  The advanced pass only ran when a client compaction left more than the
  compaction target behind, but the client's checkpoint keeps riding every
  later request and grows with each compaction, so after a compaction the
  estimate landed well below the target and the fold never fired. Run it
  after a detected client compaction when there is something to fold: the
  chain carries a checkpoint above the fold threshold, or the prompt
  already exceeds the compaction target. A history the client compacted
  down to a small checkpoint is left alone; the engine would find nothing
  to reclaim and fail as a no-op. The hard budget wall still triggers
  unconditionally.

  The compaction request itself carries only the bare checkpoint turn and
  is too short to summarize; a pending marker per conversation keeps the
  signal alive until the resumed history arrives, and clears on the pass
  (success or failure) so a failing summary call is not retried every
  round. The marker lives with the checkpoint it gates, so dropping a
  checkpoint also drops the pending pass it belonged to.

  A client compaction replaces the history the previous box summary covered,
  and the client never saw what the box had read before stubbing tool results.
  Keep the last summary per conversation across the client compaction and hand
  it to the next fold as an upstream compaction boundary, so it is merged into
  the new rolling summary instead of dropped. A rewind discards that history
  for good and drops the summary.

  The budget estimate used a flat per-turn wire overhead on top of chars/4.
  With thousands of turns that phantom figure dwarfed the real prompt, so the
  box folded long before the client reached the budget. Use the upstream basis
  (chars/4, flat image cost, 4k server prompt) and let the calibration ratio
  absorb transport overhead, matching the webapp. Cap the stub header at 200
  chars: single-line tool outputs have no newline and kept most of their body.

  Lumo 2.0 rejects an oversized prompt with "your prompt contains N input
  tokens … (parameter=input_tokens, value=N)". parseRequestedTokens only
  knew the vLLM wording, so an overflow recorded no real figure and the
  budget fell back to a ×1.25 step. Extend the parser and the upstream
  patch series with the new forms, and calibrate an overflow against the
  turn-scale estimate instead of prompt_tokens, which a pre-stream overflow
  does not have. Wire the prior summary into the fold when the chain does
  not already carry it.

  The summary call takes a configurable model and reasoning mode
  (server.compaction.advanced.summarizerModel / summarizerReasoning), defaulting
  to lumo-max with thinking on: folding a dense checkpoint is judgment
  work. Titles stay on the fast tier.
* feat(config): lock deployment-owned settings with composable flags

  deployment-locks.json is the single source: named flags bundle one
  capability's settings (hide sections, lock leaf values, manage leaves
  owned outside config.yaml), and named deployments combine flags.
  BOX_DEPLOYMENT selects a deployment, a flag, or a comma-separated list,
  so any other deployment later is a new combination instead of new code;
  unset means nothing is locked.

  The Home Assistant app entrypoint sets BOX_DEPLOYMENT=ha-addon (flags:
  no-updates, no-webapp, no-shell, no-proxy-trust, ha-network, app-api-key).
  The box drops hidden sections and forces locked leaves when loading
  config.yaml, hides the fields and categories (and the update chip) in
  settings, leaves locked paths out of the export and import (reporting
  them as skipped), resets them on reset, and refuses them on PUT /v1/config
  and /v1/update. A managed path is owned by the deployment without a pinned
  value: the app-api-key flag marks server.apiKey managed, so config-gen
  always takes the key from the app options and a blank option is an error.

  lumo_box config clean [--config file] drops keys that no longer exist in
  config.defaults.yaml (after the legacy section lifts) and leaves whose
  value fails the schema; hidden sections keep only the locked leaves.
  Comments survive, the previous file is kept as config.yaml.bak, and a
  still-inconsistent config fails with the offending paths named. The app
  entrypoint runs it after config-gen on every start, so a typo in a file
  edited over Samba cannot put the app into a boot loop.

  The nav hides the Lumo webapp item while webapp.enabled is false (the
  no-webapp flag pins it off), and an empty category renders nothing, so no
  orphan group label or doubled separator is left behind.

  The app glue builds its PINNED map from the same file; tests fail when a
  lock is not a config leaf, a hidden section pins nothing, a deployment
  names a missing flag, two flags disagree, or the glue drifts from the file.
  Every app option carries a name and description in translations/en.yaml;
  the test fails when a locale added later misses an option.
* feat(ha-addon): Home Assistant app repository and app glue

  Adds repository.yaml and ha-addon/lumo-box/ so the project installs as a
  Home Assistant app. The app image builds from the released lumo-box image
  for its own version and carries the glue it needs on Home Assistant:

  - The sidebar panel serves the box UI pages (sign-in, account, settings,
    logs) through a small ingress proxy. The proxy forwards the UI pages and
    the endpoints they call, rewrites root-absolute redirects and Origin
    headers the box rejects, and keeps the API and web-app surfaces closed.
  - The manifest carries one app option, apiKey; every other setting lives
    in the box's own Settings page. config-gen.mjs melds the app-managed
    posture (TLS on, plain-HTTP API on 3004, no self-update, no web app, no
    connectors) into an existing config.yaml in place, so settings saved in
    the sidebar and comments in the file survive a restart.
  - config.yaml lives in the Home Assistant config folder as
    lumo-box/config.yaml, linked to /data/config.yaml, so a file editor or
    Samba share can reach the host-only settings that the Settings page
    marks read-only.

  The app shows as Lumo-Box with its own icon and an MDI sidebar name.
  The docs explain installing the repository as a custom source with the
* feat(images): advertise vision and serve clickable image links

  - /v1/models cards advertise the capability block Proton's own models
    endpoint carries (completion_chat, function_calling, vision), so clients
    that gate image handling on it can see that Lumo accepts images.
  - Generated images link the box's own /images/<id>.<ext> route, built from
    the client-facing origin (X-Forwarded-Host/-Prefix respected so the link
    works behind the ingress); replay recognises both the URL form and the
    file:// form. The route serves only exact names inside the temp images dir
    and sits behind the same local/session gate as the other UI paths. The
    client also reports the usage of auxiliary completions to its caller.
  - limitImages drops the <lumo-image> markers of images past the cap and
    replaces them with the webapp's omitted-image placeholder; tool results
    carrying image parts send the images in their own user turn instead of
    base64 in the prose context.
* feat(logging): tie the version prefix to a config option

  log.versionPrefix (default on) drives the version in the terminal prefix,
  the record field and the live-log entries from one switch. The /logs view
  shows the running version next to the level and time of each entry.
* feat(lumo-client): resume interrupted streams internally

  A transport interruption on the main chat completion (read error, idle
  timeout, EOF without done) stays hidden from the client. The request is
  marked resumable (lumo.job_id, resumable, x-lumo-resume-token) and the box
  reopens the job's resume endpoint, feeding the new stream into the same
  stream processor and accumulators. Up to three attempts with backoff; gone
  jobs and aborted requests stop at once.

  Resumed text is held back while it still matches the already emitted prefix,
  so a replay from the message start is not delivered twice. No resume after
  a tool-call delta began.
* feat(schedules): task fields and scoped connector tools on runs

  Stored schedules gain optional task fields (prompt, connectorIds,
  readOnlyConnectorIds, autoApprove, modelTier, enableReasoning, ...), derived
  from the vendored upstream ScheduleTask type so upstream renames break the
  build instead of drifting. They are server-only and absent from the wire
  contract; a replace without task fields keeps the stored ones. The server
  runner resolves the prompt and forwards model tier and reasoning when set,
  and behaves unchanged when they are absent.

  Vendor upstream restrictedTools.ts and add it to the sync list; the
  desktop-tools shim exports the tool-search names and schedule-scope probe it
  needs, both inert in the headless box. With connectorIds and a connector
  registry a scheduled run advertises only the exact tools of enabled, ready
  connectors, executes them through the registry, feeds results back as native
  tool call/result turns and stops at a round cap. readOnlyConnectorIds limit a
  connector to read-only tools. autoApprove skips the ask policy for unattended
  runs while disable policies and exposure refusals still deny.
* feat(stt): add OpenAI-compatible speech-to-text endpoint

  POST /v1/audio/transcriptions (multipart file plus optional model, language
  and response_format, or a raw audio body) for Home Assistant and other
  OpenAI STT clients, behind server.enableSpeechToText.

  Audio is decoded to 16 kHz mono PCM16 and streamed over Proton's realtime
  transcription WebSocket, the same wire the web app's dictation button uses:
  U2L-encrypted per request, 12 appends per non-final commit, segments joined
  by segment_id. The wire mirror lives in src/lumo-client/realtime-transcription.ts;
  dictationLanguages is synced verbatim, realtime-audio is a synced file with
  one vendor patch exporting REALTIME_AUDIO_SAMPLE_RATE, and useDictation is
  tracked in LUMO_SHIMS.

### Bug Fixes

* fix(commands): treat only known command names as commands

  isCommand treated any message starting with '/' as a slash command, so a
  user turn whose text was an absolute file path (what clients put above a
  <lumo-image> marker when reading an image) was answered with 'Unknown
  command' and never reached the model. Only known command names count now,
  the recogniser and the dispatcher share one handler table, and a turn
  carrying image bytes is never intercepted as a command.
* fix(models): refresh live context windows per account

  The live per-model window table is the single source for every context
  figure the box computes. Load it after login and on every account switch
  (a switch drops the previous account's numbers and fetches fresh ones),
  poll hourly with a random spread so processes starting together do not
  fetch in lockstep, and stop polling when the session is rejected (401/403)
  until the next login. /v1/models keeps a ten-minute attempt gap and only
  fetches once a session is authenticated.
* fix(webapp): patch member-assignment chunk, clamp localhost, fork with 0

  The served getAppHref chunk can copy the location fields into locals before
  reading them, so the destructuring anchor misses and the chunk passes
  unpatched; add the member-assignment form. The URL clamp skipped single-label
  hosts, leaving lumo.localhost fabrications unclamped on localhost; run the
  clamp there too.

  Proton rejects the fork with Independent:1 for a lumo session token
  (Code 2000, "Cannot fork session for this application"), so the single
  sign-in always fell back to the account.proton.me round trip. The web
  app's own fork path uses 0, and the fork now succeeds.

  Also fixes the committed example config: auth.method: browser is not a
  valid method (the schema accepts login and rclone); the example now
  uses login.

## [1.2.0-dev.6](https://github.com/banter240/lumo-box/compare/v1.2.0-dev.5...v1.2.0-dev.6) (2026-12-25)

### Features

* feat(docker): publish multi-arch images (linux/amd64, linux/arm64)

  The release build pushes one manifest list for both architectures. The
  arm64 leg runs under QEMU (set up in the release workflow), where the
  Rust addon and the npm dependencies compile in emulation.

  publish.sh builds with --platform and --push instead of --load (a
  multi-platform build cannot load into the local engine) and points the
  channel tag at the same manifest list via imagetools create.
* feat(logging): put the version in every log record and add --version

  The pino base carries version alongside pid and hostname, so both the
  JSON file log and the pretty terminal output show it (v1.2.0-dev.4)
  without repeating it in every message. `lumo_box --version` / -v prints
  the package version and exits before config init, so it also works
  without a vault.

### Bug Fixes

* fix(auth): fall back to a data-dir key file when the configured path is unwritable

  The shipped auth.vault.keyFilePath is the Docker secret path
  /run/secrets/lumo-vault-key. A desktop without a working keychain
  (keytar not built, no gnome-keyring, macOS sandbox) hits EROFS/EACCES
  there and the first login fails. Outside a container writeNewKeyFile
  now falls back to <dataDir>/sessions/vault-key (0600) with a warning,
  and getVaultKey/isKeyFileAvailable resolve that fallback when the
  configured file does not exist. Containers keep failing loudly: the
  secret mount is deliberate.

## [1.2.0-dev.5](https://github.com/banter240/lumo-box/compare/v1.2.0-dev.4...v1.2.0-dev.5) (2026-12-25)

### Features

* feat(config): group settings by purpose and order gated fields

  The /config sidebar now runs Setup, Daily use, Maintenance, Niche
  surfaces and Internals, with titles alphabetical inside a group and
  General leading each parent's sub-list. Multi-account moves under
  Sign-in and the model tiers sub-category is titled General.

  Field order no longer follows the YAML document: sortConfigFields puts
  a gate (an explicit dependency parent, else an enabled switch of the
  same block) before the fields it hides, sorts siblings by label and
  keeps the diagnostics last. routing now sits above strategies.lite/max
  in the defaults and the pane, since it gates them, and dependent rows
  indent one level per ancestor rendered in the same block.
* feat(tools): translate desktop tool names, schemas and arguments both ways

  The desktop translation layer previously only renamed four client tools on
  the wire: schemas stayed the client's own, inbound calls only repaired
  snake_case keys, and replayed history was rewritten by name alone.

  One spec table per desktop connector tool now drives the whole translation:

  - outbound: the wire entry carries the desktop name, description and
    parameter names (path, old_string, replace_all, timeout, workdir); the
    client's own property names are recorded with the tool so the reverse
    direction knows them
  - inbound: desktop wire names and the desktop webclient's single-underscore
    reflex names resolve to the client tool, and desktop argument keys map
    onto the client's own property names (schema-aware; schema-less reflex
    calls keep the camelCase repair)
  - history: replayed tool_call frames are rewritten with name and argument
    keys so history agrees with the advertised schemas

  fs_read advertises line-based offset/limit instead of the desktop's byte
  range start/end: the proxy cannot convert byte offsets into the client's
  line numbers, and byte offsets presented as line numbers would silently read
  the wrong lines.

### Bug Fixes

* fix(ui): account board layout and navigation shell

  Account board: badges always sit below the account name on one line (plan
  pill included); the account column hugs the longest name instead of
  truncating, the quota columns share the remaining width with the number
  above a bar that fills its cell, the checked column has a fixed width so
  its changing label cannot shift other columns, and the serving cell lists
  only the buckets actually served. On a phone each account is its own card
  with a gap, an open details row continues its card, quotas share one row
  with the number above a full-width bar, the three floor inputs and the
  failover toggle sit on one row, and checked and the action buttons share
  one centred line without clipping; the active card paints only its
  outline.

  Navigation: the phone bottom bar gives every item equal width with
  separators between the groups, the gear icon uses the Lucide path, the
  Lumo mark comes from the desktop app (both GPL-3.0), and the rail toggle
  reads Lumo-Box.

## [1.2.0-dev.4](https://github.com/banter240/lumo-box/compare/v1.2.0-dev.3...v1.2.0-dev.4) (2026-12-24)

### Features

* feat(account): account board redesign and dead-account lifecycle

  - account board components in routes/auth-board.ts render the /auth page;
    /account serves the same board, nav item and middleware updated; the
    serving cell keeps one width whether it shows one tag or both
  - /v1/stats: per-bucket updatedAt/percent/denominator/resumeTarget/
    refreshing, per-account checkedAt/stale, top-level generatedAt,
    serving map, routing mode and per-bucket strategies
  - quota/message bucket lists now order max before lite
  - config page toolbar and sidebar share the sticky-card style
  - board: remove the redundant routing/failover band, offer set-active
    (webapp) in bucket mode, tombstone stale accounts before listing, relogin
    reuses the add form even with a full roster, sign-in card width matches
    the list
  - dead accounts: mark a dead tombstone instead of deleting the vault on
    session invalidation; exclude dead accounts from routing, failover,
    balancing, polling, stats, bridge and activation; auto-boot next alive
    account; shared isDeadAccount/aliveAccounts/deadAccountError helpers;
    dropDanglingServingPointers() shared by account delete and prune
  - relogin clears the stale checkError immediately and the board's red row
    updates live via /auth/quota-live
  - per-identity prefs: label, floors and failover opt-out are remembered by
    hashed Proton identity; explicit delete removes them
  - stored-session auth: onAuthError receives the credentials the rejected
    request carried; the 401 heal re-reads the vault first and adopts a
    token rotated by someone else, otherwise refreshes and persists the
    freshest pair; a refresh-token rejection tombstones the account, marks
    the check failed, drops its conversation bindings and evicts its pooled
    client so routing and failover pick a survivor
* feat(box): upstream sync, connectors parity, behavior tuning, stats

  - sync WebClients pin and desktop reference; refresh redux saga patches;
  ignore local scratch dirs (docs, dev, sessions, .lumo, .worktrees,
  .ruff_cache) in .dockerignore

  - wire upstream MCP endpoint migration: migrateMcpServers() on the
  connector registry, backed by the addon's migrate_legacy_endpoints

  - behavior tuning: circadian pacing removed, terse prompt rebalanced,
  binary reasoning (none/high; legacy effort grades return 400) with
  uniform defaults per tier

  - multi-account routing (account|bucket) groundwork: serving map,
  session pool, quota re-probe; add /v1/stats quota/routing snapshot

  - drop browser connector config (policy and settings); add desktop tool
  aliases; keytar test shim

  - docker/README/docs updates for the new upstream pin
* feat(compaction): upstream engine, history heal, advanced compaction

  - vendor upstream compaction engine and context/request-budget modules
    through sync.sh, with drift-guard upstream tests
  - adapt request budget to the synced model; normalize prompt_tokens
    for clients; count ToolResult turns in compaction
  - client compaction detection in client-compaction.ts: compares the
    incoming history against the last four wire states per conversation
    (in-flight companion requests alternate), classifies compaction vs
    rewind; a checkpoint breaks into a real LLM summary above
    CHECKPOINT_FOLD_THRESHOLD_TOKENS (8k) and the summary is reused
    through compaction-checkpoint.ts while the client only appends
  - history heal for divergent client histories; box-notices SSOT strips
    legacy box footers from replayed history
  - desktop alias provenance, outbound wire translation, fence bounce;
    drop the desktop.fsSearch config knob (fs_search routing is derived
    from the tools in the request)
  - compaction.advanced (enabled by default): the upstream summary engine
    runs before the hard inputBudget wall when a client-side compaction
    left more than compactionTargetTokens behind; no soft trigger — the
    client owns its compaction trigger, the box only backs it up
  - compaction-formats is the single home of harness summary shapes:
    callers import isClientSummaryTurn / isCompactionSummaryRequest from
    it directly; helper requests and replies never enter the store
  - named constants for the LUMO prompt opening (pinned by a unit test
    against upstream buildCompactionPrompt) and the OPENCODE checkpoint tag
    / summary-request pattern
  - harden against context overflows: retry once after a context-length
    overflow that arrives before any visible output (in-stream
    context_length_exceeded chunk or HTTP 400 body), compacting against
    the raised calibration first; stub old tool results down to the
    compaction target, also after an idle gap when the prompt cache is cold
  - cold start: without a previous wire-state observation only a history
    that is nothing but the summary counts as a client compaction
  - dedup filter counts stored occurrences instead of treating semantic
    ids as a set, so repeated messages survive a store round-trip
* feat(logging): tie each conversation to its client harness and session

  Agent clients identify themselves and their session in headers (OpenCode:
  x-opencode-session-id, x-opencode-client, x-opencode-parent-session-id;
  Lumo Code: the User-Agent product). Nothing logged them, so a
  conversation id in the log could not be traced back to the agent session
  that produced it when several run against the same box. Resolve the
  client harness and session once per conversation and log the mapping on
  the first request.
* feat(privacy): mask personal data to Lumo, restore it in the reply

  Opt-in privacy guard (server.privacy.enabled, off by default) that masks
  structured personal data and credentials to stable placeholders before a
  request leaves the box, and swaps the real values back in the streamed
  reply, reasoning and tool-call arguments.

  The guard is Proton's own code, synced from ProtonLumo/lumo-code
  crates/lumo-llm/src/privacy as crates/lumo-privacy (pattern stage only:
  the ONNX name model is not adopted). Provenance lives in UPSTREAM(.md),
  seam deltas in patches/, and scripts/upstream/sync-lumo-privacy.sh
  refreshes it; upstream's own test modules stay in the synced files.
  NAPI bindings (PrivacyGuard, PrivacyStream) sit in the existing addon
  crate.

  Masking runs in runCompletion on the request copy only, after
  compaction/instruction injection and before encryption, so persisted
  history and the conversation store never see placeholders. Per-
  conversation guards keep the same placeholder for the same value across
  turns (including client tool results). Failures fail the request: nothing
  is sent unmasked. Streamed placeholders split across chunks are held
  until complete.

  - server.privacy.{enabled,entities,deny,allow}; lifted/shared like terse
    so the CLI inherits it; config editor category "Privacy Guard"
  - scripts/upstream/status.sh reports drift for the privacy directory and
    exits 1 when any synced feed is behind its pin
  - docs/config.md, docs/security.md, docs/upstream.md, docs/development.md
* feat(routing,client): balanced tiebreak, throttle detection, telemetry

  - balanced drain: primary-preference window and served-turn hold
    (MIN_BALANCE_HOLD_TURNS) to stop near-equal pools ping-ponging
  - quota tracker recomputes resume target when official totals arrive
  - server-side throttle detection: finish state, 429 mapping and opt-in
    per-lane cooldown; retune pacing defaults (reply floor, user-turn gap)
  - stream-lifecycle debug logging (opt-in log.streamDebug)
  - wire translation SSOT for tool names/args; code-mode description addon
  - repeat-streak and compaction-stub metrics
* feat(routing,config): per-bucket strategies, hard break, config cleanup

  - strategies.lite / strategies.max in schema and editor, folded from the
    legacy global strategy by a schema transform; bucketStrategy() is the
    single read point (routing: account is sequential for every bucket)
  - account routing is always sequential: the balanced branch of the
    account rebalance is removed; per-bucket routing reads the strategy
    per pool
  - obsolete config keys are pruned on every editor save (unknown keys
    dropped, legacy server sections lifted first, previous file kept as
    config.yaml.bak); boot logs stale keys
  - balanceBreakThreshold (default 100): a remaining-quota lead at/above
    it overrides the queue-idle gate and the anti-ping-pong hold for
    balanced bucket drains; sequential failback keeps the strict gate
  - queue idleness is sampled before the awaits; bindings migrate before
    the serving pointer flips
  - config editor: sidebar captures pacing sub-groups, dependency chains
    collapse with their parent, balanceThreshold / strategies fields show
    under bucket routing; sidebar nesting follows category depth, the
    active trail covers the ancestor chain and parents collapse on click;
    legacy webapp.connectors lift into the top-level connectors section
  - config page honours `gt` in field dependencies and shares one [hidden]
    rule instead of per-button overrides
  - host-only log destination and stream debug: log.target, cli.log.target
    and log.streamDebug join HOST_ONLY_PATHS so a web session cannot
    redirect log files or switch stream logging on; drop the (cosmetic)
    label noise
  - shared api-server test harness; the routing and failover suites use it
* feat(tools): default desktop.aliases off and gate fs_search under it

  The desktop wire names (bash__run, filesystem__fs_*) now ship off; turning
  the switch on renames the four tools, synthesizes filesystem__fs_search
  when glob and grep are both advertised, and routes it back. The reverse
  map follows the same gate.

  The config page only indents a dependent row when its parent row is
  rendered in the same block, so roots (pacing burst/readingPause, desktop
  names) no longer look nested under an unrelated row.
* feat(tools): stage the round fuse and label box-authored replies

  Replace the hard cut at 40 trailing tool rounds with staged escalation:
  an advisory status request at 3/4 of the limit and one round before it,
  then a tool-free wrap-up round above the limit (tools withdrawn, status
  instruction, at most two per streak), and a prose refusal only when the
  wrap-ups go unanswered. Any text turn ends the trailing tool tail, so a
  long agent session that reports progress keeps running.

  The limit is configurable as customTools.recovery.toolRoundLimit
  (default 40, 0 disables), with editor copy and docs; stages are counted
  in round_fuse_total. The refusal is also emitted through onChunk so the
  streamed reply and the stored assistant turn agree.

  Guard notices (repeat warnings, fuse ramp/wrap-up) ride a trailing user
  turn on the outbound copy only and use the [System] prefix for
  model-directed text; caller-facing text (refusal, output-cap footer,
  image file footer) carries [Lumo-Box]. stripBoxVoice drops both prefixes
  and the image footer from replayed history.

  The config page nav and status counters now count only dependency-
  visible fields, so collapsed legacy/native toggles no longer inflate
  the category count.

  Also group the concurrency knobs: server.queueConcurrency and
  server.pacing.concurrency now share a Concurrency sub-category under
  Pacing, and the editor copy no longer repeats the default for boolean
  toggles and two-choice enums (numeric defaults and default option names
  stay).
* feat(webapp): follow active account switch by Proton UserID

  - reconcile the injected webapp against the active account by Proton
    UserID on broadcast, focus, visibility and a poll
  - resume an existing stored session slot without re-login; otherwise
    redirect through the server-side switch-reset
  - record Proton UserID on accounts; keep bridge broadcasts alive across
    dead SSE connections

### Bug Fixes

* fix(deps): bump vitest to 4.1.12, pin semver and minimatch to patched releases

  Vitest and @vitest/coverage-v8 move to 4.1.12, which carries the fixed
  @vitest/mocker. Overrides pin semver to ^7.8.6 and minimatch to ^11.0.22
  for the transitive copies reached through @node-static/node-static and
  the release toolchain.

### Documentation

* docs(comments): strip AI-slop comments and local setup details

  Remove comments that merely restate the next line, decorative section
  banners, numbered step markers, audit tags and dated session narration,
  and comparisons against removed code. Reword local setup references
  (launcher scripts, instance data directories, log and venv paths) into
  generic terms and move hard-coded test fixture ports to an unprivileged
  range.

  Drop the out-of-repo wrapper from the public docs: the operations section
  describes env vars, x-lumo-project and debug recipes generically instead
  of documenting local tooling.

## [1.2.0-dev.3](https://github.com/banter240/lumo-box/compare/v1.2.0-dev.2...v1.2.0-dev.3) (2026-12-16)

### Features

* feat(auth,quota): multi-account — several Proton accounts in one box
* feat(auth): roster card — final design
* feat(config): confirm-before-apply on import — apply shows what it will merge
* feat(config): re-auth for the secrets export — a session cookie alone must not leak credentials
* feat(failover): default account — a pinned main account every failover returns to
* feat(quota,nav): balanced failover strategy with jittered switches; labeled nav groups
* feat(quota): live probe gates 429 retries — drained buckets fail fast into failover
* feat(quota): probe-driven failover — live ping before committing; quota-live reload loop fixed
* feat(quota): resume-lock hysteresis — buckets stay locked until meaningful recovery
* feat(quota): trickle sensing, hunt wind-down, and ledger hardening
* feat(turns): teach agents to batch tool calls — fewer quota messages
* feat(ui,metrics): usage merges into the account roster; turn counter by finish state
* feat(ui,nav): adaptive page widths, regrouped nav rail, single roster render path

## [1.2.0-dev.2](https://github.com/banter240/lumo-box/compare/v1.2.0-dev.1...v1.2.0-dev.2) (2026-12-14)

### Features

* feat(routes): abort upstream generation on client disconnect (ESC/stop)

  Symptom: pressing ESC (stop) and then editing/sending felt endlessly
  slow. Cause: the generation routes never listened for client
  disconnects. The host (OpenCode/webapp) kills the SSE connection, but
  the box kept processing the Proton stream to completion in the
  background — burning tokens AND holding the conversation lane in the
  request queue, so the user's follow-up request waited behind a turn
  nobody was reading anymore.

  Upstream's own client aborts cleanly on AbortSignal (fetch signal +
  abort transform stream); the box simply never passed one through. Now:

  - chat-completions + responses routes: req "close" (guarded by
    writableEnded) aborts an AbortController; signal threads
    route -> runSkillCompletionLoop -> runCompletionAndPersist ->
    chatWithHistory -> runCompletion (main + title + bounce) ->
    postWithRetry -> protonApi -> fetch.
  - postWithRetry checks signal.aborted each iteration — no retry loop
    after the client is gone.
  - runCompletion never treats an abort as transient (the transient
    regex matches "aborted"!) — no backoff-and-retry against a dead
    client; the lane frees immediately.

  ProtonApiOptions.signal existed all along (api-factory passes it to
  fetch); this wires the producer side.

  Full suite: 1120 passed, typecheck clean.

### Bug Fixes

* fix(client): output-cap guard bounces the cut reply instead of ending the turn

  The 16384-cap guard appended a "[System] … answer again" footer to the
  severed reply and marked finish=length. Downstream agents (observed:
  OpenCode) read that as ordinary assistant text: no tool call, turn over,
  human must re-prompt — the corrective instruction never reached the
  model as an actionable turn.

  Now the first cap hit takes the same path as misrouted tool calls:
  bounceOnce re-queues the severed reply plus a corrective user turn
  ("drastically shorter completion, final result first") so the model
  starts a new, shorter generation in the SAME session, on its own.
  A second consecutive cap hit gives up honestly: finish=length + footer
  (isBounce guard prevents a loop).

  Unit tests rewritten: single-hit cases assert the retry request carries
  the assistant reply + instruction turns and returns the short answer;
  double-hit case asserts length + footer with no third request.
* fix(repeat-guard): make the stuck-loop warning actually reach the model

  Production evidence (lumo-tamer.log, user-observed loop): the guard
  DETECTED the identical-call loop correctly and fired on every request
  (~10 warnings during the API-key loop on :3025), but the model kept
  re-issuing. Three causes, three fixes — all stay ADVISORY, no hard
  stop: repeated calls can be legitimate waits (inconclusive results are
  already exempt; mis-phrased waits exist too).

  1. Wrong placement: the warning joined the project instructions, which
     inject "first" — miles away from the loop at the end of history.
     Now it always injects into the LAST user turn, adjacent to the
     repeated rounds, independent of injectInstructionsInto.

  2. Monotone wording: identical text every request habituates. New
     escalation counter (process-local, per conversation+tool+args;
     changed args or new process reset it): level 1 observation,
     2 reinforced, 3+ imperative STOP. Log gains the escalation level.

  3. Misclassification: results that only print an "Error: ..." banner
     (no exit-code text; observed with the lumo CLI) fell through as
     "success". classifyResult now treats line-initial error/fatal/panic
     banners as failure. (Kind only affects logging/tone; detection
     already fired either way.)

  Tests: 15 passed, typecheck clean.

### Documentation

* docs(pacer): document tuned defaults, name the batch member-spacing divisor

  BATCH_WINDOW_MS (250), the minInterval/4 member spacing and the
  backoff base 2 are tuning choices, not upstream observations —
  recorded as named constants / comments with retune pointers to the
  pacer tests so nobody mistakes them for wire behavior.

## [1.2.0-dev.1](https://github.com/banter240/lumo-box/compare/v1.1.0...v1.2.0-dev.1) (2026-12-13)

### Features

* feat(upstream): lumo-code feature feed and drift-guarded webview sync to 0.5.12

  The third upstream joins as a watch-only feed, and the webview sync
  stops being the blind spot — together with a one-command status over
  all feeds, so nothing upstream ships goes unnoticed again.

  lumo-code (ProtonLumo/lumo-code) is where terse mode came from; it is
  the behaviour reference for everything agent-facing in the box, but it
  is a terminal agent, not wire code, so it is watched, never synced.
  watch-lumo-code.sh clones it, lists commits touching the
  behaviour-relevant files (prompt.rs, notes.rs, compaction.rs,
  repeats.rs, chat/hermes/models, privacy) since the recorded pin, diffs
  them, and advances scripts/upstream/lumo-code-pin. Nothing is
  auto-applied: an adoption is a deliberate port with tests and docs,
  the same way terse went over. docs/upstream.md carries the ledger —
  what already came over (TERSE -> server.terse, the compaction budget
  model -> compaction.ts/request-budget.ts, repeats.rs ->
  repeat-guard.ts, Tool::pin -> connector fingerprints) and the ranked
  grab candidates (untrusted-content framing, steering notes, ask
  guideline, compaction trigger knobs, privacy-mode masking).

  The webview sat on pin b977c177 (0.5.10) while lumo-desktop shipped
  0.5.12, and its sync script could not have told us: it was rm -rf +
  copy. sync-webview.sh gets the same fail-loud contract as the
  tools-core sync: the local tree is verified against the recorded pin
  and modified or local-only files abort with exit 1 before anything is
  touched (proven: a seeded hack edit and a seeded local-only file both
  refuse, path named), a drift report prints what the new pin brings
  (stat + added/removed files — new connectors can no longer slip in),
  and the tree is re-verified against the clone after the copy. With the
  guard proven, the pin moves to 54d374ad (release 0.5.12): the webview
  gains Zendesk subdomain validation for the MCP preset flow, a
  file-handoff bridge replaying dropped/pasted files as page events
  (WebKitGTK), a spellcheck-off bridge (WebView2/WKWebView), and
  settings/type work — 71 files verbatim.

  status.sh + npm run upstream:status aggregate all four feeds —
  WebClients pin/drift, tools-core pin/drift, webview pin/drift,
  lumo-code watch pin — plus the standing not-adopted surfaces list.
  Exit is non-zero when a synced feed is behind, so it can gate a
  release; docs/upstream.md documents the loop.

  Verification: webview guard aborts proven for both failure shapes,
  idempotent re-run reports "already HEAD"; upstream:status shows 0
  drift on all four feeds; watch run establishes the pin and a second
  run reports "still HEAD"; full ci-local.sh green (991 unit, 110
  integration, 13 e2e, 61 rust, clippy -D warnings clean).

## [1.1.0](https://github.com/banter240/lumo-box/compare/v1.0.0...v1.1.0) (2026-12-13)

### Features

* feat(api): keyed request queue with pacing-aware concurrency

  RequestQueue moves from one global serial pqueue to two-level
  scheduling: tasks sharing a key (the conversation id) run strictly one
  after another in per-key lanes, preserving turn order inside one
  conversation; keyless stateless requests share one unkeyed lane in
  arrival order. A counting semaphore caps how many tasks execute at
  once across all lanes (pacing.concurrency; 1 reproduces the former
  serial queue), and saturation fails fast with QueueFullError instead
  of unbounded growth. pacer.ts gains the parallel batch model:
  near-simultaneous arrivals (fan-outs) share one batch anchor within a
  250 ms window and pay member spacing (minInterval/4); solo arrivals
  anchor a fresh batch behind the pairwise floor. The knob is exposed in
  config + editor copy, documented in docs/opencode.md and
  docs/upstream.md; queue and pacer tests pin lane serialization, the
  global cap and the batch math.
* feat(api): surface upstream terminal states as finish_reason

  OpenAI clients get a finish_reason that says WHY a reply ended, but the
  proxy only ever emitted stop/tool_calls: a capped or filtered stream
  looked like a natural end, and agents treated truncated answers as
  complete. Upstream already distinguishes the terminal states
  (streaming.ts): content_filter -> harmful event, context_length_
  exceeded error code -> distinct client event, and ends gracefully on
  both. The proxy now mirrors that: the parser carries the error code,
  the client tracks a FinishState (stop/length/content_filter), and
  harmful + context-length end the stream gracefully instead of throwing
  mid-answer - so clients receive the partial content they already saw
  plus the honest finish_reason (length / content_filter).

  Single mapping (toOpenAiFinishReason) shared by the SSE emitter and
  the JSON response; terminal states outrank tool_calls so the client
  learns why the stream ended even when calls were in flight.
* feat(client): output-cap guard — detect the 16384 completion-token per-turn server cap

  Proton ends a generation at 16384 completion tokens — a hard per-turn
  limit counting ALL output of the completion (reasoning tokens,
  visible text and tool-call arguments together). No request field can
  raise it (no max_tokens is sent on the wire, none of Proton's own
  clients sends one); with thinking on, the reasoning block usually
  dominates the budget, so a long-thinking reply is cut before the
  visible answer starts (observed in production: 16384 completion
  tokens, 16331 of them reasoning, 0–162 chars of reply).

  The guard: when the usage chunk reports completion_tokens >= 16384
  on a reply with no pending tool calls, lumo-box surfaces
  finish_reason: "length" instead of a lying "stop", and appends a
  [System] footer to the content and the live chunk stream naming the
  dominant consumer the usage chunk actually reports — "your thinking
  ate the budget" when reasoning_tokens was at least half the cap, a
  generic turn-too-long hint otherwise — with the instruction to answer
  again, drastically shorter. The footer rides the persisted history,
  so the next request in the same session carries the correction
  in-band; reasoning stays on and is never bounced or disabled.

  Input overflow stays separate: a real context_length_exceeded error
  still flows through the overflow calibration path and does not count
  as a cap hit. Tool-loop turns are exempt by design — the client
  closes those loops itself and a footer would only poison the
  history. Adapted from usage.completion_tokens_details.reasoning_tokens,
  now typed in LumoUsage. docs/models.md documents the cap, the footer
  and the prevention levers.
* feat(client): webapp-parity request budget, compaction, quotas and wire identity

  Upstream parity for how the web client plans and pays requests:

  - title generation and request bodies upstream parity (title rides a
    separate lumo-lite completion, source text extracted like the webapp)
  - monotone cache-stable compaction: pure function of the input history;
    a turn flips full->stub exactly once when it ages out of the recent
    tail — restubbing would invalidate the Proton prompt cache and
    rebill the whole history every request
  - webapp-parity request budget drives compaction (request-budget.ts):
    reserve 10% (floor 8k, reasoning 25k, cap 25%), kalibrated per
    conversation from real prompt_tokens (div 1.15, EMA 0.5, clamp 1..2);
    keepRecent 20%, target 50% of inputBudget
  - lumo.client_type pins to the desktop identity (configurable via
    server.clientType)
  - overflow recalibration + per-request quota logging
  - /v1/models advertises the budgeted window (inputBudget - 1k) so the
    agent compacts roughly where the webapp would
  - upstream limit_reached surfaces as 429/rate_limit_error instead of
    burning retries while the quota is exhausted
* feat(config+store): sync default off for agent installs, no store machinery without it

  A busy OpenCode session appends every tool round into its space; a
  Lite-tier space hits Proton's message cap within hours (observed:
  LimitReachedError, 5000+ push sagas retrying forever, chat disabled
  with CONTEXT_WINDOW_EXCEEDED in the webapp). Agents don't need the
  space at all — the bridge serves them over the request body.

  Default conversations.enableSync flips to false, with the rationale in
  the defaults comment and the web editor copy. Human-facing installs
  flip it back on. Verified live: with enableSync false a completion
  fires zero push sagas.

  With sync off the primary store was still fully initialized — IDB,
  Redux, root sagas, boot replication of old messages — a write-only
  archive nothing reads back (the webapp renders from Proton).
  initializeConversationStore now short-circuits straight to the fallback
  store: no IDB, no sagas, no push retries. The machinery starts only
  when sync is turned on, the only mode that consumes it. Skill-sync
  intentionally untouched — server skills are fetched regardless of chat
  sync.
* feat(config): defaults mirror the web app — primary store and sync on

  The shipped defaults still reflected the inherited Home Assistant
  proxy heritage: memory-only conversations, sync off. The bridge is
  the opposite — the whole point is that Proton sees a web/desktop
  client whose sessions persist and sync.

  - conversations.useFallbackStore: false (was true) and
    conversations.enableSync: true (was false). Fresh instances now
    behave like the web app out of the box: the full Redux + IndexedDB
    store, conversations synced to Proton.
  - Safe for not-yet-logged-in setups: initializeConversationStore
    already falls back to the in-memory store when no keyPassword
    exists or the primary store fails — the new default cannot crash
    a fresh box.
  - auth comment: drop the removed 'browser' method from the method
    hint (enum is login|rclone since the auth refactor).
  - Web UI coverage verified: walkConfigFields() renders every
    defaults field automatically; updated the useFallbackStore/
    enableSync copy to describe the new defaults. Host-only fields
    (vault paths, server.host, webapp.upstream, connectors arming)
    stay read-only in the web UI by design.

  webapp.enabled stays true (passthrough is part of the bridge
  concept); HA/voice-era sections stay — zero runtime cost, and
  removing them would only widen the upstream merge surface.
* feat(connectors+mcp): desktop tool policy, persisted always-allow, exposure gate, dynamic MCP registration

  Connectors aligned with the desktop app:
  - CLI local-action blocks run through the connector registry, ending
    the parallel legacy path
  - tool-policy vocabulary aligned with the desktop app, per-tool
    always-allow, policy state persists with fingerprint lapsing
  - exposure gate implemented in the native engine: tools only surface
    when the conversation exposes them; invokes are gated accordingly
  - retired connectors classify fail-closed

  Full dynamic MCP registration stack, mirroring the desktop app:
  - lumo-tools-core gains the desktop MCP connector (catalog, config,
    credentials, migrations, tool cache, oauth callback)
  - napi surface for registering/unregistering MCP servers at runtime
  - the engine wires registration through to the live registry
* feat(conversations): agent sessions become real, per-project spaces

  - requests without an explicit conversation id resolve to one persistent
    conversation per agent session, anchored on the session's opening
    user prompt (or x-lumo-conversation header) — OpenCode sessions
    become real chats: persisted, titled, synced
  - persistence re-anchors on agent compaction resets (/compact replaced
    the history with [summary, retained tail, new messages]; the sequence
    matcher previously appended the whole retained tail again)
  - per-project spaces via the x-lumo-project header (desktop parity):
    ConversationStore.forProject() + findOrCreateSpace; the fallback
    store gets per-project partitions too
  - tool turns persist as user/assistant, not tool_call roles — the
    webapp saga's convertRoleToApi rejects tool_call, which stalled the
    upload silently
* feat(images): native image capability for agent clients — desktop-parity offering, configurable loop cap

  Desktop parity: image tools are always advertised alongside client
  tools (upstream sends [...serverTools, ...clientTools] in one request),
  always offered on every genuine user message - the MODEL decides, no
  keyword regexes; Germanic verb-final order and neutral follow-ups
  produced false negatives that made the model deny its own image
  capability. The dead linguistic web-intent module (asksForWeb heuristic,
  four-language verb/noun regexes) is removed. Host tools colliding with a
  native tool offered on the same request are filtered at the single
  merge point in runCompletion (SSOT: native-tools.ts owns the name-space
  logic); residual calls on a filtered name still execute server-side as
  the known native tool - sessions trained on a broken host route keep
  working whichever route they think they chose.

  Structural boundaries the desktop never needs (human clients send one
  request per message; agents send tool loops): helper requests
  (title/compaction) and agent-made turns never see tools, and a tool
  loop that produced imageToolsLoopCap images (config, default 3) stops
  getting them - runaway generation was the original motivation for
  gating. Cap 0 disables the cap entirely; only a positive cap withdraws
  tools - a 0 previously compared >= 0 and switched image tools off on
  EVERY request.

  Image tools default to on (server + cli). Direct replies to an
  assistant image always offer describe_image so the capability cannot
  be denied. Generated images persist to os.tmpdir()/lumo-box-images
  (transient, no retention); the file path streams as a footer AFTER the
  reply and never enters conversation history.
* feat(images): reference delivery for generated images + fabricated-marker guard

  Agent clients (OpenCode) keep assistant replies as history text, so an
  inline base64 data URL sat in their token accounting forever: a handful
  of images blew the context to 116k and triggered repeat client-side
  compaction for content the upstream never charged for.

  - server.imagesDelivery (default reference): the client gets a short
    file-path markdown line (bytes persist in tmp/lumo-box-images, where
    they were already written). data-url keeps the old inline behaviour
    for clients that render images straight from the message.
  - Replay: extractGeneratedImages recognizes file:// references, loads
    the bytes back from disk, and hands upstream the same marker+WireImage
    contract as before. Only paths inside the images dir are honored; the
    id, not the path, selects the file (client text is untrusted).
  - Fabricated markers: stripUnresolvedMarkers removes <lumo-image> ids
    with no resolved image on replay — the model imitates the marker
    pattern from its own history, and dangling ids promised the backend
    images that do not exist (observed fake references in image batches).
  - Fix in extractGeneratedImages: a marker-only echo (image no longer on
    disk) now still converts to the marker instead of returning the raw
    markdown.
* feat(models): advertise live per-model context windows from Proton

  GET /v1/models served one hardcoded CONTEXT_WINDOW (262144) for every
  tier. Clients size their compaction budgets from the advertised window
  (OpenCode trusts context_window from its model config), so every client
  compacted against a phantom — the 'compacted at 150k / 58%' confusion
  and too-late compaction both trace back to this.

  model-windows.ts fetches GET ai/v1/models through the authenticated
  fetch adapter (upstream fetchModels parity, provenance header) and caches
  max_context_length per model id; routes/models.ts serves the live value
  with the old constant as fallback (mock mode, pre-login, endpoint down).
  One refresh per process with a 10-minute retry floor; never throws.

  Also matters for tool-repeat loops: OpenCode compacting against the right
  window loses less history, so post-compaction amnesia loops shrink.
* feat(native): Lumo Code transport parity — system channel, terse, code-mode hint, web-tool collision gate

  Wire-observed Lumo Code 0.5.19 contract, applied to native-mode
  requests:

  - injectInto supports 'system': instructions ride a leading role:'system'
    message instead of being glued into user turns. Native mode always
    resolves to 'system' (with or without tools); legacy keeps first/last
    and the editor toggle is gated to legacy only.
  - terse: shared config (enabled by default, prompt override). Injected
    when the client qualifies per appliesTo, suppressed in JSON mode —
    mirrors Lumo Code's reply-style block.
  - compaction default flipped to enabled; forTools stubs now carry a
    refetch notice so the model re-reads instead of guessing.
  - code-mode hint: when the client advertises an 'execute' tool, a short
    hint (default on, customTools.codeModeHint kill switch) teaches the
    model to discover hidden Code Mode tools instead of guessing.
  - skills.enabled defaults to true (desktop parity).

  Web-tool collision gate (Lumo Code parity): Lumo Code never offers
  Proton's web tools alongside its own web__fetch; OpenCode brings
  webfetch/websearch, so the native web pair became a functional
  duplicate inviting misrouted calls. hasHostWebTools detects
  well-known host web tool names (webfetch, websearch, browser__fetch,
  web__fetch, ...) and client.ts withholds web_search/web_extract when a
  native-mode client ships its own. weather/stock/cryptocurrency have no
  host equivalents and ride along; legacy routing untouched.
* feat(native): rust tool core as THE engine — vendored Proton tool stack, napi facade, degraded boot

  crates/lumo-tools-core vendors Proton's Rust tool engine (desktop
  0.5.10 connector contract) with local deviations maintained as a
  reviewable .patch suite (bash, command_path, connector,
  connector_state, connectors, error, exposure, filesystem,
  hidden_text, path_guard). crates/lumo-tools-core-napi exposes the
  engine to Node via napi (tool listing and execution, connector
  registry, exposure and connector-state surface). The API layer grows
  a native tool-call facade so client tools ride the wire as structured
  tool_calls through the same engine the desktop uses. Without the
  compiled addon the box boots degraded: the legacy JSON-in-text
  transport keeps serving clients. CI gains a rust stage, the crate
  layout is barrel-refactored, and UPSTREAM.md documents the sync
  surface.
* feat(server+config): plain-HTTP API port alongside TLS, config editor rebuilt for predictability

  Two listeners instead of one compromise: the web app needs https
  (WebCrypto secure context) while API clients like Home Assistant
  validate certificates and reject the self-signed one — one TLS listener
  could never serve both. server.apiPort (default 0, needs a restart)
  opens a second, plain-HTTP listener bound to the same host while the
  main listener serves https: browsers keep the secure context,
  HA-class clients talk to the plain port. Only protect that port at the
  network layer: the API key travels unencrypted to whoever can reach
  it. Restart and shutdown paths close both listeners.

  server.apiHttp.enabled (default false, web config editor Server
  category) gates the listener in the editor; server.apiPort appears
  only while the toggle is on, itself gated on TLS being active; Docker
  compose publishes 3004 permanently so the toggle is the only switch
  users need.

  Config editor, rebuilt for predictability — every field sits where a
  first-time user would look:

  - New Skills top-level group, new Terse sub under Models, new
    Connectors > Approvals sub (the timeout gates web app, CLI tool
    loop AND skill scripts), new Tools > Transport sub for
    customTools.mode (was stranded among host/port plumbing).
  - cli.instructions.template rejoined its cliPrompts siblings with
    corrected CLI variable docs (localActions, forLocalActions,
    executors) instead of inheriting the server template's copy.
  - server.instructions.replacePatterns moved next to the template it
    post-processes.

  Dependency graph completed against consuming code, not intuition:
  certFile/keyFile under TLS, webapp and image-tool children, terse,
  executors, log.filePath under target=file, pacing sub-toggles;
  pacing.retry.* un-gated (backoff has no enabled check — the gates
  hid live knobs); approvals.timeoutSec un-gated (no single honest
  parent); browser userDataDir/cdpEndpoint re-parented onto the launch
  branch they actually serve.

  Taxonomy test locks the contract: every leaf path maps to an
  existing category, expertMisc stays empty, all FIELD_DEPENDENCIES
  entries reference real fields (caught one bogus cli.imageToolsLoopCap
  on the way).
* feat(skills): server-side Lumo skills with native tool exposure

  Sync skills from the Lumo account (skill-sync), expose them natively
  as skill_list/skill_run, run the server tool loop with activity
  packets, and alias agent_skill on the wire with human pacing defaults.

  Includes the tool-transport-mode test matrix (legacy vs native
  invariants), upstream-parity details (web search ungated, web_extract
  advertised, cloud skill picker declined server-side), and loop
  hardening: SSOT skill cache, post-login re-bind after a late /auth
  login, exact-name guidance scoped to the Proton family, empty-id
  bounce, and skill-loop truncation.

  Ride-alongs from the same epoch: README ToS/enforcement disclaimer
  plus collapsible config-editor categories, and .gitignore for the
  ai-core workspace symlink.
* feat(storage+sync): upstream type system, indexedDb layer, redux core, DEP-3 patch suite for gate-safe sync

  2026-12 upstream sync window (95849e7..dca07ffb):

  - types: upstream type system ported to lumo-box
  - indexedDb synced to upstream HEAD: new skill stores (putSkill,
    getAllSkills, softDeleteSkill with tombstone/legacyAgentId,
    setSkillLegacyAgentId), generationRecoveryDb (48h TTL generation
    recovery) + localFlagsDb wired into DbApi; indexeddbshim auto-commit
    workarounds preserved and carried into the regenerated
    indexedDb-db.patch
  - redux core ported: slices, sagas, messageHelpers
  - DbApi receives the upstream getMasterKeys callback: a lazy holder
    reading selectMasterKeysBundle from the store once the master key
    has been dispatched, so crash-recovery decryption works (the
    callback was previously absent and generationRecoveryDb threw on
    use)

  All local deviations from upstream captured as the DEP-3 patch suite
  (packages/lumo/patches): applied automatically after every sync run,
  so upstream sync is gate-safe and every divergence is reviewable.
  sync.sh hardened: refuses dirty trees, tsc build gate after syncing
  with rollback on failure.

  Upstream pin moved from 745643b8 (Nov 29) to 359186e6 (Dec 12).
  Delta examined commit by commit: 51 new WebClients commits, all
  UI-side (upsell button config, error boundaries, skeleton loaders);
  wire, headers and lumo-api-client unchanged — nothing to port.
  All 16 patches applied clean, tsc gate green. Sync docs refreshed;
  .lumo workspace dir ignored.
* feat(terse): agentic mode and escape clause — brevity only where it pays

  Terse replies learn a third appliesTo mode, "agentic": the standing
  brevity instruction rides only requests where the client brings its
  own tools[] (agents like OpenCode and Lumo Code, whose many turns
  burn the per-turn output cap). Human-facing clients — voice
  assistants, chat integrations, scripts — never see it, because their
  reply IS the product. "agentic" is the new default; "no-system"
  (only without a client system prompt) and "always" remain.

  The shipped prompt gains an escape clause: "If the request
  explicitly asks for detail, length, or a specific format, honor that
  instead." An explicit user request for a detailed list or a specific
  format therefore beats the standing brevity rule in the same system
  turn — the distinction happens in the instruction itself instead of
  per-client heuristics on the wire (agents and e.g. Home Assistant
  look alike there: both bring tools and system prompts).

  JSON-mode suppression is unchanged. Config schema, defaults, editor
  copy and the gating-matrix tests cover all three modes and the
  escape-clause default.
* feat(tls): https listener for the web app — auto default, self-signed or operator certs

  The proxied web app encrypts end-to-end in the browser with WebCrypto,
  which only exists in secure contexts (https or localhost): plain http on
  a LAN IP shows its Unsupported-browser page on every remote device.

  server.tls.enabled becomes auto/on/off, default auto: https whenever
  the listen host is not loopback (LAN/Docker), plain http on localhost so
  local API clients keep working — Docker boxes serve the web app over
  https out of the box. Empty certFile/keyFile generate a self-signed cert
  on first start (SANs = loopbacks + server.host, 825 days, SHA-256,
  node-forge IP SANs via the ip field so they decode as real addresses);
  setting both serves operator-provided CA files unchanged. Warns in the
  log when reachable without TLS.

  Operational pieces from the same rollout:
  - node-forge is CommonJS: named ESM imports work under vitest/tsc
    transforms but crash at startup in the Docker runtime (SyntaxError:
    Named export md). Import the default and destructure.
  - ensureVaultKey stopped swallowing every getVaultKey failure with a
    misleading 'Key file exists but is invalid' — permission/mount
    failures now surface as what they are; generation only runs when no
    key material exists anywhere.
  - Shift-click on an up-to-date update chip force-re-pulls and recreates
    the container (POST /v1/update?force=1); successful /auth login stays
    on /auth and reloads instead of redirecting into the proxied app over
    plain http (the webappAuto field and its consumers are gone).
* feat(tools): warn the model out of identical tool-call loops

  Agent tool loops close outside the proxy, so a stuck model re-issues
  the exact same call across requests for dozens of rounds while the user
  watches identical commands scroll by. detectRepeatedToolCall walks the
  trailing (tool_call, tool_result) rounds of the history - the one
  funnel every route shares - and injects a stuck warning over the
  non-persisted instruction channel when repeatWarnThreshold (config,
  default 3) identical rounds pile up. The warning never enters
  conversation history.

  Waiting calls are exempt by design: sleep/poll/watch/timeout/until
  idioms legitimately repeat identical calls with identical output until
  the awaited thing flips (CI runs, semantic-release finishing), so those
  never count - in the name or the serialized arguments.

  Also hardens nativeToolResultContent: an empty tool result must not
  travel as empty content. A call whose result the model cannot see gets
  repeated (same failure class already documented and fixed for the
  legacy path); upstream always carries a real content string, so empty
  becomes a single space.
* feat(webapp): Discord and Fluxer links in the sidebar

  The GitHub item in the docked nav gets company: Discord (community
  support, the invite link the README already badges) and Fluxer (project
  support). Both open in a new tab with noopener, same styling contract
  as the GitHub item — icon plus label, aria-label and title for
  accessibility. nav-shell.ts stays the SSOT: the webapp host and the
  box's own pages render the same set.
* feat(webapp): serve the Lumo app same-origin on localhost and LAN IPs

  The proxied web app assumed Proton's subdomain deployment: it derived
  sibling-app URLs by swapping the first hostname label, so on
  127.0.0.1 it fabricated hosts like lumo.0.0.1 (invalid IPv4,
  navigation fails) and logged users out on fresh sessions everywhere
  except the pre-regression lumo.localhost origin.

  Four coordinated pieces:

  - Host gate (webapp.ts): serve only on hosts upstream can handle
    same-origin (localhost, *.localhost, IPs); others get a clear 400
    page. Replaces the old lumo.localhost canonical redirect, which
    broke remote access.
  - Server-side bundle patch (webapp.hostRewrite, default on): wrap the
    compiled getAppHref's domain part in a ternary so sibling-app URLs
    stay on our host; neutralize webpack SRI (empty sriHashes table,
    strip script integrity attrs) so patched chunks load. Fail-open:
    anchor drift means unpatched upstream behavior.
  - URL-prototype clamp (url-clamp.ts, injected before app boot): keep
    URL-object helpers from fabricating hosts via hostname/host setter
    assignment. Navigation sinks cannot be wrapped client-side
    (Location members are [LegacyUnforgeable]).
  - Cookie sanitizer: strip Domain/Secure and downgrade SameSite=None to
    Lax — None without Secure is invalid per spec and browsers silently
    discard it, which was the fresh-login logout loop.

  Also includes the prompt-token estimate recalibration to Proton's real
  count (0.79; single-datapoint calibration, documented in const.ts) and
  execution-based tests pinning every patch contract (patched module
  bodies must parse and evaluate).
* feat(wire): desktop build metadata in x-pm-appversion + wire parity reference

  - x-pm-appversion now carries desktop build metadata exactly like the
    real desktop app: 'web-lumo@5.0.0+<semver>' when a desktop version
    is present, plain web identity otherwise. Upstream merge logic
    (desktopVersionPattern) ported into the config shim; version comes
    from LUMO_DESKTOP_VERSION, launcher defaults it to the current
    lumo-desktop release.
  - docs/wire-parity.md: full wire-protocol reference — desktop app
    (Tauri) vs web app vs lumo-box bridge: detection signals, header
    set, chat-completion body, login/fork flows, identity mapping
    table with file/line references, deliberate gaps (feature_flags,
    answer_now) and debugging recipes. English, AI-friendly.

### Bug Fixes

* fix(auth): decrypt payloadVersion 3 persisted sessions

  Port of upstream ZeroTricks/lumo-tamer 5ccf322 (their fix, verified
  against Proton SSOT before adoption):

  - Vendored @proton/crypto aesGcm.ts marks encryptDataWith16ByteIV as
    DEPRECATED legacy; encryptData (12-byte IV) is the current format.
  - Proton webclients signInWithAnotherDevice forks carry payloadVersion 3
    (fork parameters typed ProduceForkParameters payloadVersion, tests
    pin 3).
  - Their reproduction: v3 blobs failed AES-GCM tag verification because
    session-keys.ts always assumed the legacy 16-byte IV and only bound
    AAD for version 2, so keyPassword was never recovered.

  Fix: version-select IV length (16 for v1/v2, 12 for v3) and AAD
  ('session' for v2 and v3, none for v1). Type widened to 1 | 2 | 3.

  Tests ported with the fix: v3 happy path, v2/v1 legacy regression,
  negative case (v3-tagged legacy-format blob must fail). 4 green,
  suite + tsc clean.
* fix(call-id): preserve empty tool_call/tool_result turns in legacy flatten

  flattenClientToolItems dropped flattened turns with empty content. For
  tool_call/tool_result pairs that means call-without-result (or worse:
  result-without-call) reaching Lumo — the model then repeats the call,
  observed as tool-call loops after '(no output)' results (subagent shell
  Exit-127 loops, repeated web_search bursts in long sessions). Empty
  tool turns now become a single space so the pairing always survives the
  legacy path. Native mode was already safe (passthrough).
* fix(ci): Docker and clippy fallout from the auth refactor and rust stage

  Three CI-stage fixes from the first push attempts:

  - The auth refactor removed browser extraction and the Go SRP login
    paths — src/auth/login/go/ no longer exists — but the Dockerfile
    still built the proton-auth binary from that directory and copied
    it into the runtime image. The go-builder stage and its runtime
    COPY are gone (the golang base image goes with it), along with the
    dead auth.login.* config-editor entries, host-only key and the
    integration test asserting 403 for auth.login.binaryPath (the
    setting no longer parses, so the PUT now correctly fails with 400
    like every other unknown field).
  - cargo clippy -D warnings tripped two lints the squashed connector
    work could not see locally: an unused import and four manual
    iter().any membership checks (manual_contains wants
    sources().contains(&...)). Behavior identical: fixed order
    mail,web,shell,service, each name at most once.
  - The Docker rust-builder copies only crates/, but lumo-tools-core
    reaches into packages/lumo-webview at compile time: catalog.rs
    embeds src/shared/connector-catalog.ts (the connector catalog stays
    one source of truth with the web UI) and oauth.rs embeds
    src/static/images/lumo-mark.svg for the OAuth callback page. Both
    files are now copied into the rust-builder stage.

  Verified with a full image build (musl, RUSTFLAGS -crt-static) and a
  container smoke test: build succeeded, server boots, TLS listener up,
  auth gate answers 401 for unauthenticated /health — same posture as
  the production slots.
* fix(config): coerce legacy tls.enabled booleans instead of rejecting them

  tls.enabled became an auto/on/off enum without a migration path: a
  config.yaml carrying the previous schema's enabled: true failed
  validation and crash-looped the container on upgrade - observed on a
  production box after pulling the new dev image. Booleans now coerce to
  their old meaning (true -> on, false -> off) during validation.
* fix(config): enable server web search by default (desktop parity)

  The desktop-parity decision made server.enableWebSearch true, the README
  and custom-tools docs already document it as on-by-default, but the
  defaults yaml was never flipped - the docs have lied since February.
  Server default is now true like the Lumo website; the CLI keeps false.
  Editor copy rewritten: tools ride every request, the toggle is the
  single budget control, no intent gating.
* fix(deps+docker): clear the tar criticals and zod high; make the musl rust-builder actually build cdylibs

  Dependabot/Audit:
  - The tar advisory pile (14 open alerts incl. the critical DoS
    CVE-2026-59873, needs >=7.5.19; hardlink traversal series, needs
    >=7.5.7) all sat on tar@6.2.1, reached only through
    indexeddbshim@16 -> websql-configurable@3 -> sqlite3@5 -> node-gyp@8 ->
    cacache -> tar@^6. tar 6.x is EOL (no fix ever). indexeddbshim@19 wires
    websql-configurable@4 (better-sqlite3) so the whole tar@6 subtree is
    gone; everything else already resolved to tar@7.5.22 (patched).
  - zod <4.6.6: memory exhaustion validating oversized constrained
    collections (high) - direct dep, floor raised to ^4.6.7.
  - Result: 0 critical/high on prod deps. Full suite 1045 green, tsc clean.

  Docker rust-builder (first CI run of the rust stage caught it - the
  stage had never built in CI before this branch):
  - cargo refused the napi cdylib on x86_64-unknown-linux-musl with
    "target does not support these crate types". Root cause (per
* fix(security): audit hardening — host-only settings gate, revocable UI sessions, container hardening, pre-auth body gate

  Audit findings F3-F10, M2, S1-S5, K2-K4:

  - Host-only settings gate (F3): server.behindProxy, connector arming
    (filesystem roots/read/write, bash enabled/policy) can no longer be
    written from a web session. /v1/config and the bridge's
    save_app_settings now share one HOST_ONLY list via
    SETTING_KEY_TO_HOST_ONLY_PATH, closing the side door where the
    bridge refused values /v1/config still accepted.
  - UI sessions (F5): the old cookie was HMAC(apiKey, constant) —
    offline brute-forcable against the key, valid forever, revocable
    only by rotating the key. Sessions are now opaque 128-bit random
    tokens in a process-global store: expiring (server-enforced),
    revocable on logout, nothing derivable from the API key.
  - Pre-auth body gate: request bodies are not read before the API key
    verifies; attempt limiting keys on stable identity.
  - Container + exposure: Dockerfile/compose hardening, the proxied
    app's frame/CSP exposure tightened (upstream CSP kept and
    retargeted, not loosened), fs_search path pruning via the new
    path_guard in lumo-tools-core.
  - tests: raw-HTTP helper plus integration suites pin the settings gate
    and the webapp access posture.
* fix(sync): survive remotely deleted spaces and dead IDB transactions

  Hardening of the sync path, one incident class per part:

  - spaces deleted remotely (e.g. in the webapp mid-session) previously
    left a dead local->remote mapping that 2501-looped every push
    forever. Reconcile now heals it: the fetch adapter maps 2501 on
    /spaces/ to a 404 (no retry storm), the remote id is recovered from
    the failing URL, and init.ts cascades the local space deletion like
    the tombstone path; findOrCreateSpace recreates the project space
    fresh on the next request. An hourly pullSpaces acts as backup.
  - a push saga hitting an indexeddbshim auto-committed shared
    transaction threw TransactionInactiveError which escaped the saga,
    surfaced as unhandledRejection and killed the whole process
    (box.ts fatal handler). StoreOperations now heal dead transactions
    (shim flag check + error-driven retry on a fresh tx), the saga
    middleware logs errors instead of exiting, and the root saga is
    supervised (restart after 5s).
  - OpenCode's internal title-summarize request (its own title prompt as
    the only user message) previously hashed into a second junk
    'New Conversation' chat per session; both routes now route it
    stateless.
* fix(tokens): use Proton's real prompt_tokens, estimate only as fallback

  The usage SSE chunk carries Proton's real prompt_tokens (and
  total_tokens with prompt_tokens_details.cached_tokens) — visible in
  production logs. Until now client.ts overwrote the real value with the
  byte-based estimate, discarding the only ground-truth signal Proton
  sends. Now the real value passes through; the estimate fills the gap
  only when the chunk carries none. While both exist, a debug log line
  records real vs estimated with the ratio, giving the calibration a
  measurement series from real traffic instead of overflow datapoints.

  toOpenAIChatUsage prefers the backend's total_tokens when present and
  only sums itself for estimated values. Fallback calibration constant
  (0.79) kept, now marked as fallback-only.
* fix(tools): never-blank tool results + evidence-based repeat guard; harden sync.sh

  Tool-call repeat loops (grep no-match, permission denied, file not found)
  had a structural cause on the wire: lumo-box passed empty tool results
  through as a single blank space, which the model repeatedly re-issued the
  call for. The desktop app never sees this because its tool loop guarantees
  a named result via missingResultFor (lumo-api-client core/client.ts).

  - call-id.ts: emptyToolResultContent ports the missingResultFor mechanic
    verbatim ('The X tool returned no result. Try again.'); both native and
    legacy mode swap it in for empty/whitespace-only results.
  - repeat-guard.ts: rebuilt as result-aware detection. Classification reads
    result semantics hosts already emit ('(no output, exit code 0)',
    'exit code 1', 'No such file or directory', 'still in progress'):
    actionable results (empty-success, failure, uniform success) make the
    repeat warn-worthy; inconclusive ones (waits on CI/releases) are exempt
    by classification, no longer by brittle name+args regex. Argument
    comparison is normalized JSON (key-order-safe), the tail walk tolerates
    parallel batches and interleaved text turns, and waiting tools are
    matched on the NAME only.
  - buildStuckWarning: evidence over verdict — states the observation,
    attaches the last result VERBATIM so the model can judge false flags
    itself; the classified kind stays internal (logging only) so a
    misclassification cannot poison the instruction.
  - config: repeatWarnThreshold restored (schema + defaults + editor copy).
  - token-estimate: upstream parity — images count flat 2,000 tokens each
    (IMAGE_TOKEN_ESTIMATE, llm/requestContextUsage.ts) instead of zero
    after subtracting base64 payload chars.

  sync.sh hardening after the 2026-12-10 full sync produced 238 tsc errors
  across 20 intertwined files (artifacts/tool_call_id/masterKeyState
  refactors we have no shims for yet):
  - refuse to run on a dirty tree (conflict resolution needs a clean base
    and an attributable diff)
  - build gate: tsc --noEmit after syncing; on failure the pin is restored
    and the rollback path is printed, so the repo is never pinned to a
    commit it cannot build against
* fix(webapp): serve nav mount as external script — CSP blocks inline

  The docked sidebar in the proxied Lumo app rendered as an empty grey
  bar. Root cause: nav-rail.ts injected the mount as an INLINE
  <script> (textContent = NAV_MOUNT_JS), but the proxied app's CSP
  (script-src 'self' + one upstream hash, kept and retargeted per audit
  F6) forbids inline scripts — the mount never executed, so

### Documentation

* docs: audit sweep — fix wrong facts, remove dead intentGated key, desktop-parity web search default

  Findings from a full docs-vs-code audit (README, docs/, config comments,
  editor copy) executed before the dev release; fixes verified against source:

  Wrong facts fixed:
  - Skill tools were documented as skill_list/skill_run; the real family
    (upstream skillTool.ts contract) is use_skill / read_skill_file /
    execute_skill_script. README, custom-tools.md, opencode.md, config
    comment and the skillsConfigSchema doc-comment updated; the catalogue
    (system-turn injection, names private) is now described accurately.
  - "Image tools were removed from this fork" — false; they exist behind
    server.enableImageTools. Sentence replaced with a pointer to images.md.
  - Token estimation docs claimed "Proton doesn't report input tokens" and
    a 0.435 calibration. Since the real-prompt_tokens fix the estimate is
    fallback-only and calibrated 0.79 (~5.06 bytes/token). Fixed in
    config.defaults.yaml, const.ts, config.ts, token-estimate.ts and the
    /config editor copy.
  - KNOWN_NATIVE_TOOLS list in custom-tools.md missed web_extract and the
    image tools; web_extract also added to the native-tools table.
  - UPSTREAM.md pin annotation said "release 0.5.10, 2026-11-26" while
    the pin is 8009991 = 0.5.11 (2026-12-01, verified via GitHub). Fixed,
    and sync-tools-core.sh now rewrites hash AND version/date annotation
    from the cloned repo so they can't strand again.

  Dead config key removed: skills.intentGated promised intent-gated skill
  offering in schema/editor copy/docs, but augmentWithSkillTools never read
  it. Removed everywhere (schema, defaults, editor copy, tests, docs) —
  same deliberate call as the earlier web-search intent-gate removal, which
  starved skill-driven research. Docs now state: skills ride every
  native-mode request carrying tools[].

  Desktop-parity default: server.enableWebSearch flips to true (API
  matches the desktop app's default-on search; the toggle stays the single
  budget control, no intent gating). CLI stays false. README/custom-tools
  sections rewritten to describe the actual always-offer behavior.

  Executable design note: a lumo-client test pins that a stream without
  a usage chunk leaves result.usage undefined — the mock pipeline never
  emits usage by design, so a mock box showing no usage is not a
  prompt_tokens regression; the real passthrough is covered against the
  real wire shape elsewhere.

  Stale docs refreshed:
  - Context window: /v1/models advertises LIVE per-model windows from
    Proton (262144/26214 fallback); README/models/opencode/openclaw/api
    updated, hardcoding advice softened.
  - tool_choice instruction enforcement marked legacy-only (native mode
    passes the wire field, none drops tools[]).
  - "How Custom Tools Work" + "Instructions Template" sections marked as
    the legacy transport's protocol.
  - development.md project tree: crates/ (rust engine + napi), src/
    connectors|skills|proton|schedules|webapp, model-windows.ts, session
    -keys.ts, rclone restored (dir still exists); token-estimate.ts
    described as fallback. Release examples made generic (v1.0.0 era).
  - api.md endpoint table: images endpoints, auth sign-in flow, ui-login,
    webapp-signin mount, restart/shutdown added; sign-in params corrected
    against the router (POST start, GET status ?id=, /webapp-signin/
    start|auto|handoff).
  - Mock scenario lists completed (nativeClientToolCall, skillToolCall,
    mixedClientSkillCall, imageGeneration).
  - upstream.md map: crates/lumo-tools-core row added (the authoritative
    "where does Proton code live" table now covers the Rust sync surface).
  - Webapp host-gate noted in README's web-app bullet; cloud skill-picker
    declines documented in custom-tools.md execution safety.

  Verification: tsc clean, 1044 tests green (4 new session-keys tests from
  the prior commit included). config.defaults.yaml stays schema-identical
  minus the removed key (validated by the config tests).
* docs(readme): install-first restructure, reference outsourced to docs/

  README.md halves to a quick-start front (install, first login, API
  key guidance, security warnings, getting-started with the supported
  agent clients and the client sandbox); the reference material moves
  into docs/ — new models.md, pacing.md and security.md pages plus
  expanded api.md and images.md cover tiers/thinking mode, request
  pacing, and the security posture in depth.

## [1.0.0](https://github.com/banter240/lumo-box/compare/v0.10.1...v1.0.0) (2026-11-23)

### ⚠ BREAKING CHANGES

* rename to lumo-box (breaking: CLI command, env vars, storage keys)

* chore!: rename to lumo-box (breaking: CLI command, env vars, storage keys)

  Product name lumo-tamer -> lumo-box, CLI command -> lumo_box (bin),
  LUMO_TAMER_* / LUMO_HOME / LUMO_CONTAINER_NAME / LUMO_VAULT_KEY_FILE
  env vars -> BOX_* / BOX_HOME / BOX_CONTAINER_NAME / BOX_VAULT_KEY_FILE,
  UI cookie lumo_tamer_ui -> lumo_box_ui, localStorage keys -> lumo-box-*.

  Migrations for existing installs: keychain service lumo-tamer is read
  and re-saved under lumo-box on first unlock; config exports tagged
  lumo-tamer-config stay importable.

  Kept: ZeroTricks/lumo-tamer provenance (README fork lines, CHANGELOG,
  packages/ vendored trees), Proton service env names (LUMO_API etc.).

### Features

* feat(api): native tools mode with real function calling

  Client tools[] ride the request as real function schemas and tool calls
  stream back as delta.tool_calls for streaming clients; a legacy
  text-protocol transport stays available as a config rollback for
  clients that cannot consume native function calling.
* feat(auth): single sign-in and canonical host for the proxied web app

  The /auth login produces the app session via a server-side fork push,
  so the proxied web app needs no second login; the app is served from a
  canonical host so its session scoping stays intact.
* feat(cli): tool loop over the shared connector registry

  The interactive CLI executes tool calls from any backend through the
  same connector registry the API uses, streaming native client tool
  calls back to the model instead of flattening them into text.
* feat(webapp): desktop-parity skills bridge, self-heal sign-in, nav and theme fixes

  Skills: bundles synced by the web app land in a validated, size-limited,
  account-isolated plaintext cache and execute through the shell
  connector approval gate with a literal argument vector - the same IPC
  contract as the official desktop app (skill_sync_bundle /
  skill_execute_script / skill_cache_retain).

  Webapp UX: a guest shell with a live server session self-heals into the
  signed-in app (throttled to one attempt per 60s); /webapp-signin mounts
  unconditionally; the docked sidebar gains auth/update status chips and
  a theme toggle that cycles light/dark/system; server pages boot with
  the effective theme.

  Docs: native tool transport, context window, single sign-in, disabled
  backends.
* feat(webapp): proxied lumo web app with vendored desktop bridges

  Serve the official Lumo web app through this server behind
  webapp.enabled: a request-level proxy for the app bundle plus a docked
  sidebar (nav shell) injected into both server pages and the proxied
  app. Desktop-parity bridges from lumo-desktop (Tauri IPC surface) are
  vendored and reimplemented where the transport differs. Login works
  against the real server through the packaged login page.

## [0.10.1](https://github.com/banter240/lumo-tamer/compare/v0.10.0...v0.10.1) (2026-11-15)

### Bug Fixes

* fix(config-editor): describe every field and gate children behind their toggles

  Fields the /config page could not describe fell back to "See
  config.defaults.yaml and docs/config.md.": the three new compaction
  keys and recovery's holdWindowChars had no copy entry at all. Every
  one of the 126 fields now carries a real hint in the pacing/metrics
  house style, and compaction got its own sidebar category instead of
  spilling into Server > General.

  Dependency chains were equally inconsistent: metrics and updates hid
  their children behind their master toggle, but pacing, autoRefresh,
  wakeword, mock, and the localActions tree showed every knob
  unconditionally. All conditional fields are registered now, and the
  visibility rule cascades — turning a group off collapses its
  sub-groups too, instead of leaving orphaned grandchildren behind.

## [0.10.0](https://github.com/banter240/lumo-tamer/compare/v0.9.0...v0.10.0) (2026-11-15)

### Features

* feat(compaction): stub old tool results before sending

  Agent clients re-send the whole conversation on every request, and
  old tool results dominate the prompt. compactTurns stubs those
  outside the recent window to a one-line "[output of N chars omitted]";
  the recent window stays byte-identical and nothing persisted moves.
  Off by default; server.compaction in config.yaml, shared like pacing.
* feat(images): OpenAI-compatible /v1/images endpoints

  POST /v1/images/generations and /v1/images/edits, for OpenAI-style
  clients. Both run the native generate_image / edit_image tools over a
  synthetic single-turn chat; the b64_json is taken from the streamed
  generated-image markdown, because the persisted reply keeps only
  <lumo-image> markers. Gated on enableImageTools, base64 data URLs
  only, completions counted in lumoCompletionsTotal.
* feat(metrics): expose remaining Lumo allowance as gauges

  The final usage chunk carries the remaining allowance per bucket and
  the billed category; both were logged and dropped. They are now
  gauges on /metrics: lumo_remaining_limits{bucket} and
  lumo_applied_limit_category (1=lite, 2=max, 3=images), set as each
  stream completes.

### Bug Fixes

* fix(client): retry transient stream errors and stop mid-task stalls

  Proton can answer 200 and still fail inside the stream with "timed
  out waiting for capacity" — the whole agent task died with it.
  Completions now retry those through the pacing backoff, re-slotted
  through the scheduler like any other request, and never once anything
  was streamed to the client. Around it, three stall patterns: image
  tool arguments written as text bounce once with the tools re-offered,
  French announcements with the pre-colon space ("Je vérifie :") are
  caught, and agent-made user turns (compaction checkpoints, shell
  notices, instruction banners) no longer pass as real requests. The
  three bounce paths share one helper.
* fix(images): offer attachment tools only on the direct reply to the image

  Tool-loop steps re-send the same history, so after a screenshot
  arrived describe_image stayed advertised and Lumo kept re-describing
  it instead of continuing the task. Attachment tools are now offered
  only on the direct reply to an image turn.
* fix(images): validate magic bytes against the declared MIME type

  parseImageUrl took the declared MIME type at face value; a payload
  claiming to be a PNG travelled as one. The sniffed magic bytes must
  now agree with the declaration, and payloads that are no supported
  image format are rejected outright.
* fix(tools): run tool calls written under markdown headers or bare blocks

  In those turns Lumo did write its tool call, but as prose: under a
  markdown title like **user:shell**, or as a bare arguments object
  with no tool name at all. Neither shape executed, so agent loops
  stalled until the user said continue. The detector now picks up both,
  infers the missing name from the declared tool signatures, and
  unpacks JSON arrays of parallel calls.

### Documentation

* docs(readme): centered header with live Discord and Fluxer badges

## [0.9.0](https://github.com/banter240/lumo-tamer/compare/v0.8.0...v0.9.0) (2026-11-14)

### Features

* feat(config): configurable coach-announce hold window
* feat(pacing): human-like request pacing with jitter, bursts, and backoff

  Space out every outgoing Proton completion (chat, title, bounces,
  tool-result continuations) so agent tool loops don't dispatch
  back-to-back:

  - skewed jitter (mostly short, rare long waits), minimum interval
    with its own jitter, rare long "got distracted" pauses
  - simulated reading/typing pauses sized by the previous reply and the
    outgoing message, with per-request speed variance and occasional
    skips so timings don't correlate perfectly with message sizes
  - burst-aware spacing: relaxed interval inside an active exchange,
    resume delay after idle
  - processing pause for machine-fed turns (bounces, tool results):
    nobody types those, so they pay a short uniform pause instead of a
    length-scaled typing pause
  - night-time multiplier during quiet hours
  - exponential backoff with jitter on retryable Proton errors (429/5xx)
  - pacing metrics: wait histogram, paced/immediate counter, retry counter

  All knobs live under a shared `pacing:` config section (overridable
  per server/cli), surfaced in the /config editor.

### Bug Fixes

* fix(web-ui): hide the UI-lock button for local requests

  The lock button clears the unlock cookie, but requests from this
  machine are trusted without a key (loopback), so on localhost it was a
  no-op carousel: lock -> /ui-login -> key -> back to a UI that was
  never locked. htmlPage now takes localUi and serves the button (and
  its /ui-logout binding) only to non-local requests.

## [0.8.0](https://github.com/banter240/lumo-tamer/compare/v0.7.1...v0.8.0) (2026-11-11)

### Features

* feat(web-ui): lock button to clear the unlock cookie

  POST /ui-logout (idempotent, CSRF-guarded) plus a header button clear
  the UI session cookie, so the next page load asks for the API key
  again instead of staying unlocked for 30 days.

  createAttemptGate gains success(ip), called after a correct UI unlock
  and after a successful Proton login: only failures accumulate now, so
  legitimate device unlocks no longer lock each other out.

## [0.7.1](https://github.com/banter240/lumo-tamer/compare/v0.7.0...v0.7.1) (2026-11-10)

### Bug Fixes

* fix(security): keep the web UI and conversation content on this machine

  A security and privacy pass so the proxy does not weaken what Proton
  promises for Lumo (no logs, zero-access history, U2L encryption).

  - server.host defaults to 127.0.0.1 (LUMO_TAMER_HOST override; the
    Dockerfile sets 0.0.0.0 so published ports keep working). Startup
    logs the listen address and warns on exposure with a weak setup.
  - UI routes (/config, /logs, /auth, /health, /metrics) no longer skip
    the API key: loopback requests with a localhost Host header pass;
    other devices authenticate once via /ui-login (HttpOnly,
    SameSite=Strict cookie holding an HMAC of the key, never the key).
    Bearer still works everywhere, now compared in constant time.
  - CSRF and DNS-rebinding protection: state-changing UI requests with
    a cross-site Sec-Fetch-Site or foreign/null Origin are refused;
    unlock redirects accept same-origin paths only.
  - Host-only settings (updates.repository, updates.dockerSocket, auth
    binary/browser paths, vault/log/dump/db paths, log.messageContent,
    server.host) are editable only in config.yaml. PUT /v1/config
    refuses them (403), import skips them. Breaks the API-key-to-
    host-root chain (repository + /v1/update with docker.sock mounted).
  - docker-compose.yml no longer mounts /var/run/docker.sock by default.
  - contentForLog() hides content-bearing log fields (tool arguments,
    results, CLI queries, detector snippets) unless messageContent is on.
  - Google Fonts import removed (local Inter or system UI font).
* fix(tools): only offer image and web tools when the user asks for them

  Image tools: offered only when the latest real user message asks for a
  picture, attaches one, or follows up on an assistant image; never on
  title/compaction helper requests, bounces, or tool-loop steps after an
  image was generated. Only the tool the message calls for is offered
  (generate / describe / edit), so an attached screenshot no longer gets
  edited unprompted.

  Web tools: unchanged in plain chat; on agent requests (client tools)
  offered only when the user asks for something online, so tool-loop
  steps no longer fire off-topic searches.

## [0.7.0](https://github.com/banter240/lumo-tamer/compare/v0.6.0...v0.7.0) (2026-11-09)

### Features

* feat(api): proxy core, instructions modules, privacy masking

  Shared request-prep drives both OpenAI routes: userish validation, tool
  choice preparation, injected instructions with per-module toggles,
  reduced cold-start refusals. response_format/json mode support, reply
  recovery fixes, deterministic conversation ids, privacy dump masking
  for the API dump, conversation store hardening, richer mock scenarios,
  listen helper for integration tests.
* feat(app): settings editor, portable config, env overrides

  Full /config editor with sub-categories, sort drop-in modules below base
  prompts, compiled and tested inline scripts. Portable JSON export and
  import. Port and vault-key env overrides with config.yaml hot reload,
  no YAML line folding, LUMO_HOME support, safer proxy defaults and the
  app const/enum SSOT feeding schemas and editor copy.
* feat(auth): password login page, desktop sign-in, sidecar auth

  Lumo-scoped /auth page with SRP password flow, Proton desktop sign-in,
  sidecar login, collapsed login paths. Logout drops the vault even when
  Proton revoke fails; auth-required errors carry a reachable /auth URL.
  Rate-limited config saves, token refresh hardening, vault atomic write
  follows symlinks, Go login CLI fixes including Windows binaryPath.
* feat(cli): interactive prompt and instructions builder

  Interactive CLI prompt; the instructions builder moves from the
  misleading message-converter.ts name to instructions.ts, imported by
  cli/client.ts.
* feat(images): vision input, generation, and editing

  Send image input (vision) to Lumo U2L-encrypted with strict base64
  validation and image bytes excluded from the token estimate. Native
  image generation and editing (generate/edit/describe_image), decrypted
  in the proxy and streamed as markdown data URLs; image tools are only
  offered on turns that involve images.

  Co-authored-by: aloizwinters-glitch <324018590+aloizwinters-glitch@users.noreply.github.com>
* feat(logging): live /logs page backend with redaction

  Redacted ring buffer broadcasting structured logs to the web UI;
  log-redact strips login credentials and secrets, tested against
  realistic field sets. Verbosity stays governed by log.level, message
  content logging remains opt-in.
* feat(lumo-client): completion core refinements

  Per-request trace anchors (tier, turns, images, encrypted, requestId)
  pair with the tool detector stream logs, bounce-once guard for dead tool
  call announcements, response-chunk accumulation in one place, single
  resolveChatModel tier mapping via LUMO_MODEL_TIERS.
* feat(models): Apertus 1.5, thinking variants, reasoning effort mapping

  Apertus 1.5 with alias canonicalization, auto-advertised -thinking
  variants via autoVariants, minimal/xhigh/default reasoning_effort
  values mapped onto Lumo's high/none. Prompt-token estimation
  rebaselined so factor 1.0 is the tuned value.
* feat(tools): robust streaming tool detection

  Fences open only at line start or before a JSON payload, lone and inline
  closers are never emitted, fenced calls survive fences inside payload
  strings. Lenient parser decodes JSON escapes, jammed tool JSON is split
  and repaired, unknown client tools are counted and escalated to warn so
  retry loops surface. flattenToolItem is the single OpenAI-to-Lumo tool
  mapping, choice instructions and announce/extract modules included.
* feat(updates): git and docker self-update with channel switching

  docker.sock self-update prunes old images after a successful recreate,
  git self-update covers bare checkouts, optional GitHub PAT for release
  checks, stable/dev channel switching with downgrade warnings. Stale
  dist is rebuilt on respawn, the listen port is released before restart,
  and /health surfaces the build commit plus a staleness flag on the
  single semver comparator.
* feat(web-ui): served web UI with toasts, auth chip, live log feed

  Click-to-copy toasts (errors linger), global auth status chip with
  sign-out detection, vertical sidebar on narrow screens, compact toolbar
  with searchable type=search settings, log feed with internal scrolling,
  theme toggle without DOM wipe, number input guards, build commit in the
  header, single __ltToast implementation for all bind scripts.

### Bug Fixes

* fix(app): register fallback store in mock mode

  In initializeMock(), when useFallbackStore is true the else-branch
  called getFallbackStore() but never registered it as the active
  conversation store via setConversationStore(). This left the
  activeStore singleton null, so APIServer.getDependencies() threw
  'ConversationStore not initialized - call initializeConversationStore()
  first' on startup, causing a crash loop in mock mode.

  Wrap the call in setConversationStore(), mirroring the primary-store
  branch above.

### Documentation

* docs: fork documentation overhaul

  README rewritten against current code, new docs for /config settings
  and the update system, authentication/opencode/local-actions guides
  updated through the full audit sweep.
