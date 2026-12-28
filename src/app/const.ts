/**
 * App-owned tunables (same idea as a HACS `const.py`).
 *
 * Change numbers here, not in call sites.
 * Not in this file:
 *   - Proton URLs → urls.ts
 *   - YAML / Settings defaults → config.defaults.yaml
 *     (runtime listen port, refresh interval, docker.sock path, …)
 *   - Proton protocol codes (2028, SRP 1002, …)
 *   - CSS
 *   - upstream packages/lumo
 *   - docker-compose.yml published ports (cannot import TS)
 */

export const APP = {
  NAME: "lumo-box",
  CONTAINER_NAME: "lumo-box",
  GITHUB_REPO: "banter240/lumo-box",
  GHCR_REGISTRY: "ghcr.io",
} as const;

export const APP_GITHUB_URL = `https://github.com/${APP.GITHUB_REPO}`;

/** Abort reason when the client drops the connection mid-generation. */
export const CLIENT_DISCONNECTED_MESSAGE =
  "Client disconnected; generation cancelled";

/** Abort reason for a client that went away before the response finished. */
export function clientDisconnectedError(): Error {
  return Object.assign(new Error(CLIENT_DISCONNECTED_MESSAGE), {
    name: "AbortError",
  });
}

/** Compose-published ports. YAML `server.port` is the runtime listen port. */
export const PORTS = {
  BOX: 3003,
  /** Plain-HTTP API listener, published permanently by docker-compose. */
  PLAIN_API: 3004,
} as const;

/** Prompt token estimate — fallback only (real prompt_tokens pass through
 * when Proton's usage chunk reports them). */
export const TOKEN_ESTIMATE = {
  /** UTF-8 bytes per token of the serialized request body (encrypted wire
   * is base64 ciphertext, denser than naive /4). Least-squares fit over
   * real prompt_tokens samples; the fixed server system-prompt floor lives
   * in SERVER_SYSTEM_PROMPT_TOKEN_ESTIMATE (upstream). */
  BYTES_PER_TOKEN: 4.68,
} as const;

export const AUTH = {
  LOGIN_MAX_ATTEMPTS: 5,
  CONFIG_SAVE_MAX_ATTEMPTS: 20,
  UPDATE_APPLY_MAX_ATTEMPTS: 3,
  /** Sliding window for the gates above. */
  ATTEMPT_WINDOW_MS: 10 * 60 * 1000,
  BROWSER_LOGIN_TIMEOUT_MS: 180_000,
  /** How often the headed login loop checks cookies. */
  BROWSER_LOGIN_POLL_MS: 400,
  /** Pause after Playwright navigates to another Proton origin. */
  BROWSER_NAV_PAUSE_MS: 500,
  MAX_REFRESH_FAILURES: 3,
  /** Fallback when Proton omits ExpiresIn (SRP / rclone / JSON refresh). */
  DEFAULT_ACCESS_TOKEN_TTL_SEC: 12 * 60 * 60,
  /** Browser cookie session is longer than the SRP access token. */
  BROWSER_SESSION_TTL_SEC: 24 * 60 * 60,
  /** Code fallback when AuthManager is constructed without YAML. */
  REFRESH_INTERVAL_HOURS_MIN: 1,
  REFRESH_INTERVAL_HOURS_MAX: 24,
  DEFAULT_REFRESH_INTERVAL_HOURS: 20,
} as const;

export const DOCKER_UPDATE = {
  API_PREFIX: "/v1.41",
  HELPER_NAME: "lumo-box-updater",
  REQUEST_TIMEOUT_MS: 120_000,
  STOP_TIMEOUT_SEC: 15,
  STABLE_TAG: "latest",
  DEV_TAG: "dev",
} as const;

export const GITHUB = {
  RELEASES_PER_PAGE: 20,
  ACCEPT: "application/vnd.github+json",
  API_VERSION: "2022-11-28",
  STABLE_BRANCH: "main",
  DEV_BRANCH: "dev",
} as const;

export const UPDATES = {
  CHECK_INTERVAL_HOURS_MIN: 1,
  CHECK_INTERVAL_HOURS_MAX: 168,
} as const;

/** Choice sets shared by the zod schemas (config.ts) and /config copy. */
export const ENUMS = {
  LOG_LEVELS: ["trace", "debug", "info", "warn", "error", "fatal"],
  LOG_TARGETS: ["stdout", "file"],
  // "system" is native-mode's option (the official clients prepend a
  // genuine system message; the wire accepts role:"system" natively).
  // Legacy should stick to first/last (its protocol relies on user-turn
  // visibility).
  INJECT_INTO: ["first", "last", "system"],
  AUTH_METHODS: ["login", "rclone"],
  MOCK_SCENARIOS: [
    "success",
    "error",
    "timeout",
    "rejected",
    "toolCall",
    "misroutedToolCall",
    "nativeClientToolCall",
    "skillToolCall",
    "mixedClientSkillCall",
    "historyToolEcho",
    "weeklyLimit",
    "cycle",
    "imageGeneration",
  ],
  REASONING: ["none", "high"],
  // Single source for zod schemas (config.ts) AND /config editor choices
  // (config-editor-copy.ts) — add a value here, never in both places.
  CUSTOM_TOOL_MODES: ["native", "legacy"],
  ON_OFF: ["on", "off"],
  TLS_MODES: ["auto", "on", "off"],
  NATIVE_TOOLS: ["auto", "always", "never"],
  CLIENT_TYPES: ["frontend", "lumo_desktop", "lumo_mail"],
  ROUTING_STRATEGIES: ["sequential", "balanced"],
  ROUTING_MODES: ["account", "bucket"],
  TOOL_POLICIES: ["auto_approve", "ask", "disable"],
  CONCURRENCY: ["staggered", "parallel"],
  TERSE_APPLIES_TO: ["agentic", "no-system", "always"],
  UPDATE_CHANNELS: ["stable", "dev"],
} as const;

/** Advertised model metadata for the OpenAI-compatible /v1/models endpoints. */
export const MODELS = {
  /** Stable fake epoch: clients sort by it, we never change it. */
  CREATED_EPOCH: 1700000000,
  CONTEXT_WINDOW: 262144,
  MAX_OUTPUT_TOKENS: 26214,
} as const;

/** Conversation dirty-sync cadence (not YAML-configurable). */
export const AUTO_SYNC = {
  DEBOUNCE_MS: 5_000,
  MIN_INTERVAL_MS: 30_000,
  MAX_DELAY_MS: 60_000,
} as const;

/** Legacy-mode bounce policy: how many corrective retries a single request
 * may take when the model misroutes a tool call (or repeats a failure mode).
 * 1 = today's behavior (single shot); 2 = one extra chance, then give up
 * honestly with a visible footer. Single source of truth — client.ts, the
 * detector and the tests all read this. */
export const TOOL_BOUNCE = {
  MAX_DEPTH: 2,
} as const;
