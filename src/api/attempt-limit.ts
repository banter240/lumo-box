/**
 * Client identity behind reverse proxies (audit F4).
 *
 * Without a proxy, `req.ip` is the socket address. Behind a reverse proxy
 * it is the proxy's address for every request — the attempt gates would
 * lock globally: one attacker exhausts the rate limit for everyone.
 *
 * The operator opts in via `server.behindProxy` (host-only config): only
 * then is X-Forwarded-For trusted, and only its leftmost entry — the
 * client as our proxy saw it. Hop-count trust (Express `trust proxy`)
 * belongs to the operator's own proxy setup, not to the box.
 *
 * Spoofing guard: when behindProxy is off, X-Forwarded-For is ignored —
 * a direct client forging the header must not change its gate identity.
 *
 * SSOT: the config lookup lives here; call sites just ask for the
 * client's identity (`clientIp(req)`) and stay unaware of the proxy
 * question. The optional second argument is a test seam.
 */
import type { Request } from "express";
import { AUTH } from "../app/const.js";
import { tryGetServerConfig } from "../app/config.js";

export function clientIp(
  req: Request,
  behindProxy: boolean = tryGetServerConfig()?.behindProxy ?? false,
): string {
  const xff = req.headers["x-forwarded-for"];
  const list = Array.isArray(xff) ? xff.join(",") : xff;
  if (behindProxy && list) {
    // Leftmost entry: the client as our proxy saw it. Entries beyond the
    // first hop are client-controlled and must not define the identity.
    return list.split(",")[0]?.trim() || "unknown";
  }
  return req.ip || req.socket.remoteAddress || "unknown";
}

/** Sliding window: first hit opens a window; further hits count until max. */
export interface AttemptGate {
  /** Counts the request against the limit. */
  allow: (ip: string) => boolean;
  /** Clears the count after a legitimate success, so only failures accumulate. */
  success: (ip: string) => void;
}

export function createAttemptGate(
  maxAttempts: number,
  windowMs = AUTH.ATTEMPT_WINDOW_MS,
): AttemptGate {
  const attempts = new Map<string, { count: number; resetAt: number }>();
  return {
    allow: (ip: string): boolean => {
      const now = Date.now();
      const cur = attempts.get(ip);
      if (!cur || now > cur.resetAt) {
        attempts.set(ip, { count: 1, resetAt: now + windowMs });
        return true;
      }
      if (cur.count >= maxAttempts) return false;
      cur.count += 1;
      return true;
    },
    success: (ip: string): void => {
      attempts.delete(ip);
    },
  };
}
