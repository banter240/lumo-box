import { describe, it, expect, vi, afterEach } from "vitest";
import { LumoClient } from "../../src/lumo-client/client.js";
import { Role } from "../../src/lumo-client/types.js";
import type {
  ProtonApiError,
  ProtonApiOptions,
} from "../../src/lumo-client/types.js";
import {
  MAX_RESUME_ATTEMPTS,
  RESUME_BACKOFF_MS,
  ReplayGate,
  STREAM_IDLE_TIMEOUT_MS,
  abortableRead,
  StreamIdleError,
} from "../../src/lumo-client/stream-resume.js";
import { createProtonApi } from "../../src/auth/api-factory.js";

const enc = new TextEncoder();
const line = (c: object) => `data:${JSON.stringify(c)}\n`;
const cc = (delta: object, extra: object = {}) => ({
  object: "CompletionChunk",
  model: "lumo-max",
  choices: [{ index: 0, delta }],
  ...extra,
});

/** Stream that emits the given byte chunks, then errors after the last one. */
function failingStream(
  parts: string[],
  error: Error,
): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      if (i < parts.length) {
        controller.enqueue(enc.encode(parts[i++]));
        return;
      }
      controller.error(error);
    },
  });
}

/** Stream that emits the given byte chunks and then closes (EOF), no [DONE]. */
function eofStream(parts: string[]): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      if (i < parts.length) {
        controller.enqueue(enc.encode(parts[i++]));
        return;
      }
      controller.close();
    },
  });
}

/** Stream that emits the chunks and then stays silent forever. */
function hangingStream(parts: string[] = []): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      if (i < parts.length) {
        controller.enqueue(enc.encode(parts[i++]));
        return;
      }
      return new Promise<void>(() => undefined);
    },
  });
}

function okStream(parts: string[]): ReadableStream<Uint8Array> {
  return eofStream([...parts, line2Done()]);
}

function line2Done(): string {
  return "data:[DONE]\n";
}

function makeResumableClient(
  handler: (opts: ProtonApiOptions) => Promise<unknown>,
) {
  const api = vi.fn(async (opts: ProtonApiOptions) => handler(opts));
  const client = new LumoClient(api as never, { enableEncryption: false });
  return { client, api };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("ReplayGate", () => {
  it("drops a replayed prefix that arrives in pieces, then releases new text", () => {
    let emitted = "Hello world";
    const gate = new ReplayGate(() => emitted);
    expect(gate.feed("Hel")).toBe("");
    expect(gate.feed("lo wor")).toBe("");
    expect(gate.feed("ld!")).toBe("!");
  });

  it("releases text when the resumed stream starts after the emitted text", () => {
    const gate = new ReplayGate(() => "Hello world");
    expect(gate.feed("continue")).toBe("continue");
  });

  it("does not strip text that merely repeats the tail", () => {
    const gate = new ReplayGate(() => "Hello world");
    expect(gate.feed("world again")).toBe("world again");
  });

  it("does not hold a full-length repeat of emitted text", () => {
    const gate = new ReplayGate(() => "abc");
    expect(gate.feed("abc")).toBe("");
    expect(gate.flush()).toBe("");
  });

  it("treats a partial prefix as a whole replay at flush", () => {
    const gate = new ReplayGate(() => "abcdef");
    expect(gate.feed("abc")).toBe("");
    expect(gate.flush()).toBe("");
  });
});

describe("abortableRead", () => {
  it("rejects with StreamIdleError after the idle timeout", async () => {
    vi.useFakeTimers();
    const reader = hangingStream().getReader();
    const promise = abortableRead(reader, 1_000);
    const rejection = expect(promise).rejects.toBeInstanceOf(StreamIdleError);
    await vi.advanceTimersByTimeAsync(1_000);
    await rejection;
  });
});

describe("LumoClient resumable stream", () => {
  it("normal stream: no resume call and body carries no job marker", async () => {
    const { client, api } = makeResumableClient(async () =>
      okStream([line(cc({ content: "hello" }))]),
    );
    const res = await client.chatWithHistory([
      { role: Role.User, content: "hi" },
    ]);
    expect(res.message.content).toBe("hello");
    expect(api).toHaveBeenCalledTimes(1);
    expect((api.mock.calls[0][0] as ProtonApiOptions).url).toContain(
      "chat/completions",
    );
  });

  it("resumes after a read error and drops the replayed prefix", async () => {
    const chunks: string[] = [];
    const { client, api } = makeResumableClient(async (opts) => {
      if (opts.method === "get") {
        return okStream([
          line(cc({ content: "Hel" })),
          line(cc({ content: "lo world" })),
        ]);
      }
      return failingStream(
        [line(cc({ content: "Hello" }))],
        new Error("socket hang up"),
      );
    });

    const res = await client.chatWithHistory(
      [{ role: Role.User, content: "hi" }],
      (c) => chunks.push(c),
    );

    expect(res.message.content).toBe("Hello world");
    expect(chunks.join("")).toBe("Hello world");
    const getCalls = api.mock.calls
      .map((c) => c[0] as ProtonApiOptions)
      .filter((o) => o.method === "get");
    expect(getCalls).toHaveLength(1);
    expect(getCalls[0].url).toMatch(/^ai\/v1\/jobs\/.+\/resume$/);
    expect(getCalls[0].headers?.["x-lumo-resume-token"]).toMatch(
      /^[0-9a-f]{64}$/,
    );

    // The initial POST carried the same job id + token.
    const post = api.mock.calls[0][0] as ProtonApiOptions;
    const postBody = post.data as {
      lumo: { job_id: string; resumable: boolean };
    };
    expect(postBody.lumo.resumable).toBe(true);
    expect(post.headers?.["x-lumo-resume-token"]).toHaveLength(64);
    expect(getCalls[0].url).toBe(
      `ai/v1/jobs/${encodeURIComponent(postBody.lumo.job_id)}/resume`,
    );
    expect(getCalls[0].headers?.["x-lumo-resume-token"]).toBe(
      post.headers?.["x-lumo-resume-token"],
    );
  });

  it("resumes on EOF without [DONE]", async () => {
    const { client, api } = makeResumableClient(async (opts) => {
      if (opts.method === "get") {
        return okStream([line(cc({ content: " world" }))]);
      }
      return eofStream([line(cc({ content: "Hello" }))]);
    });
    const res = await client.chatWithHistory([
      { role: Role.User, content: "hi" },
    ]);
    expect(res.message.content).toBe("Hello world");
    expect(
      api.mock.calls.filter((c) => (c[0] as ProtonApiOptions).method === "get"),
    ).toHaveLength(1);
  });

  it("resumes on idle timeout", async () => {
    vi.useFakeTimers();
    const { client, api } = makeResumableClient(async (opts) => {
      if (opts.method === "get") {
        return okStream([line(cc({ content: " done" }))]);
      }
      return hangingStream([line(cc({ content: "start" }))]);
    });
    const promise = client.chatWithHistory([
      { role: Role.User, content: "hi" },
    ]);
    await vi.advanceTimersByTimeAsync(STREAM_IDLE_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(RESUME_BACKOFF_MS[0]);
    const res = await promise;
    expect(res.message.content).toBe("start done");
    expect(
      api.mock.calls.filter((c) => (c[0] as ProtonApiOptions).method === "get"),
    ).toHaveLength(1);
  });

  it(`gives up after ${MAX_RESUME_ATTEMPTS} failed resumes`, async () => {
    vi.useFakeTimers();
    const { client, api } = makeResumableClient(async (opts) => {
      if (opts.method === "get") {
        const err = new Error("boom") as ProtonApiError;
        err.status = 500;
        throw err;
      }
      return failingStream([line(cc({ content: "part" }))], new Error("reset"));
    });
    const promise = client.chatWithHistory([
      { role: Role.User, content: "hi" },
    ]);
    const rejection = expect(promise).rejects.toThrow("reset");
    await vi.advanceTimersByTimeAsync(60_000);
    await rejection;
    expect(
      api.mock.calls.filter((c) => (c[0] as ProtonApiOptions).method === "get"),
    ).toHaveLength(MAX_RESUME_ATTEMPTS);
  });

  it("does not resume once a tool-call delta was received", async () => {
    vi.useFakeTimers();
    const { client, api } = makeResumableClient(async () =>
      failingStream(
        [
          line(
            cc({
              tool_calls: [{ index: 0, function: { name: "web_search" } }],
            }),
          ),
        ],
        new Error("reset"),
      ),
    );
    const promise = client.chatWithHistory([
      { role: Role.User, content: "find" },
    ]);
    const rejection = expect(promise).rejects.toThrow("reset");
    await vi.advanceTimersByTimeAsync(60_000);
    await rejection;
    expect(
      api.mock.calls.filter((c) => (c[0] as ProtonApiOptions).method === "get"),
    ).toHaveLength(0);
  });

  it("does not resume after the client aborted", async () => {
    const controller = new AbortController();
    const { client, api } = makeResumableClient(async () => {
      controller.abort();
      return failingStream([], new Error("aborted"));
    });
    await expect(
      client.chatWithHistory([{ role: Role.User, content: "hi" }], undefined, {
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    expect(
      api.mock.calls.filter((c) => (c[0] as ProtonApiOptions).method === "get"),
    ).toHaveLength(0);
  });
});

describe("createProtonApi custom headers", () => {
  it("forwards extra headers without letting them override auth", async () => {
    const fetchMock = vi.fn(
      async (_url: string, init?: RequestInit) =>
        new Response("data:[DONE]\n", {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const api = createProtonApi({ uid: "u", accessToken: "t" });
    await api({
      url: "ai/v1/jobs/j/resume",
      method: "get",
      output: "stream",
      headers: {
        "x-lumo-resume-token": "tok",
        Authorization: "Bearer evil",
        "x-pm-uid": "evil",
      },
    });
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(headers["x-lumo-resume-token"]).toBe("tok");
    expect(headers["Authorization"]).toBe("Bearer t");
    expect(headers["x-pm-uid"]).toBe("u");
  });
});
