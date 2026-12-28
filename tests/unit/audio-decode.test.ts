import { describe, it, expect } from "vitest";
import {
  AudioDecodeError,
  decodeAudio,
  parseMultipart,
} from "../../src/api/audio.js";

/** Build a PCM16 WAV file around raw little-endian samples. */
function makeWav(opts: {
  sampleRate: number;
  channels: number;
  bits?: number;
  format?: number;
  samples: number[];
}): Buffer {
  const bits = opts.bits ?? 16;
  const data = Buffer.alloc(opts.samples.length * 2);
  opts.samples.forEach((s, i) => data.writeInt16LE(s, i * 2));
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(opts.format ?? 1, 0);
  fmt.writeUInt16LE(opts.channels, 2);
  fmt.writeUInt32LE(opts.sampleRate, 4);
  fmt.writeUInt32LE(opts.sampleRate * opts.channels * (bits / 8), 8);
  fmt.writeUInt16LE(opts.channels * (bits / 8), 12);
  fmt.writeUInt16LE(bits, 14);
  const header = Buffer.alloc(12);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "ascii");
  const fmtChunk = Buffer.alloc(8);
  fmtChunk.write("fmt ", 0, "ascii");
  fmtChunk.writeUInt32LE(16, 4);
  const dataChunk = Buffer.alloc(8);
  dataChunk.write("data", 0, "ascii");
  dataChunk.writeUInt32LE(data.length, 4);
  return Buffer.concat([header, fmtChunk, fmt, dataChunk, data]);
}

describe("decodeAudio", () => {
  it("extracts PCM16 samples from a 16 kHz mono WAV unchanged", () => {
    const wav = makeWav({
      sampleRate: 16000,
      channels: 1,
      samples: [100, -200, 300, -400],
    });
    const decoded = decodeAudio(wav);
    expect(decoded.pcm16.length).toBe(8);
    expect(decoded.pcm16.readInt16LE(0)).toBe(100);
    expect(decoded.pcm16.readInt16LE(6)).toBe(-400);
  });

  it("downmixes stereo to mono", () => {
    // frames: (100, 300) (-200, -400)
    const wav = makeWav({
      sampleRate: 16000,
      channels: 2,
      samples: [100, 300, -200, -400],
    });
    const decoded = decodeAudio(wav);
    expect(decoded.pcm16.length).toBe(4);
    expect(decoded.pcm16.readInt16LE(0)).toBe(200);
    expect(decoded.pcm16.readInt16LE(2)).toBe(-300);
  });

  it("resamples 48 kHz to 16 kHz (one third the samples)", () => {
    const samples = new Array(4800).fill(1000);
    const wav = makeWav({ sampleRate: 48000, channels: 1, samples });
    const decoded = decodeAudio(wav);
    expect(decoded.pcm16.length / 2).toBe(1600);
  });

  it("accepts bare PCM16LE as 16 kHz mono when allowed", () => {
    const raw = Buffer.alloc(320);
    raw.writeInt16LE(1234, 0);
    const decoded = decodeAudio(raw, { allowRawPcm: true });
    expect(decoded.pcm16.length).toBe(320);
    expect(decoded.pcm16.readInt16LE(0)).toBe(1234);
  });

  it("rejects non-WAV bytes unless raw PCM is explicitly allowed", () => {
    expect(() => decodeAudio(Buffer.alloc(320))).toThrow(AudioDecodeError);
  });

  it("rejects non-PCM WAV encodings and odd-length raw data", () => {
    const wav = makeWav({
      sampleRate: 16000,
      channels: 1,
      samples: [1, 2],
      format: 3,
    });
    expect(() => decodeAudio(wav)).toThrow(AudioDecodeError);
    expect(() => decodeAudio(Buffer.from([1, 2, 3]))).toThrow(AudioDecodeError);
  });
});

describe("parseMultipart", () => {
  it("splits boundary-delimited parts and keeps file bytes intact", () => {
    const boundary = "----test-boundary";
    const fileBytes = Buffer.from([0, 1, 2, 0xff, 0x0d, 0x0a]);
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\nlumo\r\n`,
      ),
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\nContent-Type: audio/wav\r\n\r\n`,
      ),
      fileBytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const parts = parseMultipart(
      body,
      `multipart/form-data; boundary=${boundary}`,
    );
    expect(parts.map((p) => p.name)).toEqual(["model", "file"]);
    expect(parts[0].data.toString()).toBe("lumo");
    expect(parts[1].filename).toBe("a.wav");
    expect(parts[1].data.equals(fileBytes)).toBe(true);
  });
});

describe("normalizeLanguage", () => {
  it("maps locale tags onto the supported transcription languages", async () => {
    const { normalizeLanguage } =
      await import("../../src/api/routes/audio-transcriptions.js");
    expect(normalizeLanguage("de")).toBe("de");
    expect(normalizeLanguage("de-DE")).toBe("de");
    expect(normalizeLanguage("zh-HK")).toBe("yue");
    expect(normalizeLanguage("tl-PH")).toBe("fil");
    expect(normalizeLanguage("auto")).toBeUndefined();
    expect(normalizeLanguage("xx")).toBeUndefined();
    expect(normalizeLanguage(undefined)).toBeUndefined();
  });
});
