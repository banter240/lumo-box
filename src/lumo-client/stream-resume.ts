/**
 * In-stream resume helpers for Proton's resumable chat job.
 *
 * A transport interruption (read error, idle timeout, EOF without [DONE]) is
 * hidden from the OpenAI-compatible client: the box reopens the job's resume
 * endpoint and feeds the new byte stream into the same stream processor and
 * accumulators.
 */

import {
  newRecoveryState,
  type GenerationRecoveryState,
} from "@lumo/lib/lumo-api-client/core/recovery.js";
import { clientDisconnectedError } from "../app/const.js";

/** Resume attempts per completion round before falling back to the error path. */
export const MAX_RESUME_ATTEMPTS = 3;

/** Backoff before each resume attempt (ms). Independent of pacing.retry: this
 * is an in-stream reconnect, not a request retry. */
export const RESUME_BACKOFF_MS = [500, 1_000, 2_000] as const;

/** A stream that sends no bytes for this long is treated as interrupted. */
export const STREAM_IDLE_TIMEOUT_MS = 60_000;

/** Raised when a stream read stays silent past the idle timeout. */
export class StreamIdleError extends Error {
  constructor(timeoutMs: number) {
    super(`Stream idle timeout after ${timeoutMs}ms`);
    this.name = "StreamIdleError";
  }
}

/** Recovery state for the main chat completion (job id + resume token). */
export function newChatRecoveryJob(): GenerationRecoveryState {
  return newRecoveryState([], "message");
}

/** HTTP statuses meaning the job is gone and cannot be resumed. */
export function isJobGoneStatus(status: number | undefined): boolean {
  return status === 404 || status === 410 || status === 400;
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? clientDisconnectedError();
}

/** Reject as soon as `signal` aborts. */
export function abortableDelay(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Read one chunk, failing with StreamIdleError when no bytes arrive within
 * `idleTimeoutMs` and with the abort reason when `signal` fires first.
 */
export function abortableRead(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs: number,
  signal?: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      void reader.cancel().catch(() => undefined);
      reject(abortError(signal!));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      void reader.cancel().catch(() => undefined);
      reject(new StreamIdleError(idleTimeoutMs));
    }, idleTimeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    reader.read().then(
      (result) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

/**
 * Suppresses replayed text on a resumed stream.
 *
 * Upstream does not keep an offset across a resume, so the endpoint may
 * resend the message from its start. Incoming text is held in a buffer while
 * it still equals a prefix of the already-emitted text and is released once
 * it diverges. Only a replay from the start is dropped: matching a suffix
 * would strip legitimate repeated text (e.g. "ha" continuing as "ha ha").
 * One gate per stream target (message, reasoning).
 */
export class ReplayGate {
  private buffer = "";
  private resolved = false;

  constructor(private readonly getEmitted: () => string) {}

  /** Feed newly received text; returns the part to emit now (may be ""). */
  feed(text: string): string {
    if (this.resolved) return text;
    if (text.length === 0) return "";
    this.buffer += text;
    return this.resolve(false);
  }

  /** End of stream: flush anything still held (drop a pure replay prefix). */
  flush(): string {
    if (this.resolved) return "";
    return this.resolve(true);
  }

  private resolve(final: boolean): string {
    const emitted = this.getEmitted();
    const buffer = this.buffer;
    const release = (rest: string): string => {
      this.buffer = "";
      this.resolved = true;
      return rest;
    };

    if (emitted.length > 0) {
      // Replay from the message start, possibly still arriving.
      if (buffer.length <= emitted.length && emitted.startsWith(buffer)) {
        return final ? release("") : "";
      }
      if (
        buffer.length > emitted.length &&
        emitted.startsWith(buffer.slice(0, emitted.length))
      ) {
        return release(buffer.slice(emitted.length));
      }
    }
    return release(buffer);
  }
}
