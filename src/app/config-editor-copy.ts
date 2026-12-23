/**
 * Human copy for /config: one entry per YAML path.
 * Prefix/suffix rules fill in CLI variants and executor rows.
 */

import {
  APP,
  APP_GITHUB_URL,
  AUTH,
  DOCKER_UPDATE,
  ENUMS,
  GITHUB,
  PORTS,
  TOKEN_ESTIMATE,
  UPDATES,
} from "./const.js";
import { LUMO_MODEL_TIERS } from "../lumo-client/model-tier.js";

export interface ConfigExample {
  label: string;
  value: string;
}

export interface ConfigCategory {
  id: string;
  title: string;
  blurb: string;
  parent?: string; // if set, this is a sub-category shown indented under its parent
  /** Top-level group label: renders as a non-clickable section divider in
   * the sidebar. Omit to keep appending to the previous group. */
  group?: string;
}

export type FieldKindOverride = "secret" | "json";

export interface FieldCopy {
  label?: string;
  hint?: string;
  more?: string;
  examples?: ConfigExample[];
  choices?: readonly string[];
  kind?: FieldKindOverride;
  noDefault?: boolean;
}

/** Sidebar groups on /config, ordered by priority for a normal user:
 * setup first (Sign-in, Server), then daily knobs (Models, Tools, Conversations,
 * Commands, Prompts), then maintenance (Logging, Updates), niche surfaces (CLI),
 * and Expert last. Every main category has at least one sub.
 * Rule: main categories with subs show no own fields; clicking the parent aggregates all children. */
export const CONFIG_CATEGORIES: ConfigCategory[] = [
  // Setup
  {
    id: "auth",
    title: "Sign-in",
    blurb: "How this server authenticates with Proton.",
    group: "Setup",
  },
  {
    id: "authGeneral",
    title: "General",
    parent: "auth",
    blurb: "Sign-in method selector.",
  },
  {
    id: "refresh",
    title: "Token Refresh",
    parent: "auth",
    blurb: "Keep Proton tokens fresh for long sessions.",
  },
  {
    id: "server",
    title: "Server",
    blurb: "HTTP surface: port, API key, and request limits.",
    group: "Setup",
  },
  {
    id: "serverGeneral",
    title: "General",
    parent: "server",
    blurb: "Listen port, API key, request size limits.",
  },
  {
    id: "metrics",
    title: "Metrics",
    parent: "server",
    blurb: "Prometheus /metrics endpoint and runtime counters.",
  },
  {
    id: "webapp",
    title: "Lumo Web App",
    blurb:
      "Experimental passthrough for the official Lumo web app (webapp.enabled).",
    group: "Setup",
  },
  {
    id: "webappGeneral",
    title: "General",
    parent: "webapp",
    blurb: "Passthrough switch and upstream.",
  },
  {
    id: "webappSchedules",
    title: "Schedules",
    parent: "webapp",
    blurb: "Server-side schedule runner for the proxied app.",
  },
  {
    id: "connectors",
    title: "Connectors",
    blurb:
      "Tool backends (filesystem, bash, browser) for the web app AND the CLI. Off by default.",
    group: "Setup",
  },
  {
    id: "connectorsFilesystem",
    title: "Filesystem",
    parent: "connectors",
    blurb: "Read and edit files in allowed directories.",
  },
  {
    id: "connectorsBash",
    title: "Bash",
    parent: "connectors",
    blurb: "Run shell commands through configured executors.",
  },
  {
    id: "connectorsApprovals",
    title: "Approvals",
    parent: "connectors",
    blurb: "How long the box waits when a tool needs your approval.",
  },
  {
    id: "skills",
    title: "Skills",
    blurb: "Server-executed skills synced from your skill sources.",
    group: "Setup",
  },
  {
    id: "skillsGeneral",
    title: "General",
    parent: "skills",
    blurb: "Enable skills and how often they refresh.",
  },
  {
    id: "pacing",
    title: "Pacing",
    parent: "server",
    blurb: "Human-like request spacing: jitter, pauses, bursts, backoff.",
  },
  {
    id: "compaction",
    title: "Compaction",
    parent: "server",
    blurb: "Stub old tool results in re-sent histories. Off by default.",
  },
  // Daily use
  {
    id: "models",
    title: "Models",
    blurb: "Lumo tiers and reasoning defaults.",
    group: "Daily use",
  },
  {
    id: "modelTiers",
    title: "Tiers",
    parent: "models",
    blurb: "Model names, default tier, aliases.",
  },
  {
    id: "reasoning",
    title: "Reasoning",
    parent: "models",
    blurb: "Thinking effort defaults.",
  },
  {
    id: "terse",
    title: "Terse Replies",
    parent: "models",
    blurb: "Nudge Lumo to answer shortly when no system prompt sets a style.",
  },
  {
    id: "tools",
    title: "Tools",
    blurb: "Native Proton tools and custom (JSON) tool integration.",
    group: "Daily use",
  },
  {
    id: "toolsGeneral",
    title: "General",
    parent: "tools",
    blurb: "Web search, image tools, and the custom tool master switch.",
  },
  {
    id: "toolsTransport",
    title: "Transport",
    parent: "tools",
    blurb: "Native vs. legacy tool transport and the Home Assistant module.",
  },
  {
    id: "routing",
    title: "Routing",
    parent: "tools",
    blurb: "Coexistence of native and custom tools.",
  },
  {
    id: "recovery",
    title: "Reply Recovery",
    parent: "tools",
    blurb: "Bounce malformed tool calls and thinking loops.",
  },
  {
    id: "chats",
    title: "Conversations",
    blurb: "Thread storage and Proton syncing.",
    group: "Daily use",
  },
  {
    id: "chatStorage",
    title: "Storage",
    parent: "chats",
    blurb: "Database path, fallback store, and ID derivation.",
  },
  {
    id: "sync",
    title: "Proton Sync",
    parent: "chats",
    blurb: "Mirror conversations to Proton servers.",
  },
  {
    id: "commands",
    title: "Commands",
    blurb: "Slash commands and optional spoken wakeword.",
    group: "Daily use",
  },
  {
    id: "commandsGeneral",
    title: "General",
    parent: "commands",
    blurb: "Enable commands and configure the wakeword.",
  },
  {
    id: "prompts",
    title: "Prompts",
    blurb: "Instruction text Lumo sees and injection points.",
    group: "Daily use",
  },
  {
    id: "promptsGeneral",
    title: "General",
    parent: "prompts",
    blurb: "Fallback prompt, JSON-format nudge, and injection point.",
  },
  // Maintenance
  {
    id: "logs",
    title: "Logging",
    blurb: "Log levels, destinations, and privacy settings.",
    group: "Maintenance",
  },
  {
    id: "logsGeneral",
    title: "General",
    parent: "logs",
    blurb: "Log verbosity, file output, and message privacy.",
  },
  {
    id: "updates",
    title: "Updates",
    blurb: "GitHub release checks and Docker self-update.",
    group: "Maintenance",
  },
  {
    id: "updatesGeneral",
    title: "General",
    parent: "updates",
    blurb: "Release channel, repository, check interval.",
  },
  {
    id: "docker",
    title: "Docker Self-Update",
    parent: "updates",
    blurb: "Docker socket access and auto-apply settings.",
  },
  // Niche surfaces
  {
    id: "cli",
    title: "CLI",
    blurb: "Desktop lumo_box CLI only.",
    group: "Niche surfaces",
  },
  {
    id: "cliGeneral",
    title: "General",
    parent: "cli",
    blurb: "Log level and web search for local chats.",
  },
  {
    id: "cliActions",
    title: "Local Actions",
    parent: "cli",
    blurb: "bash/read/edit blocks the CLI may run locally.",
  },
  {
    id: "cliPrompts",
    title: "Instructions",
    parent: "cli",
    blurb: "Instructions the CLI injects before your message.",
  },
  // Internals
  {
    id: "expert",
    title: "Expert",
    blurb:
      "Vault paths, mock mode, raw templates, internals. Leave these alone.",
    group: "Internals",
  },
  {
    id: "expertVault",
    title: "Vault",
    parent: "expert",
    blurb: "Encrypted token storage and its key material.",
  },
  {
    id: "expertMock",
    title: "Mock Mode",
    parent: "expert",
    blurb: "Canned Proton responses. Development only.",
  },
  {
    id: "expertTemplates",
    title: "Raw Templates",
    parent: "expert",
    blurb: "Handlebars templates and regex replace patterns.",
  },
  {
    id: "expertDump",
    title: "API Dump",
    parent: "expert",
    blurb: "One JSON line per Proton API call, no auth headers.",
  },
  {
    id: "expertCompaction",
    title: "Token Estimation",
    parent: "expert",
    blurb: "Compaction token estimate factor for OpenCode sessions.",
  },
  {
    id: "expertExecutors",
    title: "CLI Executors",
    parent: "expert",
    blurb: "Language-to-command map for CLI code blocks.",
  },
  {
    id: "expertMisc",
    title: "Miscellaneous",
    parent: "expert",
    blurb: "Anything that fits nowhere else. Usually safe to ignore.",
  },
];

const LOG_LEVELS = ENUMS.LOG_LEVELS;
const LOG_TARGETS = ENUMS.LOG_TARGETS;
const INJECT_INTO = ENUMS.INJECT_INTO;
const AUTH_METHODS = ENUMS.AUTH_METHODS;
const MOCK_SCENARIOS = ENUMS.MOCK_SCENARIOS;
const MODEL_TIERS = LUMO_MODEL_TIERS;
const REASONING = ENUMS.REASONING;

function sample(value: string, label = "Example"): ConfigExample[] {
  return [{ label, value }];
}

const COPY: Record<string, FieldCopy> = {
  "server.customTools.recovery.bounceDanglingColon": {
    label: "Bounce dangling-colon replies",
    hint: "Bounce when Lumo announces an action and ends on a colon without a tool call.",
    more: `Lumo sometimes writes "Let me read the config:" and stops — the tool call never follows. With this on, lumo_box detects the dangling colon and retries once with a reminder to emit the JSON block. Turn off if you want such half-answers passed through unchanged.`,
  },
  "server.customTools.recovery.bounceNarration": {
    label: "Bounce narrated tool calls",
    hint: "Bounce “[Assistant tool call]: …” prose instead of a JSON code block.",
    more: `When custom tools are active, Lumo occasionally narrates the call in prose (“[Assistant tool call]: read the file”) instead of emitting the JSON code block the proxy executes. This detects that pattern and bounces the reply with a corrective instruction.`,
  },
  "server.customTools.recovery.bounceBlankReply": {
    label: "Bounce thinking-only replies",
    hint: "Bounce replies with no message text at all (thought loops).",
    more: `Lumo can burn an entire reply on internal reasoning and return zero message text, looping forever while “thinking”. With this on, lumo_box detects the empty content and retries with a nudge to answer visibly.`,
  },
  "server.customTools.recovery.danglingColonMaxLength": {
    label: "Dangling-colon max total length",
    hint: "Chars; longer replies are passed through unmodified. Default 2000.",
    more: `Safety valve for the dangling-colon detector: a long reply ending in a colon is usually a legitimate answer (a list, code), not a stalled tool announcement. Lowering this makes the bounce trigger more often; raising it risks bouncing real answers.`,
  },
  "server.customTools.recovery.danglingColonLastLineMaxLength": {
    label: "Dangling-colon max last-line length",
    hint: "Chars for the final line. Default 500.",
    more: `Same idea as the total-length cap, but for the last line of the reply. A very long final line before a colon suggests prose (e.g. pasted output), not an announcement about to emit a tool call.`,
  },
  "server.customTools.recovery.holdWindowChars": {
    label: "Coaching hold window (chars)",
    hint: "Chars of a coached reply held back before streaming resumes. 0 streams everything live; bounce-worthy openings may reach the client first.",
    examples: sample("2000"),
  },
  // repeatWarnThreshold removed with the repeat-guard (2026-12).
  "server.customTools.mode": {
    label: "Tool transport",
    hint: "legacy = tool JSON in a prompt code block (proven). native = real function calling via the request tools array.",
    more: "Legacy teaches the model the JSON-block protocol by injecting instructions and parses calls back out of the reply — works everywhere. Native sends the client tools as structured function tools on the chat request (upstream clientTools support) and receives structured tool_calls back: no protocol prompt, no heuristics. Requires the Lumo backend to accept client function tools; flip back to legacy if Proton changes the wire format.",
    choices: ["native", "legacy"],
  },
  "server.customTools.native.toolPin": {
    label: "Native tool pin",
    hint: "Append the 'use native function-calling, never JSON text' note to native requests.",
    more: "Desktop parity: the desktop app sends its system prompt unmodified, while the box appends this pin so the model does not fall back to the legacy JSON-in-text protocol. Set false to measure desktop parity (A/B testing).",
  },
  "server.customTools.native.instructions.modules": {
    label: "Native instruction modules",
    hint: "Per-module prompts for native mode: domain/workflow knowledge only.",
    more: "Separate from the legacy module prompts: in native mode the tool schemas carry the calling convention, so prompts here hold workflow knowledge (e.g. call the skill guide first). A module without a native prompt delivers nothing in native mode — the legacy JSON-protocol text never leaks.",
  },
  "server.customTools.routing.nativeTools": {
    label: "Native tool routing",
    hint: "auto = hide native tools when custom tools are active. Leave on auto.",
    more: `auto hides Lumo's native tools (web search etc.) whenever a client sends custom tools — mixing both confuses Lumo into announcing instead of calling. always forces native tools on (pre-fix behavior, useful for debugging). never disables them entirely.`,
    choices: ["auto", "always", "never"],
  },
  "server.customTools.desktop.aliases": {
    label: "Desktop tool names",
    hint: "Advertise OpenCode tools under the Lumo Desktop wire names (bash__run, filesystem__fs_read, ...).",
    more: "The Lumo Desktop advertises its connector tools as <connector>__<tool> (bash__run, filesystem__fs_read/fs_write/fs_edit). Models trained on the desktop surface recognize those names; OpenCode speaks shell/read/write/edit. On: rename outbound and map back inbound (native mode only). Off: the outbound advertisement speaks pure OpenCode names — flip it to measure which works better. Inbound is unchanged either way: a desktop reflex name (bash__run, …) still resolves to shell/read/write/edit when that client tool is part of the request, so a model trained on the desktop surface never produces a dead call. Legacy mode is never affected.",
    choices: ["on", "off"],
  },
  "server.customTools.desktop.fsSearch": {
    label: "Desktop fs_search tool",
    hint: "Synthesize filesystem__fs_search (desktop's unified search) and route it to glob/grep by mode.",
    more: "The desktop has one search tool (filesystem__fs_search: query/root/mode) while OpenCode has glob+grep. auto: advertise fs_search whenever glob and grep are both in the request, route mode 'name' to glob and 'content' to grep. off: never synthesize. Native mode only.",
    choices: ["auto", "on", "off"],
  },
  "auth.method": {
    label: "Sign-in method",
    hint: "login = /auth (Proton sign-in, like the desktop app). rclone is the fallback.",
    more: `login: Proton sign-in on /auth. That is the normal path (same flow as the desktop app).\nrclone: paste an rclone Proton config. Last resort.`,
    choices: AUTH_METHODS,
    noDefault: true,
  },
  "auth.autoRefresh.enabled": {
    label: "Refresh tokens automatically",
    hint: "Refresh Proton tokens before they expire. Leave on.",
  },
  "auth.autoRefresh.intervalHours": {
    label: "Refresh interval (hours)",
    hint: `Hours between refreshes (${AUTH.REFRESH_INTERVAL_HOURS_MIN}–${AUTH.REFRESH_INTERVAL_HOURS_MAX}). Default ${AUTH.DEFAULT_REFRESH_INTERVAL_HOURS}.`,
  },
  "auth.autoRefresh.onError": {
    label: "Refresh on 401",
    hint: "Refresh immediately when Proton returns 401.",
  },
  "auth.multiAccount.enabled": {
    label: "Multi-account",
    hint: "Keep several Proton accounts logged in at once and switch without re-login.",
    more: "Each account gets its own encrypted vault under the sessions directory; a plaintext manifest tracks ids, labels and the active account. Off (default) = single legacy vault, byte-identical behavior. Incompatible with conversations.enableSync: sync state binds to one Proton account, so the server refuses to start with both on.",
  },
  "auth.multiAccount.maxAccounts": {
    label: "Max accounts",
    hint: "Hard cap on stored accounts including the active one (>= 1). Sign-in is refused beyond it.",
    more: "Includes the active account. 0 = unlimited (internal convenience; keep >= 1 in config).",
  },
  "auth.multiAccount.failoverOnQuota": {
    label: "Failover on quota",
    hint: "Auto-activate the next stored account when upstream says quota exhausted.",
  },
  "auth.multiAccount.strategy": {
    label: "Failover strategy",
    hint: "Which account a quota failover picks. sequential = roster order; balanced = the fullest account, so the roster wears down evenly.",
    choices: ["sequential", "balanced"],
  },
  "auth.multiAccount.routing": {
    label: "Account routing",
    hint: "How the box picks the account behind a request. account (default): one active account serves everything; quota walls, rebalancing and recovery swap the whole account, exactly as before. bucket (per-tier routing): the lite and max model pools each keep their own serving account — a lite-model storm fails only lite traffic over to another account while max stays where it is. Conversations stay pinned to one account per model pool until that pool truly walls, so Proton never sees one chat continued from two accounts. Requires auth.multiAccount.enabled: per-tier pools need stored accounts.",
    choices: ["account", "bucket"],
  },
  "auth.multiAccount.balanceThreshold": {
    label: "Balance threshold",
    hint: "Under strategy = balanced: minimum remaining-quota lead (messages) another account needs before it takes over after a turn.",
  },
  "auth.multiAccount.refreshInactive": {
    label: "Refresh inactive accounts",
    hint: "Background token refresh for all stored accounts; rotating refresh tokens die otherwise.",
  },
  "auth.multiAccount.resumeLitePercent": {
    label: "Lite resume percent",
    hint: "Unlock a lite resume-lock once the lite bucket recovers to this percent of its official total.",
  },
  "auth.multiAccount.resumeMaxPercent": {
    label: "Max resume percent",
    hint: "Unlock a max resume-lock once the max bucket recovers to this percent of its official total.",
  },
  "auth.multiAccount.resumeImagesPercent": {
    label: "Images resume percent",
    hint: "Unlock an images resume-lock once the images bucket recovers to this percent of its official total.",
  },
  "auth.multiAccount.reprobe.intervalMs": {
    label: "Re-probe spacing",
    hint: "Milliseconds between two quota probes while hunting for recovered quota (jittered ±40%). Minimum 15s.",
  },
  "auth.multiAccount.reprobe.idleMinutesMin": {
    label: "Cooldown minimum",
    hint: "Shortest cooldown (minutes) after a full re-probe rotation found no recovered quota. Randomized together with the maximum for human-like pacing.",
  },
  "auth.multiAccount.reprobe.idleMinutesMax": {
    label: "Cooldown maximum",
    hint: "Longest cooldown (minutes) after a full failed re-probe rotation.",
  },
  "auth.multiAccount.reprobe.idlePollMinutes": {
    label: "Idle quota poll",
    hint: "Periodic free quota refresh (GET ai/v1/limits) for the whole roster while nobody hunts; also senses recovering quota (rising buckets are left alone by failover while alternatives exist). 0 = off.",
  },
  "auth.vault.path": {
    label: "Vault file",
    hint: "Encrypted token file (AES-256-GCM). Relative to BOX_HOME.",
  },
  "auth.vault.keychain.service": {
    label: "Keychain service",
    hint: "OS keychain service name for the vault key.",
  },
  "auth.vault.keychain.account": {
    label: "Keychain account",
    hint: "OS keychain account name for the vault key.",
  },
  "auth.vault.keyFilePath": {
    label: "Vault key file",
    hint: "Vault key file when there is no OS keychain (Docker, headless).",
    more: "32-byte key file when there is no OS keychain. Docker should mount this from a secret. If the file is missing, the first /auth login creates it (mode 0600).",
    examples: [
      {
        label: "Example 1 — Docker secret",
        value: "/run/secrets/lumo-vault-key",
      },
      { label: "Example 2 — file on disk", value: "/data/vault-key" },
    ],
  },
  "test.mock.enabled": {
    label: "Mock Proton responses",
    hint: "Skip Proton and return canned replies. Development only.",
  },
  "test.mock.scenario": {
    label: "Mock scenario",
    hint: "Which canned Proton outcome to replay.",
    choices: MOCK_SCENARIOS,
  },
  "log.level": {
    label: "Log level",
    hint: "How chatty logs are. debug is noisy; info is enough for normal use.",
    more: "trace/debug: protocol and tool-call noise. info: start, login, config saves. warn/error: failures only. messageContent is separate and stays off unless you want chat text in the log.",
    choices: LOG_LEVELS,
  },
  "log.target": {
    label: "Log destination",
    hint: "Write logs to the terminal or to a file.",
    choices: LOG_TARGETS,
  },
  "log.filePath": {
    label: "Log file",
    hint: "Log file when destination is file. Relative to BOX_HOME.",
  },
  "log.messageContent": {
    label: "Log chat text",
    hint: "If on, user/assistant text is written to the log. Off keeps chats private.",
    more: "Off (default) redacts user/assistant text. Turn on only on a machine you control, for debugging a specific client.",
  },
  "log.dumpApiPath": {
    label: "Dump Proton API calls",
    hint: "If set, append one JSON line per Proton API call (no auth headers). Empty = off.",
    more: "Relative to BOX_HOME, or empty. Each Proton call becomes one JSON line without cookies or auth headers. Useful when a 400/422 needs the raw body.",
    examples: sample("proton-api.jsonl"),
  },
  "log.streamDebug": {
    label: "Stream debug logging (opt-in)",
    hint: "Log every SSE write and upstream stream read/end/error, plus a warning when the client abort phrase appears in a payload.",
    more: "Off by default — temporary debugging aid. When enabled, lines are emitted at info level (does not need log.level=debug), each tagged [stream] with the request label (chatcmpl:…/responses:…). The abort-phrase warning stays active even when this is off.",
  },
  "server.pacing.throttleCooldownMs": {
    label: "Post-throttle cooldown",
    hint: "Pause a lane's dispatches for this long after the upstream abort phrase is detected (ms).",
    more: "Opt-in: 0 (default) logs the detection but never blocks. The cooldown is reactive — it prevents the agent's immediate blind retry, never the first hit. Set e.g. 120000 for a 2-minute quiet window once the trigger is understood.",
    examples: sample("0"),
  },
  "conversations.databasePath": {
    label: "Conversation database path",
    hint: "IndexedDB files when the in-memory store is off. Relative to BOX_HOME.",
  },
  "conversations.deriveIdFromUser": {
    label: "Group chats by user field",
    hint: "Home Assistant has no conversation id. Turn this on so HA chats stay grouped.",
    more: 'Home Assistant Assist sends its internal conversation_id as the OpenAI "user" field and omits conversation_id. On: chats with the same user stay one thread. Off: every HA turn looks new. Ignored when the request has no user.',
  },
  "conversations.useFallbackStore": {
    label: "In-memory conversation store",
    hint: "Off (default): the full web-app store (Redux + IndexedDB) — chats persist and sync. On: memory-only fallback.",
    more: "Off is the bridge default: the same store the web/desktop app uses (Redux + IndexedDB under databasePath), so conversations persist and sync to Proton. While not logged in (no keyPassword) or if that store fails to start, the box falls back to in-memory automatically. On forces the simple in-memory store — nothing persists, nothing syncs; useful for debugging the upstream stack.",
  },
  "conversations.enableSync": {
    label: "Sync chats to Proton",
    hint: "Off (default): the box works, Proton stores nothing. On: sessions appear in the web app.",
    more: "Off by default. With sync on, requires auth.method login (Proton keys in the vault); rclone has no Lumo scope. Incompatible with Multi-account: synced conversations are bound to ONE Proton account — the server refuses to start with both on (cross-account sync would corrupt chats and look like abuse to Proton). Without sync, chat still works and no store machinery runs; Proton will not store the thread.",
  },
  "conversations.projectName": {
    label: "Proton project name",
    hint: "Proton project/space name for synced chats.",
    examples: sample(APP.NAME),
  },
  "commands.enabled": {
    label: "Slash commands",
    hint: "Allow /save, /private, /logout and the wakeword in chats.",
    more: "When off, /save /help /logout /private are sent to Lumo as normal text. Wakeword is ignored too.",
  },
  "updates.enabled": {
    label: "Check for updates",
    hint: "Look up GitHub Releases on a timer and show the Update button.",
    more: "Save applies channel/repo/interval immediately (no Restart). Checking is HTTP only. Applying uses the Docker socket on this container. BOX_IMAGE in .env must match the channel after a switch.",
  },
  "updates.channel": {
    label: "Release channel",
    hint: `stable (default) = ${GITHUB.STABLE_BRANCH} / GitHub latest + GHCR :${DOCKER_UPDATE.STABLE_TAG}. dev = prereleases + GHCR :${DOCKER_UPDATE.DEV_TAG}.`,
    more: `Each channel is its own track. stable/main = latest GitHub release (not -dev). dev = newest prerelease. Switching to an older main build is a downgrade — config and the vault may not load. After a switch, set BOX_IMAGE in .env to :${DOCKER_UPDATE.STABLE_TAG} or :${DOCKER_UPDATE.DEV_TAG} so compose does not roll back.`,
    choices: ["stable", "dev"],
    examples: [
      { label: "Example 1 — main / stable", value: "stable" },
      { label: "Example 2 — moving dev", value: "dev" },
    ],
  },
  "updates.repository": {
    label: "GitHub repository",
    hint: "owner/repo or a github.com URL. Forks work.",
    examples: [
      { label: "Example 1 — this project", value: APP.GITHUB_REPO },
      { label: "Example 2 — URL", value: APP_GITHUB_URL },
    ],
  },
  "updates.checkIntervalHours": {
    label: "Check interval (hours)",
    hint: `Hours between GitHub checks (${UPDATES.CHECK_INTERVAL_HOURS_MIN}–${UPDATES.CHECK_INTERVAL_HOURS_MAX}). Default 6.`,
  },
  "updates.autoApply": {
    label: "Apply updates automatically",
    hint: "When a check finds a newer image, pull GHCR and recreate this container.",
    more: `Off by default. Needs docker.sock on this container and a matching GHCR tag. A one-shot helper from the new image recreates ${APP.CONTAINER_NAME}, then exits.`,
  },
  "updates.dockerSocket": {
    label: "Docker socket",
    hint: "Unix socket bind-mounted from the host so this process can pull and recreate itself.",
    more: "No extra updater container. The socket is root-equivalent on the host — only mount it on a private box. Default /var/run/docker.sock matches docker-compose.yml.",
    examples: [{ label: "Example", value: "/var/run/docker.sock" }],
  },
  "updates.githubToken": {
    label: "GitHub API token",
    hint: "Optional PAT. Raises the release-check rate limit from 60 to 5000 req/h. Env GITHUB_TOKEN works too.",
    more: "Anonymous GitHub API is limited to ~60 requests per hour per IP; the periodic release check can exhaust that and the chip shows a 403. A fine-grained read-only token (no scopes needed for public repos) fixes it. Saved into config.yaml, which is never synced by updates. This page never displays the current value; saving with the field empty keeps the existing token — use Clear to remove it.",
    kind: "secret",
  },
  "webapp.enabled": {
    label: "Serve the Lumo web app",
    hint: "Proxy the official Lumo web app through this server and open it at the root URL.",
    more: "Off by default. When on, requests that match no lumo_box route are proxied to the Lumo web app: you browse and sign in to Proton inside the page, chats run client-side with Lumo's own encryption. The /v1 API, /auth, /config keep working unchanged. The page's own Proton session lives in your browser cookies, not on this server.",
  },
  "webapp.upstream": {
    label: "Web app upstream",
    hint: "Where web app traffic is proxied to. Change only in config.yaml on the host.",
    more: "Host-only on purpose: raising this to a third-party URL would tunnel the browser's Proton login through that third party.",
  },
  "webapp.hostRewrite": {
    label: "Host rewrite",
    hint: "Patch the served web app so its links stay on your host instead of fabricated Proton subdomains.",
    more: "The Lumo web app derives sibling-app URLs by swapping the first hostname label — correct on proton.me, broken on localhost or LAN IPs (it builds hosts like lumo.0.0.1 that cannot exist). On: the proxy patches the served JavaScript so every link stays same-origin, and neutralizes the bundle's integrity hashes so the patched code loads. Off: serve upstream code untouched — only useful to isolate a suspected patch problem after a Proton bundle update.",
  },
  "connectors.filesystem.enabled": {
    label: "Filesystem connector",
    hint: "Let the web app read and edit files in configured directories.",
    more: "Off by default. Tools fs_read, fs_search, fs_write, fs_edit execute on this server. Reads follow the read policy, writes the write policy.",
  },
  "connectors.filesystem.roots": {
    label: "Allowed directories",
    hint: "Directories Lumo may touch. Change only in config.yaml on the host.",
    more: "Empty means the connector refuses everything. Paths on this machine — editable only in config.yaml, like the upstream URL.",
  },
  "connectors.filesystem.read": {
    label: "Read policy",
    hint: "auto_approve runs fs_read and fs_search without asking.",
    more: "Desktop vocabulary (ToolPolicy in connector_state.rs): auto_approve / ask / disable.",
    choices: ["auto_approve", "ask", "disable"],
  },
  "connectors.filesystem.write": {
    label: "Write policy",
    hint: "auto_approve runs fs_write and fs_edit without asking.",
    more: "Defaults to disable: writing files on the host should always be an explicit decision.",
    choices: ["auto_approve", "ask", "disable"],
  },
  "connectors.bash.enabled": {
    label: "Bash connector",
    hint: "Let the web app run shell commands on this server.",
    more: "Off by default. Every bash__run call follows the bash policy.",
  },
  "connectors.bash.policy": {
    label: "Bash policy",
    hint: "auto_approve runs bash__run without asking, ask shows an approval card.",
    more: "Executes arbitrary shell commands — keep ask or disable unless you have a reason.",
    choices: ["auto_approve", "ask", "disable"],
  },
  "connectors.approvals.timeoutSec": {
    label: "Approval timeout (seconds)",
    hint: "How long an ask approval waits for an answer before it is denied.",
    more: "Applies everywhere approvals fire: web app tool calls, the CLI tool loop, and skill scripts. Not browser-specific.",
  },
  "skills.enabled": {
    label: "Lumo skills",
    hint: "Pull your Proton skill bundles and offer them as skill tools.",
    more: 'Off by default. Skills are synced from your account, decrypted, and executed locally (subject to the bash policy; "ask" prompts you in the web app dock).',
  },
  "skills.syncIntervalSec": {
    label: "Sync interval (seconds)",
    hint: "How often the sync service polls Proton for skill changes.",
  },
  "webapp.schedules.enabled": {
    label: "Scheduled tasks",
    hint: "Run schedules server-side via this server's Lumo session, even when the app is closed.",
    more: "Off by default. The web app edits the timings; lumo_box books and executes the runs itself and reports history back. Scheduled runs mark connectors read-only. Needs a logged-in session on /auth.",
  },
  "webapp.schedules.maxConcurrency": {
    label: "Max concurrent runs",
    hint: "How many scheduled runs may execute at the same time.",
    more: "Additional due runs wait until a slot frees up. Keep low — each run consumes Lumo request quota.",
  },
  "commands.wakeword": {
    label: "Wakeword",
    hint: "Spoken prefix instead of a slash, so voice clients do not steal /help.",
    more: 'For Assist and other clients that already own slash commands. "lumo_box help" runs /help. Case-insensitive. Leave empty to disable the spoken form.',
    examples: sample("lumo_box"),
  },
  "server.host": {
    label: "Listen address",
    hint: "127.0.0.1 = this machine only. 0.0.0.0 = reachable from other devices.",
    more: "With 0.0.0.0, other devices can use the API with the API key and open these pages after unlocking them with the API key. Use a long random key. The Docker image overrides this with BOX_HOST=0.0.0.0 so the published port works. Needs a restart.",
  },
  "server.behindProxy": {
    label: "Behind reverse proxy",
    hint: "Enable only when your own proxy forwards the real client address.",
    more: "When on, rate limiting keys clients by the leftmost X-Forwarded-For entry instead of the socket address — necessary behind a reverse proxy (otherwise one attacker can exhaust the limits for everyone), dangerous when the header is not actually controlled by your proxy. Off = the header is ignored, forging it changes nothing. Needs a restart.",
  },
  "server.port": {
    label: "Listen port",
    hint: "TCP port this process listens on. Changing this does not update docker-compose.yml.",
    more: "The published Docker port is set in compose, not here. If you change this, also change the host mapping or the process will listen on a port nothing forwards.",
  },
  "server.apiHttp.enabled": {
    label: "Plain-HTTP API listener",
    hint: "Opens a second listener WITHOUT TLS, for clients that reject the self-signed cert (Home Assistant).",
    more: "Useful only while the main listener serves https: browsers need https (WebCrypto secure context); API clients validate certificates and reject the self-signed one — point those at this port instead. Only protect it at the network layer: this port speaks plain http, so the API key travels unencrypted to whoever can reach it. Needs a restart.",
  },
  "server.apiPort": {
    label: "Plain-HTTP API port",
    hint: "Port of the plain-HTTP listener. 3004 matches the published Docker port. 0 = off. Needs a restart.",
    more: "The Docker compose publishes 3004 permanently; 0 keeps it dead (nothing listens). Non-Docker users pick any free port. Opened only while the main listener serves https.",
  },
  "server.tls.enabled": {
    label: "TLS (https)",
    hint: "auto = https when other devices can reach the box; on/off force it.",
    choices: ["auto", "on", "off"],
    more: "The web app encrypts end-to-end in the browser with WebCrypto, which only exists in secure contexts (https or localhost): plain http on a LAN IP shows its Unsupported-browser page on every remote device. auto (default) serves https only when the listen host is not loopback, so local CLI/API clients keep using http://localhost. With no cert files configured, a self-signed certificate is generated on first start — browsers ask once to proceed. Needs a restart.",
  },
  "server.tls.certFile": {
    label: "TLS certificate file",
    hint: "PEM certificate to serve. Empty = self-signed.",
    more: "Point at your own CA-issued certificate (step-ca, Caddy, pfSense, ...) together with the key file; both empty = a self-signed certificate is generated and kept next to the box's data. Needs a restart.",
  },
  "server.tls.keyFile": {
    label: "TLS key file",
    hint: "PEM private key matching the certificate. Empty = self-signed.",
    more: "Must match the certificate file. Needs a restart.",
  },
  "server.apiKey": {
    label: "API key",
    hint: "Bearer token your clients send. Never shown here; leave blank to keep the current key.",
    more: "Clients send Authorization: Bearer <key>. This page never displays the current value. Saving with the field empty keeps the existing key. To read it, open config.yaml on the host.",
    kind: "secret",
  },
  "server.queueConcurrency": {
    label: "Parallel completions",
    hint: "How many completions may run at once (capacity). Not the pacing delay between dispatches — that is Timing > Pacing.",
    more: "Conversations keep their turn order. Stateless requests without a conversation (e.g. OpenCode) share this pool. The pacing layer still spaces dispatches; this only bounds how many streams overlap upstream.",
  },
  "server.pacing.concurrency": {
    label: "Pacing concurrency mode",
    hint: "How SIMULTANEOUS callers share the pace budget: staggered queues them one interval apart; parallel lets each pay only its own human pause.",
    more: "parallel fits agent fan-outs (several subagents firing at once): every agent costs one pace, not its queue position times the interval. staggered spreads dispatches strictly and is the safer default against traffic-pattern detection. Not a capacity limit — see Parallel completions in Server > General.",
    choices: ["staggered", "parallel"],
  },
  "server.apiModelName": {
    label: "Default model name (cosmetic)",
    hint: "Just the name echoed in replies when a request omits model. Does NOT pick which Lumo answers — that is the default model tier below.",
    more: "Cosmetic. It does not pick the Proton tier. The tier comes from the request model, extraModels, or defaultModelTier.",
  },
  "server.defaultModelTier": {
    label: "Default model tier",
    hint: "The REAL Lumo tier when the client omits model: auto (Proton picks), lumo-lite, lumo-max, or apertus-15.",
    more: "Used only when the request has no model (or an empty one). auto is the Proton website behaviour. Must be auto, or a name that is also in allowedModels.",
    choices: MODEL_TIERS,
  },
  "server.allowedModels": {
    label: "Allowed model names",
    hint: "Built-in names this proxy accepts in the model field. Unknown names return 400.",
    more: "Comma-separated, not JSON. These are Proton ids only. Your own aliases belong in Extra model names, not here. Removing lumo-max hides it from /v1/models and rejects it with 400.",
    examples: sample("lumo, lumo-lite, lumo-max, apertus-15"),
  },
  "server.extraModels": {
    label: "Extra model names",
    hint: "Your own names on /v1/models. Each maps an id to a real Lumo tier and optional thinking.",
    more: "JSON array of objects, not YAML and not comma-separated names. Paste over [] — several aliases go in the same array, comma-separated objects. id is what clients send as model. model is the real Proton tier: lumo, lumo-lite, lumo-max, apertus-15, or auto. reasoning is optional (none or high) and applies only when the request omits reasoning_effort; an explicit reasoning_effort still wins. The example below is all four lite/max × none/high combos; delete the rows you do not want. lumo-max and thinking depend on the Proton plan.",
    kind: "json",
    examples: [
      {
        label:
          "Example — four aliases in one array (delete what you do not need)",
        value: JSON.stringify(
          [
            { id: "lumo-lite-fast", model: "lumo-lite", reasoning: "none" },
            { id: "lumo-lite-thinking", model: "lumo-lite", reasoning: "high" },
            { id: "lumo-max-fast", model: "lumo-max", reasoning: "none" },
            { id: "lumo-max-thinking", model: "lumo-max", reasoning: "high" },
          ],
          null,
          2,
        ),
      },
    ],
  },
  "server.reasoning.default": {
    label: "Thinking when omitted",
    hint: "Thinking when the client omits reasoning_effort. none = fast; high = think. Uniform across tiers.",
    more: 'none = fast (most Assist use). high = always think. Applies to all tiers uniformly — base models default fast, so clients that should always think either send reasoning_effort "high" or request a -thinking model (pinned, e.g. for integrations with no reasoning field).',
    choices: REASONING,
  },
  "server.reasoning.autoVariants": {
    label: "Auto thinking variants",
    hint: "Advertise a `-thinking` variant of every allowed model on /v1/models.",
    more: 'On: /v1/models additionally lists lumo-thinking, lumo-lite-thinking, lumo-max-thinking, apertus-15-thinking (one per allowedModels entry). Each variant pins thinking ON — it thinks even when a client explicitly sends reasoning_effort "none" (e.g. OpenCode). Ids you define yourself in extraModels take precedence and are not duplicated. Off: only your configured models are advertised.',
  },
  "server.reasoning.surfaceThinking": {
    label: "Forward thinking tokens",
    hint: "Forward Lumo thinking tokens to the client (Deepseek-style reasoning_content).",
    more: "On: streaming delta.reasoning_content and non-stream message.reasoning_content (Deepseek convention). Responses API emits reasoning_text parts. Off: the client never sees the thinking tokens.",
  },
  "server.bodyLimit": {
    label: "Max request body",
    hint: "Max request body. Raise for OpenCode / large contexts.",
    more: "One size string, parsed by the bytes library. 1mb is about 60k tokens of ASCII. 360kb is roughly Lumo's 22.5K warning level. Default 10mb covers large coding contexts and base64 image input; go higher only for huge tool/context payloads.",
    examples: sample("10mb"),
  },
  "server.metrics.enabled": {
    label: "Prometheus /metrics",
    hint: "Expose Prometheus metrics at /metrics. Off by default.",
  },
  "server.metrics.collectDefaultMetrics": {
    label: "Include Node runtime metrics",
    hint: "Include Node runtime gauges (memory, CPU, event loop).",
  },
  "server.metrics.prefix": {
    label: "Metrics name prefix",
    hint: "Prefix for every metric name.",
    examples: sample("lumo_"),
  },
  "server.pacing.enabled": {
    label: "Human-like pacing",
    hint: "Space out requests to Proton with a minimum interval plus random jitter, so agent tool loops don't fire back-to-back.",
    more: "Applies to every outgoing completion (chat, title, bounces). Runs in server and CLI mode; override with server.pacing in config.yaml.",
  },
  "server.pacing.minIntervalMs": {
    label: "Minimum request interval (ms)",
    hint: "Minimum gap between the dispatch of two consecutive Proton requests.",
    examples: sample("750"),
  },
  "server.pacing.minReplyDelayMs": {
    label: "Minimum delay after a reply (ms)",
    hint: "Hard floor between the reply/tool result arriving and the next dispatch, measured from now.",
    more: "The dispatch-to-dispatch interval is already satisfied after a long thinking phase (e.g. 30s), so an instant tool round would fire right after the reply lands. This floor never lets the next request go out sooner than this after the reply arrived. 0 = off.",
    examples: sample("1000"),
  },
  "server.pacing.userTurnGapMs": {
    label: "User message gap (ms)",
    hint: "Minimum gap between the user's own messages (a prompt, a queued message).",
    more: "User turns pay only this gap plus the jitter — no reading/typing/long-pause simulation, because the user drives the timing. The very first dispatch of a lane (new chat, box start) pays nothing at all. 0 = no extra gap.",
    examples: sample("2000"),
  },
  "server.pacing.minJitterMs": {
    label: "Jitter minimum (ms)",
    hint: "Lower bound of the random extra delay before each request.",
    examples: sample("250"),
  },
  "server.pacing.maxJitterMs": {
    label: "Jitter maximum (ms)",
    hint: "Upper bound of the random extra delay before each request.",
    examples: sample("2000"),
  },
  "server.pacing.jitterSkew": {
    label: "Jitter skew",
    hint: "Exponent shaping the random delay: >1 gives mostly short waits with rare long ones (human-like), 1 is a uniform spread.",
    examples: sample("1.6"),
  },
  "server.pacing.longPauseChance": {
    label: "Long-pause chance",
    hint: 'Probability that a request waits out a rare "got distracted" pause before going out.',
    more: "0 = never, 0.05 = roughly one in twenty requests waits between Long-pause min and max. Turn down if agent sessions feel stuck.",
    examples: sample("0.05"),
  },
  "server.pacing.longPauseMinMs": {
    label: "Long-pause minimum (ms)",
    hint: "Lower bound of the rare distraction pause.",
    examples: sample("15000"),
  },
  "server.pacing.longPauseMaxMs": {
    label: "Long-pause maximum (ms)",
    hint: "Upper bound of the rare distraction pause.",
    examples: sample("60000"),
  },
  "server.pacing.readingPause.enabled": {
    label: "Simulated reading pause",
    hint: "Wait as if skimming the previous Lumo reply before the next request goes out.",
    more: "Adds a delay proportional to the length of the last reply (capped below). Makes follow-up requests look like a person who actually read the answer.",
  },
  "server.pacing.readingPause.charsPerSec": {
    label: "Reading speed (chars/sec)",
    hint: "Simulated skimming speed for the reading pause.",
    examples: sample("120"),
  },
  "server.pacing.readingPause.maxMs": {
    label: "Reading pause cap (ms)",
    hint: "Maximum time the simulated reading pause can add.",
    examples: sample("8000"),
  },
  "server.pacing.typingPause.enabled": {
    label: "Simulated typing pause",
    hint: "Wait as if typing the outgoing message before it is sent.",
    more: "Adds a delay proportional to the outgoing message size (capped below). Makes each request look like someone actually typed that input first.",
  },
  "server.pacing.typingPause.charsPerSec": {
    label: "Typing speed (chars/sec)",
    hint: "Simulated typing speed for the typing pause.",
    examples: sample("200"),
  },
  "server.pacing.processingPause.enabled": {
    label: "Processing pause",
    hint: "Machine-fed turns (bounces, tool-result continuations) get a short random pause instead of a typing pause.",
    more: 'Nobody types a bounce instruction or a tool-result blob, so a typing pause would correlate wait time perfectly with tool-output size. These turns still pay a short uniform "glance and react" pause so their gaps are not unpaced.',
  },
  "server.pacing.processingPause.minMs": {
    label: "Processing pause min (ms)",
    hint: "Lower bound of the pause before bounce/tool-continuation requests.",
    examples: sample("500"),
  },
  "server.pacing.identitySwitch.enabled": {
    label: "Cross-identity switch delay",
    hint: "Before the first request on an identity that has not served yet, when another account fired recently.",
    more: "A human switching browser profiles needs seconds to orient, not milliseconds. When the serving identity changes, the first outgoing request on the new identity pays a randomized wait so two accounts never post within the same instant.",
  },
  "server.pacing.identitySwitch.minMs": {
    label: "Identity switch delay min (ms)",
    hint: "Lower bound of the randomized first-request wait after an identity change.",
    examples: sample("3000"),
  },
  "server.pacing.identitySwitch.maxMs": {
    label: "Identity switch delay max (ms)",
    hint: "Upper bound of the randomized first-request wait after an identity change.",
    examples: sample("8000"),
  },
  "server.pacing.processingPause.maxMs": {
    label: "Processing pause max (ms)",
    hint: "Upper bound of the pause before bounce/tool-continuation requests.",
    examples: sample("2500"),
  },
  "server.pacing.typingPause.maxMs": {
    label: "Typing pause cap (ms)",
    hint: "Maximum time the simulated typing pause can add.",
    examples: sample("10000"),
  },
  "server.pacing.burst.enabled": {
    label: "Burst-aware spacing",
    hint: "Quicker replies inside an active back-and-forth, a longer wait when a fresh exchange starts after idle.",
    more: "Humans chat in bursts: while replies flow quickly the minimum interval is relaxed; after a quiet gap the next request pays a resume delay and full spacing again.",
  },
  "server.pacing.burst.gapMs": {
    label: "Burst gap (ms)",
    hint: "Idle time after which the current burst counts as ended.",
    examples: sample("180000"),
  },
  "server.pacing.burst.activeIntervalMs": {
    label: "Active-burst minimum interval",
    hint: "Minimum spacing between consecutive requests inside an active burst (ms).",
    more: "Agent tool rounds dispatch back-to-back; this floor keeps each round at least this far apart (dispatch-to-dispatch). Thinking latency is usually far longer, so the floor only bites on fast back-to-back turns. Default 1500 (raised from 400 after the 2026-12-18 upstream throttles).",
    examples: sample("1500"),
  },
  "server.pacing.burst.resumeDelayMs": {
    label: "Burst resume delay (ms)",
    hint: "Extra wait before the first request after a burst ended.",
    examples: sample("4000"),
  },
  "server.pacing.retry.maxAttempts": {
    label: "Retry attempts",
    hint: "How often a 429/5xx answer is retried with exponential backoff before the error surfaces.",
    examples: sample("3"),
  },
  "server.pacing.retry.initialDelayMs": {
    label: "Backoff start (ms)",
    hint: "First backoff delay after a retryable error; doubles per attempt.",
    examples: sample("1000"),
  },
  "server.pacing.retry.maxDelayMs": {
    label: "Backoff cap (ms)",
    hint: "Upper bound for the doubled backoff delay.",
    examples: sample("30000"),
  },
  "server.pacing.retry.jitterFraction": {
    label: "Backoff jitter",
    hint: "Random +- fraction on each backoff delay so retries don't align across restarts.",
    examples: sample("0.25"),
  },
  "server.pacing.noise.speedJitterFraction": {
    label: "Speed variation",
    hint: "Random +- fraction on the simulated reading/typing speed of each request.",
    more: "Without this, wait time correlates perfectly with message size — a statistical giveaway. With it, the length/delay relation is noisy like a real person's.",
    examples: sample("0.4"),
  },
  "server.pacing.noise.skipReadingChance": {
    label: "Skip-reading chance",
    hint: "Chance the reading pause is skipped entirely (a glance instead of a read).",
    examples: sample("0.2"),
  },
  "server.pacing.noise.skipTypingChance": {
    label: "Skip-typing chance",
    hint: "Chance the typing pause is skipped (message pasted instead of typed).",
    examples: sample("0.1"),
  },
  "server.pacing.noise.sigma": {
    label: "Overall wobble",
    hint: "Multiplicative triangular noise on the total computed wait.",
    more: "Applies +- sigma around the composed delay of every layer, so identical situations never produce identical timings.",
    examples: sample("0.12"),
  },
  "server.pacing.noise.intervalJitterFraction": {
    label: "Interval variation",
    hint: "Random +- fraction on the enforced minimum interval, so gaps under sustained load don't pile up on one value.",
    examples: sample("0.35"),
  },
  "server.compaction.enabled": {
    label: "Context compaction",
    hint: "Stub old tool results in re-sent histories to a one-line header.",
    more: "Agent sessions re-send the whole conversation on every request, and old tool outputs dominate the prompt. Once stubbed, older results stop costing input tokens. The recent window stays byte-identical; nothing persisted or synced is touched. On by default.",
  },
  "server.compaction.keepRecentTurns": {
    label: "Recent window (turns)",
    hint: "Turns at the end of the history that are never stubbed.",
    examples: sample("30"),
  },
  "server.compaction.minToolResultChars": {
    label: "Minimum stub size (chars)",
    hint: "Tool results shorter than this are left alone; a stub saves nothing there.",
    examples: sample("1000"),
  },
  "server.terse.enabled": {
    label: "Terse replies",
    hint: "Append a short instruction that keeps replies concise, saving tokens. On by default.",
    more: "Mirrors Lumo Code's /terse for the API and our CLI. A few tokens, only on qualifying requests.",
  },
  "server.terse.appliesTo": {
    label: "Apply to",
    hint: "agentic = only when the client brings its own tools (agents like OpenCode); their many turns burn the output cap. no-system = only when the client sends no system prompt (voice assistants, scripts, our CLI). always = every request (may conflict with client verbosity rules).",
    choices: ["agentic", "no-system", "always"],
  },
  "server.terse.prompt": {
    label: "Terse instruction",
    hint: "The standing instruction appended when terse is active. Keep it short — it rides every qualifying request.",
  },
  "server.enableWebSearch": {
    label: "Native web search",
    hint: "Lumo native web_search, weather, stock, crypto. On by default; the model decides per request whether to search.",
    more: "On: Lumo may call native web_search / weather / stock / crypto like the website — tools ride every request and the toggle is the single budget control (no per-message intent gating). That mixes with custom tools and can cause misrouted calls; set false to keep Lumo off the open web.",
  },
  "server.enableImageTools": {
    label: "Native image tools",
    hint: "Lumo generate_image, edit_image, describe_image. On by default. Uses your Lumo image allowance.",
    more: "On: image tools ride every real user request like the Lumo website — the MODEL decides whether to call them, no keyword gating. Only helper requests (title/summary) and runaway agent tool loops (see imageToolsLoopCap) are excluded. Generated images are decrypted in the proxy and streamed as markdown data URLs (![lumo:<id>](data:image/png;base64,...)); sending that message back lets Lumo edit the image. Raise the max request body for follow-ups. Off = no image tools advertised at all, image spending stays zero.",
  },
  "server.imagesDelivery": {
    label: "Image delivery",
    hint: "How generated images reach the client: file-path reference or inline base64 data URL.",
    more: 'reference (default): the client gets "![lumo:<id>](file://...)" — a few tokens; the bytes live in a temp file and are reloaded when the history comes back. data-url: inline base64 markdown, for clients that render images straight from the message text. Agents (OpenCode) should keep reference: inline base64 sits in their history token accounting forever.',
  },
  "server.imageToolsLoopCap": {
    label: "Image loop cap",
    hint: "Max images generated in one agent tool loop before the tools are withdrawn. Default 3.",
    more: "Agent clients run many requests per user message; without a cap a confused loop can burn your whole image allowance generating pictures nobody asked for. Once the assistant turns after the last real user message carry this many images, image tools are no longer advertised until the next user message. Analyzing, describing, and comparing stay possible below the cap. 0 DISABLES the guard (unlimited).",
  },
  "server.customTools.enabled": {
    label: "Honor client tools",
    hint: "Honor tools from HA, OpenCode, etc. Off ignores client tools.",
    more: "On: tools from the client are forwarded (OpenCode, HA, etc.) and Lumo can trigger those actions. Off: client tools are stripped. Native Proton tools are separate toggles above.",
  },
  "server.promptTokenEstimation": {
    label: "Token estimation (Beta)",
    hint: "Falls back to an estimate for OpenCode compaction when a usage chunk carries no real prompt_tokens. Proton usually reports them now.",
    more: `auto is ${TOKEN_ESTIMATE.NAIVE_BYTES_PER_TOKEN} bytes/token scaled by ${TOKEN_ESTIMATE.AUTO_CALIBRATION} (the calibrated Lumo baseline; 1.0 here equals the previously recommended 0.3 on the old scale). Factor 1.0 is that value. off: prompt_tokens=0 when no real value exists. A number is a raw chars-per-token divisor without ${TOKEN_ESTIMATE.AUTO_CALIBRATION}.`,
    choices: ["auto", "off"],
  },
  "server.promptTokenEstimationFactor": {
    label: "Token estimation factor (Beta)",
    hint: "Multiplier on the auto estimate. 1.0 = the calibrated default, below 1 counts fewer tokens, above 1 counts more.",
    more: "Only used when Token estimation is auto. 0.9 = 90% of the estimate (compaction later). 1.1 = 110% (compaction sooner). 1.0 matches the compaction timing previously achieved with 0.3 on the old (x1.45) scale.",
  },
  "server.clientType": {
    label: "Lumo client type",
    hint: "Identity sent as lumo.client_type on chat completions. lumo_desktop mirrors the desktop shell, frontend a plain browser.",
    more: "The upstream builder reports lumo_desktop inside the desktop shell and frontend in a browser; headers stay web-lumo either way. Switch to frontend if server-side treatment of desktop clients (quota category, prompt expectations) looks different in logs.",
    choices: ["frontend", "lumo_desktop", "lumo_mail"],
  },
  "server.customTools.prefix": {
    label: "Custom tool prefix",
    hint: "Prefix added to client tool names so they are not mixed with native Proton tools.",
    more: "Applied to tool names sent to Lumo, stripped again before the client sees a call. Stops native/custom name clashes. Empty string disables prefixing (easier collisions).",
    examples: sample("user:"),
  },
  "server.instructions.template": {
    label: "Instruction template (Handlebars)",
    hint: "Handlebars glue that assembles the other instruction blocks. Edit forTools / fallback instead.",
    more: "Handlebars: {{var}}, {{#if var}}…{{/if}}. Variables: tools, clientInstructions, forTools, fallback, prefix. Wrong braces here break every request. Change the blocks below, not this glue.",
  },
  // CLI template has different variables than the server template — never
  // inherit the server copy via SUFFIX_ALIAS.
  "cli.instructions.template": {
    label: "Instruction template (Handlebars)",
    hint: "Handlebars glue that assembles the CLI instruction blocks. Edit forLocalActions instead.",
    more: "Handlebars: {{var}}, {{#if var}}…{{/if}}. Variables: localActions, forLocalActions, executors. Wrong braces here break every CLI request. Change the blocks below, not this glue.",
  },
  "server.instructions.replacePatterns": {
    label: "Client-prompt replacements",
    hint: 'Regex cleanup of client system prompts. The default just turns "tool" into "custom tool". Leave it.',
    more: 'JSON array of { "pattern": "regex", "replacement": "text" }. Case-insensitive. Omit replacement to strip the match. The shipped pattern rewrites "tool" to "custom tool" so Lumo does not mix native and client tools.',
    examples: sample(
      JSON.stringify(
        [{ pattern: "\\bOpenAI\\b", replacement: "Lumo" }],
        null,
        2,
      ),
    ),
  },
  "server.instructions.fallback": {
    label: "Fallback when there is no system prompt",
    hint: "Used when the client sends no system prompt (HA voice). Keep this spoken-friendly.",
    more: "HA Assist reads the reply aloud, so this should stay plain sentences: no tables, lists, or markdown.",
  },
  "server.instructions.forTools": {
    label: "Tool-call protocol (first turn)",
    hint: "Tool-call protocol sent on the first user turn. Put HA nesting examples here if you need them.",
    more: "This is the contract for JSON-in-a-fence custom tools. Keep the MUST-fence wording unless you know the client. HA nested tools belong in your override of this block, not in the template.",
  },
  "server.customTools.modules.homeAssistant.enabled": {
    label: "Home Assistant instructions",
    hint: "Append the Home Assistant instruction pack to the tool-call protocol.",
    more: "When on, the prompt below is appended to forTools/forToolsCompact whenever custom tools are active. Use this instead of editing the base protocol.",
  },
  "server.customTools.native.instructions.modules.homeAssistant.enabled": {
    label: "Home Assistant instructions (native)",
    hint: "Append the Home Assistant knowledge pack in native tool mode.",
    more: "Native tool calls carry the protocol in the schema, so the native prompt holds domain and workflow knowledge only. The legacy text above never leaks into native mode.",
  },
  "server.customTools.modules.homeAssistant.prompt": {
    label: "Home Assistant instruction text",
    hint: "HA proxy-tool nesting and workflow hints. Sent only while the toggle above is on.",
  },
  "server.customTools.native.instructions.modules.homeAssistant.prompt": {
    label: "Home Assistant instruction text (native)",
    hint: "HA workflow hints for native tool mode. Sent only while the toggle above is on.",
    more: "The schema carries the protocol in native mode; keep HA nesting examples in the legacy prompt and workflow knowledge here.",
  },
  "server.instructions.forToolsCompact": {
    label: "Tool-call protocol (follow-ups)",
    hint: "Shorter protocol on follow-up turns. Copy any HA nesting you added to the first-turn block.",
    more: "Follow-up turns. Tool schemas are still sent in full; this is only the reminder. If you customized forTools, copy the same nesting rules here.",
  },
  // Legacy transport only: hidden in native mode (native always uses a
  // genuine system message — see resolveInjectInto in request-prep.ts).
  "server.instructions.injectInto": {
    label: "Where to inject instructions",
    hint: "Legacy transport: user-turn injection point (first or last). Native mode always uses a real system message — no toggle.",
    more: 'first: cheaper, may be forgotten in long chats. last: attached to every turn (website behaviour, more tokens). Only used in legacy custom-tools mode or for requests without client tools; native-mode requests always send instructions as role:"system".',
    choices: INJECT_INTO,
  },
  "server.instructions.forJsonFormat": {
    label: "JSON response format",
    hint: "Added when the client asks for json_schema / json_object.",
    more: '{{schema}} is replaced with the JSON Schema or the words "a JSON object".',
  },
  "server.instructions.forToolRequired": {
    label: "When a tool is required",
    hint: "Added when tool_choice is required.",
  },
  "server.instructions.forToolNamed": {
    label: "When a named tool is required",
    hint: "Added when tool_choice names one function. {{name}} is filled in at runtime.",
    more: "{{name}} is the function the client demanded. Lumo must call that custom tool this turn.",
  },
  "server.instructions.forToolBounce": {
    label: "Bounce misrouted native calls",
    hint: "Sent when Lumo misroutes a custom tool through its native pipeline.",
    more: 'The misrouted JSON is appended at runtime after this text. Keep the "like this:" shape so Lumo retries as a fence, not as another native call.',
  },
  "server.instructions.forAnnounceBounce": {
    label: "Bounce announce-without-tool",
    hint: "Sent once when the model announces a tool action but emits no tool-call JSON.",
    more: "One bounce per turn. Triggers on a short reply that ends with a dangling colon and has no tool-call JSON.",
  },
  "cli.log.target": {
    label: "CLI log destination",
    hint: "Where the desktop CLI writes logs.",
    choices: LOG_TARGETS,
  },
  "cli.log.filePath": {
    label: "CLI log file",
    hint: "CLI log file when destination is file. Relative to BOX_HOME.",
  },
  "cli.enableWebSearch": {
    label: "CLI native web search",
    hint: "Native web search in the CLI. Same caveats as the server toggle.",
  },
  "cli.enableImageTools": {
    label: "CLI native image tools",
    hint: "Native image generation/editing in the CLI. Same as the server toggle.",
  },
  "cli.imageToolsLoopCap": {
    label: "CLI image loop cap",
    hint: "Max images per agent tool loop before tools are withdrawn. Same as the server setting.",
  },
  "cli.localActions.enabled": {
    label: "Run local code blocks",
    hint: "Let the CLI run bash/read/edit/create blocks on this machine. Confirmations still apply.",
    more: "Interactive lumo_box CLI only, not the API server or web app — those use connectors. When on, fenced bash/python/read/edit/create in the model output can run on this machine. You still get a confirm prompt except for ```read if fileReads is on.",
  },
  "cli.localActions.fileReads.enabled": {
    label: "Allow ```read without confirm",
    hint: "Allow ```read blocks without a confirmation prompt.",
    more: "```read returns file contents without asking. Shell tools (cat) can still read if local actions are on and you confirm the command.",
  },
  "cli.localActions.fileReads.maxFileSize": {
    label: "Max ```read size",
    hint: "Reject ```read above this size.",
    examples: sample("360kb"),
  },
  "cli.instructions.forLocalActions": {
    label: "CLI local-action protocol",
    hint: "Told to the CLI model when local bash/read/edit blocks are enabled.",
    more: "Explains ```read / ```edit / ```create / ```bash to the CLI model. The {{executors}} list is filled in from the executor map below.",
  },
  "cli.instructions.injectInto": {
    label: "CLI: where to inject instructions",
    hint: "Where the CLI injects its instructions into the user turn.",
  },
  "cli.instructions.forToolBounce": {
    label: "CLI: bounce native calls to code blocks",
    hint: "Told to the CLI model when it used a native tool instead of a code block.",
  },
};

const SUFFIX_ALIAS: Array<[string, string]> = [
  [".injectInto", "server.instructions.injectInto"],
  [".forToolBounce", "server.instructions.forToolBounce"],
  [".template", "server.instructions.template"],
];

const PREFIX_COPY: Array<[string, FieldCopy]> = [
  [
    "cli.localActions.executors.",
    {
      hint: "Command used for that language tag. Space-separated; the code is appended as the last argument.",
      more: "Space-separated binary and flags only, not a shell line. The model output is passed as one extra argument. Restrict this if you do not want Python/Node available.",
    },
  ],
  [
    "server.customTools.modules.",
    {
      hint: "Instruction module for custom tools. Enable to append this text to the tool-call protocol.",
      more: "Each module appends its prompt to forTools when enabled. Use modules to add instruction packs (e.g., Home Assistant, MCP servers) without editing the base forTools template.",
    },
  ],
  [
    "auth.vault.",
    {
      hint: "Where the encrypted token vault and its key live. Docker uses the secret file.",
      more: "The vault holds refresh tokens. The key lives in the OS keychain on a desktop, or in keyFilePath on Docker. Losing the key makes the vault unreadable; you will need to log in again.",
    },
  ],
  [
    "server.metrics.",
    {
      hint: "Prometheus /metrics. Off by default.",
      more: "/metrics is unauthenticated like this page. Do not expose it on the public internet.",
    },
  ],
  [
    "test.",
    {
      hint: "Mock Proton responses. Only for development.",
      more: "When mock is on, nothing hits Proton. scenario picks the canned stream (success, error, toolCall, …). Turn it off for a real Lumo session.",
    },
  ],
];

/** Child path → parent + values that make the child visible. Serializable for the browser. */
export interface FieldDependency {
  parent: string;
  showValues: unknown[];
}

export const FIELD_DEPENDENCIES: Record<string, FieldDependency> = {
  // Multi-account: the knobs only make sense with the feature on —
  // collapsed away in the (default) single-account world.
  "auth.multiAccount.maxAccounts": {
    parent: "auth.multiAccount.enabled",
    showValues: [true],
  },
  "auth.multiAccount.failoverOnQuota": {
    parent: "auth.multiAccount.enabled",
    showValues: [true],
  },
  "auth.multiAccount.strategy": {
    parent: "auth.multiAccount.enabled",
    showValues: [true],
  },
  "auth.multiAccount.routing": {
    parent: "auth.multiAccount.enabled",
    showValues: [true],
  },
  "auth.multiAccount.balanceThreshold": {
    parent: "auth.multiAccount.strategy",
    showValues: ["balanced"],
  },
  "auth.multiAccount.refreshInactive": {
    parent: "auth.multiAccount.enabled",
    showValues: [true],
  },
  "auth.multiAccount.resumeLitePercent": {
    parent: "auth.multiAccount.enabled",
    showValues: [true],
  },
  "auth.multiAccount.resumeMaxPercent": {
    parent: "auth.multiAccount.enabled",
    showValues: [true],
  },
  "auth.multiAccount.resumeImagesPercent": {
    parent: "auth.multiAccount.enabled",
    showValues: [true],
  },
  "auth.multiAccount.reprobe.intervalMs": {
    parent: "auth.multiAccount.enabled",
    showValues: [true],
  },
  "auth.multiAccount.reprobe.idleMinutesMin": {
    parent: "auth.multiAccount.enabled",
    showValues: [true],
  },
  "auth.multiAccount.reprobe.idleMinutesMax": {
    parent: "auth.multiAccount.enabled",
    showValues: [true],
  },
  "auth.multiAccount.reprobe.idlePollMinutes": {
    parent: "auth.multiAccount.enabled",
    showValues: [true],
  },

  "conversations.enableSync": {
    parent: "auth.method",
    showValues: ["login"],
  },
  "conversations.projectName": {
    parent: "conversations.enableSync",
    showValues: [true],
  },
  "server.apiHttp.enabled": {
    parent: "server.tls.enabled",
    showValues: ["auto", "on"],
  },
  "server.apiPort": {
    parent: "server.apiHttp.enabled",
    showValues: [true],
  },
  // Cert files are read only when TLS is actually on; "auto" counts —
  // the typical Docker host is non-loopback, where auto serves https.
  "server.tls.certFile": {
    parent: "server.tls.enabled",
    showValues: ["auto", "on"],
  },
  "server.tls.keyFile": {
    parent: "server.tls.enabled",
    showValues: ["auto", "on"],
  },
  "server.customTools.prefix": {
    parent: "server.customTools.enabled",
    showValues: [true],
  },
  // Tool-transport worlds: the mode toggle gates each world's fields.
  // Legacy settings appear only in legacy mode, native only in native mode.
  // injectInto is legacy-only: native always injects as a system message
  // (resolveInjectInto in request-prep.ts) — hiding the toggle avoids
  // suggesting a knob that does nothing in the default (native) world.
  "server.instructions.injectInto": {
    parent: "server.customTools.mode",
    showValues: ["legacy"],
  },
  "server.customTools.modules.homeAssistant.enabled": {
    parent: "server.customTools.mode",
    showValues: ["legacy"],
  },
  "server.customTools.modules.homeAssistant.prompt": {
    parent: "server.customTools.modules.homeAssistant.enabled",
    showValues: [true],
  },
  "server.customTools.recovery.bounceDanglingColon": {
    parent: "server.customTools.mode",
    showValues: ["legacy"],
  },
  "server.customTools.recovery.bounceNarration": {
    parent: "server.customTools.mode",
    showValues: ["legacy"],
  },
  "server.customTools.recovery.bounceBlankReply": {
    parent: "server.customTools.mode",
    showValues: ["legacy"],
  },
  "server.customTools.recovery.danglingColonMaxLength": {
    parent: "server.customTools.mode",
    showValues: ["legacy"],
  },
  "server.customTools.recovery.danglingColonLastLineMaxLength": {
    parent: "server.customTools.mode",
    showValues: ["legacy"],
  },
  "server.customTools.recovery.holdWindowChars": {
    parent: "server.customTools.mode",
    showValues: ["legacy"],
  },
  "server.customTools.routing.nativeTools": {
    parent: "server.customTools.mode",
    showValues: ["legacy"],
  },
  "server.customTools.native.toolPin": {
    parent: "server.customTools.mode",
    showValues: ["native"],
  },
  "server.customTools.native.instructions.modules.homeAssistant.enabled": {
    parent: "server.customTools.mode",
    showValues: ["native"],
  },
  "server.customTools.native.instructions.modules.homeAssistant.prompt": {
    parent:
      "server.customTools.native.instructions.modules.homeAssistant.enabled",
    showValues: [true],
  },

  "connectors.filesystem.roots": {
    parent: "connectors.filesystem.enabled",
    showValues: [true],
  },
  "connectors.filesystem.read": {
    parent: "connectors.filesystem.enabled",
    showValues: [true],
  },
  "connectors.filesystem.write": {
    parent: "connectors.filesystem.enabled",
    showValues: [true],
  },

  "connectors.bash.policy": {
    parent: "connectors.bash.enabled",
    showValues: [true],
  },
  // No single-parent gate fits: approvals also fire for the CLI tool loop
  // and skill scripts, not just the web app (registry.ts consumers).
  // "connectors.approvals.timeoutSec": { parent: "webapp.enabled", showValues: [true] },
  "skills.syncIntervalSec": {
    parent: "skills.enabled",
    showValues: [true],
  },
  "webapp.schedules.enabled": {
    parent: "webapp.enabled",
    showValues: [true],
  },
  "webapp.upstream": { parent: "webapp.enabled", showValues: [true] },
  "webapp.hostRewrite": { parent: "webapp.enabled", showValues: [true] },
  "webapp.schedules.maxConcurrency": {
    parent: "webapp.schedules.enabled",
    showValues: [true],
  },
  "server.compaction.keepRecentTurns": {
    parent: "server.compaction.enabled",
    showValues: [true],
  },
  "server.compaction.minToolResultChars": {
    parent: "server.compaction.enabled",
    showValues: [true],
  },
  "server.metrics.collectDefaultMetrics": {
    parent: "server.metrics.enabled",
    showValues: [true],
  },
  "server.metrics.prefix": {
    parent: "server.metrics.enabled",
    showValues: [true],
  },
  "server.promptTokenEstimationFactor": {
    parent: "server.promptTokenEstimation",
    showValues: ["auto"],
  },
  "commands.wakeword": { parent: "commands.enabled", showValues: [true] },
  "test.mock.scenario": { parent: "test.mock.enabled", showValues: [true] },
  "auth.autoRefresh.intervalHours": {
    parent: "auth.autoRefresh.enabled",
    showValues: [true],
  },
  "auth.autoRefresh.onError": {
    parent: "auth.autoRefresh.enabled",
    showValues: [true],
  },
  "server.pacing.minIntervalMs": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.minJitterMs": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.maxJitterMs": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.jitterSkew": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.longPauseChance": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.longPauseMinMs": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.longPauseMaxMs": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.readingPause.charsPerSec": {
    parent: "server.pacing.readingPause.enabled",
    showValues: [true],
  },
  "server.pacing.readingPause.maxMs": {
    parent: "server.pacing.readingPause.enabled",
    showValues: [true],
  },
  "server.pacing.typingPause.charsPerSec": {
    parent: "server.pacing.typingPause.enabled",
    showValues: [true],
  },
  "server.pacing.typingPause.maxMs": {
    parent: "server.pacing.typingPause.enabled",
    showValues: [true],
  },
  "server.pacing.processingPause.minMs": {
    parent: "server.pacing.processingPause.enabled",
    showValues: [true],
  },
  "server.pacing.processingPause.maxMs": {
    parent: "server.pacing.processingPause.enabled",
    showValues: [true],
  },
  "server.pacing.burst.gapMs": {
    parent: "server.pacing.burst.enabled",
    showValues: [true],
  },
  "server.pacing.burst.activeIntervalMs": {
    parent: "server.pacing.burst.enabled",
    showValues: [true],
  },
  "server.pacing.burst.resumeDelayMs": {
    parent: "server.pacing.burst.enabled",
    showValues: [true],
  },
  // Retry backoff runs unconditionally (pacer.ts computeRetryDelay has no
  // enabled check; postWithRetry reads it regardless of pacing.enabled).
  "server.pacing.noise.speedJitterFraction": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.noise.skipReadingChance": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.noise.skipTypingChance": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.noise.sigma": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.noise.intervalJitterFraction": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.readingPause.enabled": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.typingPause.enabled": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.processingPause.enabled": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.burst.enabled": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.concurrency": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.terse.appliesTo": {
    parent: "server.terse.enabled",
    showValues: [true],
  },
  "server.terse.prompt": {
    parent: "server.terse.enabled",
    showValues: [true],
  },
  "server.imageToolsLoopCap": {
    parent: "server.enableImageTools",
    showValues: [true],
  },
  "server.imagesDelivery": {
    parent: "server.enableImageTools",
    showValues: [true],
  },
  // No cli.imageToolsLoopCap exists — the CLI has no runaway-loop guard
  // knob; the server cap covers stateless lanes.
  "cli.localActions.executors.bash": {
    parent: "cli.localActions.enabled",
    showValues: [true],
  },
  "cli.localActions.executors.python": {
    parent: "cli.localActions.enabled",
    showValues: [true],
  },
  "cli.localActions.executors.sh": {
    parent: "cli.localActions.enabled",
    showValues: [true],
  },
  // filePath only on the file-target branch (logger.ts getTransport).
  "log.filePath": { parent: "log.target", showValues: ["file"] },
  "cli.log.filePath": { parent: "cli.log.target", showValues: ["file"] },
  // databasePath feeds the primary store only; with the fallback store on
  // (default) the polyfill never loads (conversations/init.ts).
  "conversations.databasePath": {
    parent: "conversations.useFallbackStore",
    showValues: [false],
  },
  "cli.localActions.fileReads.enabled": {
    parent: "cli.localActions.enabled",
    showValues: [true],
  },
  "cli.localActions.fileReads.maxFileSize": {
    parent: "cli.localActions.fileReads.enabled",
    showValues: [true],
  },
  "updates.channel": { parent: "updates.enabled", showValues: [true] },
  "updates.repository": { parent: "updates.enabled", showValues: [true] },
  "updates.checkIntervalHours": {
    parent: "updates.enabled",
    showValues: [true],
  },
  "updates.autoApply": { parent: "updates.enabled", showValues: [true] },
  "updates.dockerSocket": { parent: "updates.enabled", showValues: [true] },
  "updates.githubToken": { parent: "updates.enabled", showValues: [true] },
};

const DEFAULT_HINT = "See config.defaults.yaml and docs/config.md.";

/** Render priority within a category: lower sorts first, unmatched keeps
 * document order (stable sort). Keeps drop-in modules below the base prompts
 * they extend, no matter where they sit in the YAML. */
const FIELD_ORDER: Array<[prefix: string, order: number]> = [
  ["server.instructions.", 0],
  ["server.customTools.modules.", 1],
];

export function fieldOrderKey(path: string): number {
  for (const [prefix, order] of FIELD_ORDER) {
    if (path.startsWith(prefix)) return order;
  }
  return Number.MAX_SAFE_INTEGER;
}

export const SECRET_PATHS = new Set(
  Object.entries(COPY)
    .filter(([, copy]) => copy.kind === "secret")
    .map(([path]) => path),
);

function pickCopy(base: FieldCopy, overlay: FieldCopy): FieldCopy {
  return {
    label: overlay.label ?? base.label,
    hint: overlay.hint ?? base.hint,
    more: overlay.more ?? base.more,
    examples: overlay.examples ?? base.examples,
    choices: overlay.choices ?? base.choices,
    kind: overlay.kind ?? base.kind,
    noDefault: overlay.noDefault ?? base.noDefault,
  };
}

export function fieldCopy(path: string): FieldCopy {
  let out: FieldCopy = {};
  for (const [prefix, copy] of PREFIX_COPY) {
    if (path.startsWith(prefix)) out = pickCopy(out, copy);
  }
  for (const [suffix, alias] of SUFFIX_ALIAS) {
    if (path.endsWith(suffix) && COPY[alias]) out = pickCopy(out, COPY[alias]);
  }
  if (COPY[path]) out = pickCopy(out, COPY[path]);

  if (!out.choices) {
    if (path.endsWith(".injectInto")) out.choices = INJECT_INTO;
    else if (path === "log.level" || path.endsWith(".log.level"))
      out.choices = LOG_LEVELS;
    else if (path === "log.target" || path.endsWith(".log.target"))
      out.choices = LOG_TARGETS;
  }

  if (path.startsWith("cli.localActions.executors.")) {
    const lang = path.split(".").pop() ?? "bash";
    if (!out.label) out.label = `CLI executor (${lang})`;
    if (!out.examples?.length) {
      out.examples = sample(lang === "python" ? "python -c" : `${lang} -c`);
    }
  }

  if (!out.hint) out.hint = DEFAULT_HINT;
  return out;
}

export function humanLabel(path: string): string {
  const leaf = path.split(".").pop() ?? path;
  return leaf
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/^./, (c) => c.toUpperCase());
}

export function labelFor(path: string): string {
  return fieldCopy(path).label ?? humanLabel(path);
}

export function hintFor(path: string): string {
  return fieldCopy(path).hint ?? DEFAULT_HINT;
}

export function moreFor(path: string): string | undefined {
  return fieldCopy(path).more;
}

export function exampleFor(path: string): ConfigExample[] | undefined {
  const examples = fieldCopy(path).examples;
  return examples?.length ? examples : undefined;
}

export function choicesFor(path: string): readonly string[] | undefined {
  return fieldCopy(path).choices;
}

export function fieldCategory(path: string): string {
  // Sub-categories (specific paths before their parents' broad prefixes).
  // Rule: parents with sub-categories keep no fields of their own.
  if (path.startsWith("server.customTools.modules.homeAssistant"))
    return "promptsGeneral";
  if (
    path.startsWith(
      "server.customTools.native.instructions.modules.homeAssistant",
    )
  )
    return "promptsGeneral";
  if (path.startsWith("server.customTools.native.")) return "promptsGeneral";
  if (path.startsWith("server.customTools.recovery.")) return "recovery";
  if (path.startsWith("server.customTools.routing.")) return "routing";
  if (path.startsWith("server.customTools.desktop.")) return "routing";
  // The transport switch lives with its worlds (native/legacy modules),
  // not among host/port plumbing.
  if (path === "server.customTools.mode") return "toolsTransport";
  if (
    path === "server.customTools.enabled" ||
    path === "server.customTools.prefix"
  )
    return "toolsGeneral";
  if (
    path === "server.enableWebSearch" ||
    path === "server.enableImageTools" ||
    path === "server.imageToolsLoopCap" ||
    path === "server.imagesDelivery"
  )
    return "toolsGeneral";
  if (path.startsWith("server.metrics.")) return "metrics";
  if (path.startsWith("webapp.schedules.")) return "webappSchedules";
  if (path.startsWith("webapp.")) return "webappGeneral";
  if (path.startsWith("connectors.filesystem.")) return "connectorsFilesystem";
  if (path.startsWith("connectors.bash.")) return "connectorsBash";
  if (path.startsWith("connectors.approvals.")) return "connectorsApprovals";
  if (path.startsWith("server.compaction.")) return "compaction";
  if (path.startsWith("server.reasoning.")) return "reasoning";
  if (path.startsWith("server.terse.")) return "terse";
  if (path.startsWith("skills.")) return "skillsGeneral";
  if (
    path === "server.apiModelName" ||
    path === "server.defaultModelTier" ||
    path === "server.allowedModels" ||
    path === "server.extraModels"
  ) {
    return "modelTiers";
  }
  if (
    path === "conversations.enableSync" ||
    path === "conversations.projectName"
  )
    return "sync";
  if (path.startsWith("conversations.")) return "chatStorage";
  if (path.startsWith("auth.multiAccount.")) return "authGeneral";
  if (path.startsWith("auth.autoRefresh.")) return "refresh";
  if (path.startsWith("server.pacing.")) return "pacing";

  // Expert internals — things a normal user should never need to touch.
  if (path.startsWith("auth.vault.")) return "expertVault";
  if (path.startsWith("test.")) return "expertMock";
  // cli.instructions.template must NOT hit this rule — the CLI branch
  // below claims it first with its own variable docs. replacePatterns
  // stays with its template, not in expert.
  if (path.endsWith(".template") && !path.startsWith("cli.instructions."))
    return "expertTemplates";
  if (path === "server.instructions.replacePatterns") return "promptsGeneral";
  if (path === "log.dumpApiPath") return "expertDump";
  if (path.startsWith("server.promptTokenEstimation"))
    return "expertCompaction";

  if (path.startsWith("cli.instructions.")) return "cliPrompts";
  if (path.startsWith("cli.localActions.executors.")) return "expertExecutors";
  if (path.startsWith("cli.localActions.")) return "cliActions";
  if (path.startsWith("cli.")) return "cliGeneral";

  if (path.includes(".instructions.")) return "promptsGeneral";
  if (path.startsWith("auth.")) return "authGeneral";
  if (path.startsWith("log.") || path.includes(".log.")) return "logsGeneral";
  if (path.startsWith("commands.")) return "commandsGeneral";
  if (path === "updates.autoApply" || path === "updates.dockerSocket")
    return "docker";
  if (path.startsWith("updates.")) return "updatesGeneral";
  if (path.startsWith("server.")) return "serverGeneral";
  return "expertMisc";
}
