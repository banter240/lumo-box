/**
 * Audio ingestion for /v1/audio/transcriptions.
 *
 * OpenAI STT clients send a file container (usually WAV) as multipart/form-data.
 * The realtime endpoint only takes raw PCM16LE mono at 16 kHz, so the container
 * is unwrapped here and resampled with Proton's synced downsampler
 * (packages/lumo/src/lib/lumo-api-client/core/realtime-audio.ts).
 */

import { downsampleTo16kHzPCM16 } from "@lumo/lib/lumo-api-client/index.js";
import { REALTIME_SAMPLE_RATE } from "../lumo-client/realtime-transcription.js";

export interface DecodedAudio {
  pcm16: Buffer;
}

export class AudioDecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AudioDecodeError";
  }
}

/** Parse a RIFF/WAVE file and return its fmt fields plus PCM data. */
function parseWav(buf: Buffer): {
  fmt: {
    audioFormat: number;
    channels: number;
    sampleRate: number;
    bitsPerSample: number;
  };
  data: Buffer;
} {
  if (
    buf.length < 12 ||
    buf.toString("ascii", 0, 4) !== "RIFF" ||
    buf.toString("ascii", 8, 12) !== "WAVE"
  ) {
    throw new AudioDecodeError("Not a RIFF/WAVE audio file");
  }
  let offset = 12;
  let fmt:
    | {
        audioFormat: number;
        channels: number;
        sampleRate: number;
        bitsPerSample: number;
      }
    | undefined;
  let data: Buffer | undefined;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === "fmt ") {
      if (size < 16 || body + 16 > buf.length)
        throw new AudioDecodeError("Truncated WAV fmt chunk");
      fmt = {
        audioFormat: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bitsPerSample: buf.readUInt16LE(body + 14),
      };
    } else if (id === "data") {
      // Streaming writers leave size 0 or a placeholder; clamp to the buffer.
      const end =
        size === 0 || body + size > buf.length ? buf.length : body + size;
      data = buf.subarray(body, end);
      break;
    }
    offset = body + size + (size & 1);
  }
  if (!fmt) throw new AudioDecodeError("WAV has no fmt chunk");
  if (!data) throw new AudioDecodeError("WAV has no data chunk");
  return { fmt, data };
}

/** Downmix to mono and resample to 16 kHz, returning PCM16LE. */
function toMono16k(
  samples: Int16Array,
  sampleRate: number,
  channels: number,
): Int16Array {
  // Mono mixdown first so the resampler sees one stream.
  let mono = samples;
  if (channels > 1) {
    const frames = Math.floor(samples.length / channels);
    mono = new Int16Array(frames);
    for (let i = 0; i < frames; i++) {
      let sum = 0;
      for (let ch = 0; ch < channels; ch++) sum += samples[i * channels + ch];
      mono[i] = Math.round(sum / channels);
    }
  }
  if (sampleRate === REALTIME_SAMPLE_RATE) return mono;
  // Upstream works on browser Float32 frames; convert to the [-1, 1] range and
  // reuse its resampler (same nearest-neighbour the web dictation uses).
  const floats = new Float32Array(mono.length);
  for (let i = 0; i < mono.length; i++) floats[i] = mono[i] / 0x8000;
  return downsampleTo16kHzPCM16(floats, sampleRate);
}

/**
 * Decode an uploaded audio file into 16 kHz mono PCM16LE.
 * Supports PCM16 WAV (the shape ffmpeg and HA's TTS/STT pipelines emit) and
 * bare PCM16LE (assumed 16 kHz mono). Other containers are rejected with a
 * message the client can act on.
 */
export function decodeAudio(
  bytes: Buffer,
  options: { allowRawPcm?: boolean } = {},
): DecodedAudio {
  if (bytes.length >= 4 && bytes.toString("ascii", 0, 4) === "RIFF") {
    const { fmt, data } = parseWav(bytes);
    if (fmt.audioFormat !== 1) {
      throw new AudioDecodeError(
        `Unsupported WAV encoding (format ${fmt.audioFormat}); send PCM16 WAV`,
      );
    }
    if (fmt.bitsPerSample !== 16) {
      throw new AudioDecodeError(
        `Unsupported WAV bit depth (${fmt.bitsPerSample}); send 16-bit PCM`,
      );
    }
    const sampleCount = Math.floor(data.length / 2);
    const samples = new Int16Array(sampleCount);
    for (let i = 0; i < sampleCount; i++) samples[i] = data.readInt16LE(i * 2);
    const pcm = toMono16k(samples, fmt.sampleRate, fmt.channels);
    return {
      pcm16: Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength),
    };
  }
  // Bare PCM16LE mono @ 16 kHz, only when the caller asked for it (raw HTTP
  // body). An uploaded file that is not a WAV is a format error, not PCM.
  if (!options.allowRawPcm) {
    throw new AudioDecodeError(
      "Unsupported audio format; send a PCM16 WAV file",
    );
  }
  if (bytes.length % 2 !== 0) {
    throw new AudioDecodeError(
      "Unsupported audio format; send a PCM16 WAV file",
    );
  }
  return { pcm16: bytes };
}

export interface MultipartPart {
  name: string;
  filename?: string;
  data: Buffer;
}

/**
 * Minimal multipart/form-data parser for small audio uploads. Avoids a
 * dependency: the boundary split is all OpenAI-style STT clients need.
 */
export function parseMultipart(
  body: Buffer,
  contentType: string,
): MultipartPart[] {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = match?.[1] ?? match?.[2];
  if (!boundary) throw new AudioDecodeError("multipart body without boundary");
  const delimiter = Buffer.from(`--${boundary}`);
  const parts: MultipartPart[] = [];

  let pos = body.indexOf(delimiter);
  if (pos < 0) throw new AudioDecodeError("multipart body has no boundary");
  pos += delimiter.length;

  while (pos < body.length) {
    // "--" closes the stream.
    if (body[pos] === 0x2d && body[pos + 1] === 0x2d) break;
    // Skip CRLF after the delimiter.
    if (body[pos] === 0x0d && body[pos + 1] === 0x0a) pos += 2;

    const headerEnd = body.indexOf("\r\n\r\n", pos, "latin1");
    if (headerEnd < 0) break;
    const headerText = body.toString("latin1", pos, headerEnd);
    const dataStart = headerEnd + 4;
    const next = body.indexOf(delimiter, dataStart);
    if (next < 0) break;
    // The CRLF before the next delimiter belongs to the boundary, not data.
    let dataEnd = next;
    if (body[dataEnd - 2] === 0x0d && body[dataEnd - 1] === 0x0a) dataEnd -= 2;

    const headers: Record<string, string> = {};
    for (const line of headerText.split("\r\n")) {
      const colon = line.indexOf(":");
      if (colon > 0) {
        headers[line.slice(0, colon).trim().toLowerCase()] = line
          .slice(colon + 1)
          .trim();
      }
    }
    const disposition = headers["content-disposition"] ?? "";
    const nameMatch = /\bname="([^"]*)"/i.exec(disposition);
    const filenameMatch = /\bfilename="([^"]*)"/i.exec(disposition);
    parts.push({
      name: nameMatch?.[1] ?? "",
      filename: filenameMatch?.[1],
      data: body.subarray(dataStart, dataEnd),
    });
    pos = next + delimiter.length;
  }
  return parts;
}
