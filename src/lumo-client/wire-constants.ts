/**
 * Central wire-string constants for Lumo's SSE protocol.
 *
 * Every string Proton sends on the wire and we pattern-match on lives here,
 * so a silent rename upstream breaks in ONE reviewable place instead of
 * three scattered string literals that quietly kill quota protection.
 *
 * When a constant here gains a second candidate form (e.g. Proton renames
 * an error code), keep the old form in the alternation and add the new
 * one — never replace, until confirmed dead upstream.
 */

/** Internal finish state for "quota exhausted this limit period".
 * Set from upstream `unavailable_limit_reached`; do not rename the
 * exported constant without updating all consumers (routes translate it
 * to OpenAI 429/rate_limit_error). */
export const FINISH_STATE_LIMIT_REACHED = "limit_reached" as const;

/** Internal finish state for a Proton server-side intervention: the
 * client-visible canned abort ("I ran into repeated errors while using my
 * tools, so I had to stop. Please try rephrasing your question or try
 * again in a moment.") arrived as ordinary assistant content with
 * finish_state "stop". Observed 2026-12-18/19 on agent loops that fire
 * completion requests at machine-gun tempo; context size and visible
 * quota were far below their limits, so the likeliest upstream trigger
 * is an invisible rate/cooldown counter. Routes translate this state to
 * a rate-limit-shaped signal so agents STOP instead of retrying into a
 * still-closing window. */
export const FINISH_STATE_SERVER_THROTTLED = "server_throttled" as const;

/** The canned abort phrase Proton substitutes for a real reply when its
 * server-side throttle/intervention fires. Byte-exact: matched verbatim
 * so we never misclassify a model quoting or discussing the sentence. */
export const SERVER_ABORT_PHRASE =
  "I ran into repeated errors while using my tools, so I had to stop. " +
  "Please try rephrasing your question or try again in a moment.";

/** Upstream SSE error `code` for quota exhaustion (webapp
 * MaxModelAvailability). Matched in addition to the message regex, since
 * the code is the primary signal and the message wording may drift. */
/** Proton's numeric error code for quota exhaustion on the HTTP layer
 * (observed live: 429 + {"Code":2028,"Error":"You have reached your
 * daily quota for premium models"}). The in-stream signal is the string
 * code below; both spellings mean the same exhausted bucket. */
export const WIRE_HTTP_CODE_QUOTA_EXHAUSTED = 2028 as const;

export const WIRE_ERROR_CODE_LIMIT_REACHED =
  "unavailable_limit_reached" as const;

/** Outbound OpenAI-style error envelope the box emits to agents when the
 * upstream quota is exhausted: type + code + the canonical message. Kept
 * beside the upstream code they originate from so a rename upstream is
 * reviewed together with the outbound surface agents match on. */
export const OPENAI_ERROR_TYPE_RATE_LIMIT = "rate_limit_error" as const;

export const FAILOVER_RETRY_DELAY_MS = 2_000;

/** Proton hysteresis after a quota wall: upstream keeps refusing writes
 * for roughly another margin above the wall even once remaining climbs
 * past it. Every "may this bucket serve again" decision (floor
 * pre-flight, live probes, locked-account admission) therefore requires
 * the reservation floor PLUS this margin before the bucket counts as
 * usable. Floors stay hard floors; the margin is Proton's, not ours. */
export const UPSTREAM_WRITE_MARGIN = 30;

/** Human-facing quota exhaustion message. */
export const QUOTA_EXHAUSTED_MESSAGE =
  "Lumo quota exhausted for this limit period (upstream unavailable_limit_reached). " +
  "Wait for the limit window to reset before retrying.";

/** Desktop wire identity (single source of truth).
 *
 * The real Lumo Desktop identifies itself as `<platform>-lumo@<version>`
 * (Rust browser_login.rs: PLATFORM_CLIENT_ID = macos/windows/linux-lumo,
 * version from the Cargo package version). The vendored mirror sends
 * `web-lumo@5.0.0+<LUMO_DESKTOP_VERSION>` — the WEB app identity — when no
 * env var is injected. Deployment files (Dockerfile/compose/env.example)
 * carry this default; the mirror itself is never edited (vendored).
 *
 * Keep in sync with the desktop pin in scripts/upstream/ when syncing. */
export const DESKTOP_APP_VERSION = "0.5.12" as const;

/** Platform client id, mirroring desktop's PLATFORM_CLIENT_ID
 * (browser_login.rs:28-34: macos-lumo / windows-lumo / linux-lumo). Used for
 * the sign-in reserve header and the desktop-login fork's child client id. */
export function platformClientId(): string {
  if (process.platform === "darwin") return "macos-lumo";
  if (process.platform === "win32") return "windows-lumo";
  return "linux-lumo";
}

/** `x-pm-appversion` the desktop app sends when reserving its sign-in fork:
 * `<platform>-lumo@<version>` — NOT the web-lumo browser identity. */
export function desktopAppVersionHeader(): string {
  return `${platformClientId()}@${DESKTOP_APP_VERSION}`;
}

/** Upstream SSE error `code` for a prompt that exceeds the model's
 * context window (upstream core/context-length.ts). Consumed by
 * request-calibration overflow handling in the client. */
export const WIRE_ERROR_CODE_CONTEXT_LENGTH =
  "context_length_exceeded" as const;

/** Defensive fallback: also treat any error message mentioning
 * limit/quota + reached/exhausted as quota exhaustion, so a renamed
 * error code degrades to correct behavior instead of a hard throw. */
export const LIMIT_REACHED_MESSAGE_RE =
  /limit.{0,20}reached|(quota|credits?).{0,20}(exhaust|used up)/i;

/** In-stream error events worth one clean retry (nothing streamed yet).
 * Message-based because Proton raises these as generic in-stream errors
 * with no stable machine-readable code. When a phrase stops matching,
 * add the observed wording here. */
export const TRANSIENT_COMPLETION_ERROR_RE =
  /(timed out waiting for capacity|please try again|temporarily unavailable|overloaded|fetch failed|network|econnreset|econnrefused|etimedout|epipe|socket hang up|terminated|aborted|timed out waiting for response data)/i;

/** Detects quota exhaustion from an upstream error SSE message or an
 * HTTP-layer Proton error Code (both the string and the numeric 2028
 * spelling mean the same exhausted bucket). */
export function isLimitReachedErrorCode(code: unknown): boolean {
  return (
    code === WIRE_ERROR_CODE_LIMIT_REACHED ||
    code === WIRE_HTTP_CODE_QUOTA_EXHAUSTED
  );
}

/** Quota exhausted either by error code (primary) or message shape
 * (fallback when the code is renamed upstream). */
export function isLimitReached(
  code: unknown,
  message: string | undefined | null,
): boolean {
  return (
    isLimitReachedErrorCode(code) ||
    LIMIT_REACHED_MESSAGE_RE.test(message ?? "")
  );
}

/** Both MESSAGE buckets drained per a live GET ai/v1/limits probe —
 * a 429 that arrives while everything is empty is quota exhaustion, not
 * a transient rate limit. Null/missing values count as unknown (NOT
 * drained) so a half-failing probe never triggers fail-fast. */
export function isQuotaDrained(
  limits: Record<string, number | null> | null | undefined,
): boolean {
  if (!limits) return false;
  const lite = limits.lite;
  const max = limits.max;
  if (lite !== 0 && max !== 0) return false;
  return lite === 0 && max === 0;
}
