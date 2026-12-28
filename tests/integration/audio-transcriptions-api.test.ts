/**
 * Integration tests for POST /v1/audio/transcriptions.
 *
 * The realtime WebSocket is replaced via a fake auth provider and a mocked
 * transcribeRealtime, so the route's HTTP surface (multipart parsing, audio
 * decode, error mapping, response formats) is exercised without Proton.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

const transcribeMock = vi.fn();
vi.mock("../../src/lumo-client/realtime-transcription.js", () => ({
  REALTIME_SAMPLE_RATE: 16000,
  transcribeRealtime: (...args: unknown[]) => transcribeMock(...args),
}));

import { createTestServer, type TestServer } from "../helpers/test-server.js";
import type { AuthManager } from "../../src/auth/manager.js";

function wav(sampleRate = 16000, samples = 320): Buffer {
  const data = Buffer.alloc(samples * 2);
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1, 0);
  fmt.writeUInt16LE(1, 2);
  fmt.writeUInt32LE(sampleRate, 4);
  fmt.writeUInt32LE(sampleRate * 2, 8);
  fmt.writeUInt16LE(2, 12);
  fmt.writeUInt16LE(16, 14);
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

function multipart(
  fields: Record<string, string>,
  file: Buffer,
): {
  content: Buffer;
  contentType: string;
} {
  const boundary = "----box-test";
  const chunks: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
      ),
    );
  }
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="speech.wav"\r\nContent-Type: audio/wav\r\n\r\n`,
    ),
  );
  chunks.push(file);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return {
    content: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

function fakeAuth(): AuthManager {
  return {
    getProvider: () => ({
      isValid: () => true,
      getUid: () => "uid-1",
      getAccessToken: () => "token-1",
    }),
  } as unknown as AuthManager;
}

describe("/v1/audio/transcriptions", () => {
  let ts: TestServer;

  beforeAll(async () => {
    transcribeMock.mockReset();
    ts = await createTestServer("success", {
      deps: { authManager: fakeAuth() },
    });
  });
  afterAll(async () => {
    await ts.close();
  });

  it("transcribes a multipart WAV upload and forwards language", async () => {
    transcribeMock.mockResolvedValue({ text: "light on please" });
    const body = multipart({ language: "en", model: "lumo" }, wav());
    const res = await fetch(`${ts.baseUrl}/v1/audio/transcriptions`, {
      method: "POST",
      headers: { "Content-Type": body.contentType },
      body: body.content as unknown as BodyInit,
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ text: "light on please" });

    const call = transcribeMock.mock.calls.at(-1)![0] as Record<
      string,
      unknown
    >;
    expect(call.uid).toBe("uid-1");
    expect(call.accessToken).toBe("token-1");
    expect(call.language).toBe("en");
    expect((call.pcm16 as Buffer).length).toBe(640);
  });

  it("returns plain text for response_format=text", async () => {
    transcribeMock.mockResolvedValue({ text: "hello" });
    const body = multipart({ response_format: "text" }, wav());
    const res = await fetch(`${ts.baseUrl}/v1/audio/transcriptions`, {
      method: "POST",
      headers: { "Content-Type": body.contentType },
      body: body.content as unknown as BodyInit,
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("hello");
  });

  it("rejects an unsupported container with 400", async () => {
    const body = multipart({}, Buffer.from("not audio at all!")); // odd length: not PCM16
    const res = await fetch(`${ts.baseUrl}/v1/audio/transcriptions`, {
      method: "POST",
      headers: { "Content-Type": body.contentType },
      body: body.content as unknown as BodyInit,
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error.param).toBe("file");
  });

  it("answers 503 without a valid Proton session", async () => {
    const noAuth = await createTestServer("success");
    try {
      const body = multipart({}, wav());
      const res = await fetch(`${noAuth.baseUrl}/v1/audio/transcriptions`, {
        method: "POST",
        headers: { "Content-Type": body.contentType },
        body: body.content as unknown as BodyInit,
      });
      expect(res.status).toBe(503);
    } finally {
      await noAuth.close();
    }
  });

  it("maps upstream failures to 502", async () => {
    transcribeMock.mockRejectedValue(new Error("boom"));
    const body = multipart({}, wav());
    const res = await fetch(`${ts.baseUrl}/v1/audio/transcriptions`, {
      method: "POST",
      headers: { "Content-Type": body.contentType },
      body: body.content as unknown as BodyInit,
    });
    expect(res.status).toBe(502);
    expect((await res.json()).error.message).toContain("boom");
  });
});
