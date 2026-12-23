/**
 * Which client harness sent a request, and which of its sessions it belongs to.
 *
 * OpenCode stamps `x-opencode-session-id` (its `ses_…` id), plus
 * `x-opencode-parent-session-id` for subagent sessions and `x-opencode-client`
 * for the client name; Lumo Code identifies itself only in the `User-Agent`
 * (`lumo-code/<version>`). Logged alongside the box's conversation id so a
 * conversation can be traced back to the client harness and session that
 * produced it.
 */

export interface ClientSession {
  /** Harness that sent the request: `opencode`, `lumo-code`, or the
   * User-Agent product token for anything else. */
  harness?: string;
  /** Raw User-Agent (bounded) — carries the harness version/channel. */
  userAgent?: string;
  /** The client's own session id when it states one (OpenCode). */
  sessionId?: string;
  /** Parent session id of a subagent session (OpenCode). */
  parentSessionId?: string;
}

const MAX_HEADER_LEN = 200;

function header(
  headers: Record<string, unknown>,
  name: string,
): string | undefined {
  const value = headers[name];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, MAX_HEADER_LEN) : undefined;
}

/** Product token of a `User-Agent` header (`lumo-code/1.2` → `lumo-code`). */
function userAgentProduct(userAgent: string | undefined): string | undefined {
  if (!userAgent) return undefined;
  return userAgent.split(/[/\s]/, 1)[0] || undefined;
}

export function resolveClientSession(req: {
  headers: Record<string, unknown>;
}): ClientSession {
  const userAgent = header(req.headers, "user-agent");
  const opencodeSession = header(req.headers, "x-opencode-session-id");
  const opencodeClient = header(req.headers, "x-opencode-client");
  const parentSessionId = header(req.headers, "x-opencode-parent-session-id");
  const product = userAgentProduct(userAgent);

  if (opencodeSession || opencodeClient || product === "opencode") {
    return {
      harness: opencodeClient ?? "opencode",
      userAgent,
      sessionId: opencodeSession,
      parentSessionId,
    };
  }
  if (product) return { harness: product, userAgent };
  return {};
}
