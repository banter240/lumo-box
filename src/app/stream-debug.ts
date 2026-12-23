/**
 * Stream-lifecycle debug logging: a client-visible abort arrives right
 * after a thinking block with no server-side trace of which stream failed.
 * This module is the single funnel for stream diagnostics on BOTH sides:
 *  - outbound SSE (client <- box): every write/end/error/close on res
 *  - inbound upstream (box <- Proton): every read loop start/end/error
 *
 * OPT-IN via `log.streamDebug` in config.yaml (default false): when true,
 * every line is emitted at logger.info, so a normal box (log.level=info)
 * records the full trail. Temporary debugging aid — disable when done.
 * EXCEPTION: the abort-phrase scan (`scanForSuspect`) is ALWAYS active —
 * it only logs when the suspect phrase actually appears (WARN), so it
 * costs nothing in normal operation and catches the failure whenever
 * it recurs.
 * Payload excerpt (600 chars) is on by default when enabled;
 * `LUMO_STREAM_DEBUG_PAYLOAD=0` turns it off (it contains user content).
 */

import type { Response } from "express";
import { logger } from "./logger.js";
import { tryGetServerConfig } from "./config.js";

const payloadDebug = () => process.env.LUMO_STREAM_DEBUG_PAYLOAD !== "0";

/** Config toggle, default OFF (opt-in debugging aid; also off when config
 * is not initialized: CLI/tests stay quiet by default). */
function streamDebugEnabled(): boolean {
  try {
    return tryGetServerConfig()?.log.streamDebug ?? false;
  } catch {
    return false;
  }
}

/**
 * Phrases that betray the client-side abort message ("I ran into repeated
 * errors while using my tools, …"). If one of them shows up in a frame the
 * box WRITES to the client, it came from the model (relayed from Proton) — if
 * the box's outbound frames never contain it, the client generated it.
 * Always WARN so a live box at log.level=info records the hit.
 */
const SUSPECT_PHRASES = [
  "ran into repeated errors",
  "repeated errors while using my tools",
  "rephrasing your question",
];

/** Returns the phrase that matched, or null. */
export function suspectPhrase(text: string): string | null {
  for (const p of SUSPECT_PHRASES) if (text.includes(p)) return p;
  return null;
}

/** Flag a payload that contains a suspect phrase (always WARN). */
export function scanForSuspect(
  text: string,
  where: string,
  extra: Record<string, unknown> = {},
): void {
  const hit = suspectPhrase(text);
  if (!hit) return;
  logger.warn(
    {
      streamDebug: `${where}.suspect`,
      phrase: hit,
      bytes: text.length,
      excerpt: text.slice(Math.max(0, text.indexOf(hit) - 120), text.indexOf(hit) + 200),
      ...extra,
    },
    `[stream] ${where}.suspect — abort phrase seen in payload`,
  );
}

function excerpt(payload: string): string | undefined {
  if (!payloadDebug()) return undefined;
  return payload.length > 600 ? `${payload.slice(0, 600)}…` : payload;
}

export function streamDebug(
  tag: string,
  fields: Record<string, unknown> = {},
): void {
  if (!streamDebugEnabled()) return;
  logger.info({ streamDebug: tag, ...fields }, `[stream] ${tag}`);
}

export function streamWarn(
  tag: string,
  fields: Record<string, unknown> = {},
): void {
  logger.warn({ streamDebug: tag, ...fields }, `[stream] ${tag}`);
}

const WRITE_STATE = (res: Response) => ({
  writable: res.writable,
  writableEnded: res.writableEnded,
  writableFinished: res.writableFinished,
  destroyed: res.destroyed,
  headersSent: res.headersSent,
});

/** Attach close/error/finish listeners to an SSE response so a mid-stream
 * socket drop is visible even when no further write happens. */
export function attachSseDiagnostics(res: Response, label: string): void {
  streamDebug(`${label}.open`, WRITE_STATE(res));
  res.on("close", () => streamDebug(`${label}.res.close`, WRITE_STATE(res)));
  res.on("finish", () => streamDebug(`${label}.res.finish`, WRITE_STATE(res)));
  res.on("error", (error) =>
    streamWarn(`${label}.res.error`, { error, ...WRITE_STATE(res) }),
  );
  res.on("drain", () => streamDebug(`${label}.res.drain`, WRITE_STATE(res)));
}

/** Write an SSE frame with full state logging; returns false when the
 * socket is already gone (caller decides whether that is fatal). */
export function sseWrite(
  res: Response,
  label: string,
  payload: string,
): boolean {
  if (res.writableEnded || res.destroyed) {
    streamWarn(`${label}.write.after.end`, {
      bytes: payload.length,
      ...WRITE_STATE(res),
    });
    return false;
  }
  const ok = res.write(payload);
  scanForSuspect(payload, label, { direction: "box->client" });
  const ex = excerpt(payload);
  streamDebug(`${label}.write`, {
    bytes: payload.length,
    backpressure: ok === false,
    ...(ex ? { excerpt: ex } : {}),
    ...WRITE_STATE(res),
  });
  return true;
}
