/**
 * Speech-to-text over Proton's realtime transcription endpoint.
 *
 * Provenance: WebClients applications/lumo/src/app/components/Composer/hooks/useDictation.ts
 * carries the wire (session.update with U2L request key, input_audio_buffer
 * append/commit cadence, transcription.segment replace-in-place, final commit).
 * It is a React microphone hook and cannot be vendored as-is; the pure audio
 * helpers it imports ARE synced verbatim (core/realtime-audio.ts,
 * util/dictationLanguages.ts) and used here. Wire constants mirror the hook:
 * ai/v1/realtime, 12 appends per non-final commit, 16 kHz PCM16LE mono.
 *
 * Divergences: batch use instead of a live mic — the caller hands over one
 * finished utterance as PCM16 and gets the joined transcript when a segment
 * marked final arrives (or the server closes after the final commit). The
 * hook's energy-based VAD (silent chunks skipped, pause flushes a non-final
 * commit) is omitted: the audio is already recorded. Optional U2L encryption
 * mirrors the web app's session payload (and the box's chat path).
 */

import {
  DEFAULT_LUMO_PUB_KEY,
  RequestEncryptionParams,
  int16ArrayToBase64,
} from "@lumo/lib/lumo-api-client/index.js";
import { APP_VERSION_HEADER } from "@lumo/config.js";
import { REALTIME_AUDIO_SAMPLE_RATE } from "@lumo/lib/lumo-api-client/core/realtime-audio.js";
import { DICTATION_LANGUAGE_AUTO } from "@lumo/util/dictationLanguages.js";
import { logger } from "../app/logger.js";
import { errorMessage } from "../app/errors.js";
import { PROTON_URLS } from "../app/urls.js";

const REALTIME_PATH = "/api/ai/v1/realtime";

/** 16 kHz PCM16LE mono — the endpoint resamples nothing and silently returns
 * an empty transcript for any other rate (realtime-audio.ts upstream). */
export const REALTIME_SAMPLE_RATE = REALTIME_AUDIO_SAMPLE_RATE;

/** Appends per commit (~1 s of audio at 4 KiB frames): the scheduler starts a
 * turn only on commits, so a long utterance needs periodic non-final ones. */
const APPENDS_PER_COMMIT = 12;
const APPEND_CHUNK_BYTES = 4096;

/** Server-side idle close names itself in the error message; not a failure. */
const INACTIVITY_HINT = "inactivity";

const WS_OPEN = 1;

export interface RealtimeTranscriptionOptions {
  uid: string;
  accessToken: string;
  /** PCM16LE mono at 16 kHz (TARGET_SAMPLE_RATE), no WAV header. */
  pcm16: Buffer;
  language?: string;
  /** U2L-encrypt audio and the session key (default true, like the web app). */
  enableEncryption?: boolean;
  /** Test seam: overrides the realtime WebSocket URL. */
  url?: string;
  /** Test seam: WebSocket constructor override. */
  webSocket?: typeof WebSocket;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface RealtimeTranscriptionResult {
  text: string;
}

class RealtimeTranscriptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RealtimeTranscriptionError";
  }
}

function realtimeUrl(): string {
  return `${PROTON_URLS.LUMO_REALTIME}${REALTIME_PATH}`;
}

function pcm16Base64(slice: Buffer): string {
  const samples = new Int16Array(
    slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
  );
  return int16ArrayToBase64(samples);
}

/**
 * Transcribe one utterance. Resolves with the full transcript after the final
 * segment, rejects on auth/upstream failure, timeout or abort.
 */
export async function transcribeRealtime(
  options: RealtimeTranscriptionOptions,
): Promise<RealtimeTranscriptionResult> {
  const {
    uid,
    accessToken,
    pcm16,
    language,
    enableEncryption = true,
    signal,
    timeoutMs = 120_000,
  } = options;
  if (pcm16.length === 0) return { text: "" };

  const encryption = enableEncryption
    ? await createSessionEncryption()
    : undefined;

  // Node's WebSocket (undici) takes a non-standard Init dictionary with
  // headers; the DOM lib type only knows (url, protocols).
  type WsWithInit = new (
    url: string,
    init?: { headers: Record<string, string> },
  ) => WebSocket;
  const WebSocketImpl = (options.webSocket ??
    globalThis.WebSocket) as unknown as WsWithInit;
  const ws = new WebSocketImpl(options.url ?? realtimeUrl(), {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "x-pm-uid": uid,
      "x-pm-appversion": APP_VERSION_HEADER,
      Origin: PROTON_URLS.LUMO_BASE,
    },
  });

  return new Promise<RealtimeTranscriptionResult>((resolve, reject) => {
    const segments = new Map<number, string>();
    let settled = false;
    let finalCommitSent = false;
    let timer: NodeJS.Timeout | undefined;

    const transcriptText = () =>
      [...segments.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, segmentText]) => segmentText.trim())
        .filter((segmentText) => segmentText.length > 0)
        .join(" ");

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      for (const handler of listeners) {
        ws.removeEventListener(handler.event, handler.fn as EventListener);
      }
      try {
        ws.close();
      } catch {
        // already closed
      }
      fn();
    };
    const succeed = () => finish(() => resolve({ text: transcriptText() }));
    const fail = (reason: string) =>
      finish(() => reject(new RealtimeTranscriptionError(reason)));
    const onAbort = () => fail("transcription aborted");

    const listeners: Array<{ event: string; fn: (ev: unknown) => void }> = [];
    const on = <E>(event: string, fn: (ev: E) => void) => {
      listeners.push({ event, fn: fn as (ev: unknown) => void });
      ws.addEventListener(event, fn as EventListener);
    };

    const sendIfOpen = (payload: unknown) => {
      if (settled || ws.readyState !== WS_OPEN) return false;
      ws.send(JSON.stringify(payload));
      return true;
    };

    timer = setTimeout(() => fail("transcription timed out"), timeoutMs);
    if (signal) {
      if (signal.aborted) {
        fail("transcription aborted");
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    // Decrypt is async; process frames strictly in arrival order so a slow
    // decrypt cannot overwrite a newer segment revision (the hook's
    // wsMessageChainRef invariant).
    let messageChain = Promise.resolve();
    on<MessageEvent>("message", (event) => {
      messageChain = messageChain
        .then(() => handleMessage(event.data))
        .catch((error) => {
          logger.warn(
            { error: errorMessage(error) },
            "realtime: failed to handle server frame",
          );
          fail("realtime transcription frame handling failed");
        });
    });
    on<Event>("error", () => fail("realtime transcription connection failed"));
    on<CloseEvent>("close", (event) => {
      // Wait for pending frame handling so the last segment is in before
      // deciding whether the close ends a finished utterance.
      messageChain = messageChain
        .then(() => {
          // An intentional stop (we resolved) is already settled.
          if (settled) return;
          // The server ends the session on its own after the final commit;
          // a clean close then (or the inactivity frame) is the end of a
          // finished utterance, not a failure.
          if (finalCommitSent && segments.size > 0) {
            succeed();
            return;
          }
          fail(
            `realtime transcription closed (${event.code}${
              event.reason ? `: ${event.reason}` : ""
            })`,
          );
        })
        .catch(() => undefined);
    });
    on<Event>("open", () => {
      void startSession();
    });

    const startSession = async () => {
      try {
        const sessionUpdate: Record<string, unknown> = {
          type: "session.update",
        };
        if (language && language !== DICTATION_LANGUAGE_AUTO) {
          sessionUpdate.session = {
            input_audio_transcription: { language },
          };
        }
        if (encryption) {
          const requestKey =
            await encryption.params.encryptRequestKey(DEFAULT_LUMO_PUB_KEY);
          sessionUpdate.lumo = {
            request_key: requestKey,
            request_id: encryption.params.requestId,
            encrypted: true,
          };
        }
        if (settled) return;
        if (!sendIfOpen(sessionUpdate)) return;
        await sendAudio();
      } catch (error) {
        fail(errorMessage(error));
      }
    };

    const sendAudio = async () => {
      let appends = 0;
      for (
        let offset = 0;
        offset < pcm16.length;
        offset += APPEND_CHUNK_BYTES
      ) {
        if (settled) return;
        const slice = pcm16.subarray(offset, offset + APPEND_CHUNK_BYTES);
        const audio: Record<string, unknown> = { format: "wav" };
        if (encryption) {
          audio.data = await encryption.params.encryptUint8Array(
            toUint8Array(slice),
          );
          audio.encrypted = true;
        } else {
          audio.data = pcm16Base64(slice);
        }
        if (settled) return;
        if (!sendIfOpen({ type: "input_audio_buffer.append", audio })) return;
        appends += 1;
        if (appends % APPENDS_PER_COMMIT === 0) {
          if (
            !sendIfOpen({
              type: "input_audio_buffer.commit",
              final: false,
            })
          )
            return;
        }
      }
      if (sendIfOpen({ type: "input_audio_buffer.commit", final: true })) {
        finalCommitSent = true;
      }
    };

    const handleMessage = async (raw: unknown) => {
      let message: {
        type?: string;
        segment_id?: number;
        is_final?: boolean;
        text?: string;
        encrypted?: boolean;
        message?: string;
      };
      try {
        message = JSON.parse(String(raw));
      } catch {
        logger.debug("realtime: unparsable server frame");
        return;
      }
      if (message.type === "transcription.segment") {
        if (typeof message.segment_id !== "number") return;
        const text =
          message.encrypted && encryption
            ? await encryption.params.decryptString(message.text ?? "")
            : (message.text ?? "");
        if (settled) return;
        segments.set(message.segment_id, text);
        if (message.is_final) {
          succeed();
        }
      } else if (message.type === "error") {
        const serverMessage = message.message ?? "realtime transcription error";
        // Idle close is the server ending a finished session, not a failure.
        if (serverMessage.includes(INACTIVITY_HINT)) {
          if (finalCommitSent && segments.size > 0) succeed();
          return;
        }
        fail(serverMessage);
      }
    };
  });
}

function toUint8Array(buf: Buffer): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(buf.byteLength);
  copy.set(buf);
  return copy;
}

interface SessionEncryption {
  params: RequestEncryptionParams;
}

async function createSessionEncryption(): Promise<SessionEncryption> {
  const params = await RequestEncryptionParams.create(undefined, undefined, {
    enableU2LEncryption: true,
    autoGenerateEncryption: true,
  });
  if (!params) throw new Error("Could not create realtime request encryption");
  return { params };
}
