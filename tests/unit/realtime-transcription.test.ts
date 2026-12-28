import { describe, it, expect, vi } from "vitest";

const decryptLog: string[] = [];

vi.mock("@lumo/lib/lumo-api-client/index.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@lumo/lib/lumo-api-client/index.js")>();
  class FakeEncryption {
    requestId = "req-1";
    async encryptRequestKey() {
      return "enc-request-key";
    }
    async encryptUint8Array(bytes: Uint8Array) {
      return `enc:${bytes.byteLength}`;
    }
    async decryptString(text: string) {
      decryptLog.push(text);
      if (text === "slow") await new Promise((r) => setTimeout(r, 30));
      return text.toUpperCase();
    }
  }
  return {
    ...actual,
    RequestEncryptionParams: {
      create: async () => new FakeEncryption(),
    },
  };
});

import {
  transcribeRealtime,
  REALTIME_SAMPLE_RATE,
} from "../../src/lumo-client/realtime-transcription.js";

class FakeWebSocket {
  static last: FakeWebSocket;
  listeners = new Map<string, Array<(ev: unknown) => void>>();
  sent: string[] = [];
  closed = false;
  readyState = 1;
  constructor(
    public url: string,
    public init?: { headers?: Record<string, string> },
  ) {
    FakeWebSocket.last = this;
  }
  addEventListener(event: string, fn: (ev: unknown) => void) {
    const list = this.listeners.get(event) ?? [];
    list.push(fn);
    this.listeners.set(event, list);
  }
  removeEventListener(event: string, fn: (ev: unknown) => void) {
    this.listeners.set(
      event,
      (this.listeners.get(event) ?? []).filter((f) => f !== fn),
    );
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  emit(event: string, ev: unknown) {
    for (const fn of [...(this.listeners.get(event) ?? [])]) fn(ev);
  }
  frames() {
    return this.sent.map((s) => JSON.parse(s) as Record<string, any>);
  }
}

const pcm = (bytes: number) => Buffer.alloc(bytes, 1);

describe("transcribeRealtime", () => {
  it("is exported with the 16 kHz contract constant", () => {
    expect(REALTIME_SAMPLE_RATE).toBe(16000);
  });

  it("streams audio in chunks, commits and resolves with the final transcript", async () => {
    const promise = transcribeRealtime({
      uid: "u",
      accessToken: "tok",
      pcm16: pcm(4096 * 14), // > one commit interval
      language: "de",
      enableEncryption: false,
      webSocket: FakeWebSocket as unknown as typeof WebSocket,
    });
    const ws = FakeWebSocket.last;
    ws.emit("open", {});
    await new Promise((r) => setTimeout(r, 10));

    const frames = ws.frames();
    expect(frames[0]).toEqual({
      type: "session.update",
      session: { input_audio_transcription: { language: "de" } },
    });
    const appends = frames.filter(
      (f) => f.type === "input_audio_buffer.append",
    );
    expect(appends.length).toBe(14);
    expect(appends[0].audio.format).toBe("wav");
    // Non-final commit after 12 appends, final commit at the end.
    const commits = frames.filter(
      (f) => f.type === "input_audio_buffer.commit",
    );
    expect(commits).toEqual([
      { type: "input_audio_buffer.commit", final: false },
      { type: "input_audio_buffer.commit", final: true },
    ]);
    expect(ws.init?.headers?.Authorization).toBe("Bearer tok");
    expect(ws.init?.headers?.["x-pm-uid"]).toBe("u");

    ws.emit("message", {
      data: JSON.stringify({
        type: "transcription.segment",
        segment_id: 0,
        text: "Hallo ",
        is_final: false,
      }),
    });
    ws.emit("message", {
      data: JSON.stringify({
        type: "transcription.segment",
        segment_id: 1,
        text: "Welt",
        is_final: false,
      }),
    });
    ws.emit("message", {
      data: JSON.stringify({
        type: "transcription.segment",
        segment_id: 0,
        text: "Hallo",
        is_final: true,
      }),
    });
    await expect(promise).resolves.toEqual({ text: "Hallo Welt" });
    expect(ws.closed).toBe(true);
  });

  it("rejects when the connection fails", async () => {
    const promise = transcribeRealtime({
      uid: "u",
      accessToken: "tok",
      pcm16: pcm(64),
      enableEncryption: false,
      webSocket: FakeWebSocket as unknown as typeof WebSocket,
    });
    FakeWebSocket.last.emit("error", {});
    await expect(promise).rejects.toThrow(/connection failed/);
  });

  it("rejects on server error frames but ignores the inactivity close", async () => {
    const promise = transcribeRealtime({
      uid: "u",
      accessToken: "tok",
      pcm16: pcm(64),
      enableEncryption: false,
      webSocket: FakeWebSocket as unknown as typeof WebSocket,
    });
    const ws = FakeWebSocket.last;
    ws.emit("open", {});
    await new Promise((r) => setTimeout(r, 10));
    ws.emit("message", {
      data: JSON.stringify({
        type: "error",
        message: "session closed due to inactivity",
      }),
    });
    ws.emit("message", {
      data: JSON.stringify({ type: "error", message: "quota exceeded" }),
    });
    await expect(promise).rejects.toThrow(/quota exceeded/);
  });

  it("encrypts audio and the session key and decrypts segments in arrival order", async () => {
    const promise = transcribeRealtime({
      uid: "u",
      accessToken: "tok",
      pcm16: pcm(64),
      webSocket: FakeWebSocket as unknown as typeof WebSocket,
    });
    await new Promise((r) => setTimeout(r, 10));
    const ws = FakeWebSocket.last;
    ws.emit("open", {});
    await new Promise((r) => setTimeout(r, 10));

    const frames = ws.frames();
    expect(frames[0].lumo).toEqual({
      request_key: "enc-request-key",
      request_id: "req-1",
      encrypted: true,
    });
    expect(frames[1].audio).toEqual({
      format: "wav",
      data: "enc:64",
      encrypted: true,
    });

    ws.emit("message", {
      data: JSON.stringify({
        type: "transcription.segment",
        segment_id: 0,
        text: "slow",
        encrypted: true,
      }),
    });
    ws.emit("message", {
      data: JSON.stringify({
        type: "transcription.segment",
        segment_id: 1,
        text: "fast",
        encrypted: true,
        is_final: true,
      }),
    });
    await expect(promise).resolves.toEqual({ text: "SLOW FAST" });
    expect(decryptLog).toEqual(["slow", "fast"]);
  });

  it("resolves with collected segments when the server closes after the final commit", async () => {
    const promise = transcribeRealtime({
      uid: "u",
      accessToken: "tok",
      pcm16: pcm(64),
      enableEncryption: false,
      webSocket: FakeWebSocket as unknown as typeof WebSocket,
    });
    const ws = FakeWebSocket.last;
    ws.emit("open", {});
    await new Promise((r) => setTimeout(r, 10));
    ws.emit("message", {
      data: JSON.stringify({
        type: "transcription.segment",
        segment_id: 0,
        text: "Hallo",
      }),
    });
    ws.emit("close", { code: 1000, reason: "" });
    await expect(promise).resolves.toEqual({ text: "Hallo" });
  });

  it("rejects on abort and timeout", async () => {
    const abort = new AbortController();
    abort.abort();
    await expect(
      transcribeRealtime({
        uid: "u",
        accessToken: "tok",
        pcm16: pcm(64),
        enableEncryption: false,
        webSocket: FakeWebSocket as unknown as typeof WebSocket,
        signal: abort.signal,
      }),
    ).rejects.toThrow(/aborted/);
    await expect(
      transcribeRealtime({
        uid: "u",
        accessToken: "tok",
        pcm16: pcm(64),
        enableEncryption: false,
        webSocket: FakeWebSocket as unknown as typeof WebSocket,
        timeoutMs: 10,
      }),
    ).rejects.toThrow(/timed out/);
  });

  it("returns an empty transcript for empty audio without opening a socket", async () => {
    await expect(
      transcribeRealtime({
        uid: "u",
        accessToken: "tok",
        pcm16: Buffer.alloc(0),
        webSocket: FakeWebSocket as unknown as typeof WebSocket,
      }),
    ).resolves.toEqual({ text: "" });
  });
});
