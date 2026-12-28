import { describe, it, expect, vi } from "vitest";
import { LumoClient } from "../../src/lumo-client/client.js";
import { Role } from "../../src/lumo-client/types.js";
import type {
  ProtonApiOptions,
  ProtonApiError,
} from "../../src/lumo-client/types.js";
import { estimatePromptTokens } from "../../src/app/token-estimate.js";
import {
  FINISH_STATE_LIMIT_REACHED,
  isQuotaDrained,
} from "../../src/lumo-client/wire-constants.js";
import { getServerConfig } from "../../src/app/config.js";

/** Build a fake SSE ReadableStream from CompletionChunk objects, ending with [DONE]. */
function sseStream(chunks: object[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  const lines = [
    ...chunks.map((c) => `data:${JSON.stringify(c)}\n`),
    "data:[DONE]\n",
  ];
  return new ReadableStream({
    start(controller) {
      for (const l of lines) controller.enqueue(enc.encode(l));
      controller.close();
    },
  });
}

const cc = (delta: object, extra: object = {}) => ({
  object: "CompletionChunk",
  model: "lumo-max",
  choices: [{ index: 0, delta }],
  ...extra,
});

/** LumoClient wired to a plaintext fake transport (no encryption). */
function makeClient(
  handler: (opts: ProtonApiOptions) => object[],
  defaultOptions: Record<string, unknown> = {},
) {
  const api = vi.fn(async (opts: ProtonApiOptions) => sseStream(handler(opts)));
  const client = new LumoClient(api as never, {
    enableEncryption: false,
    ...defaultOptions,
  });
  return { client, api };
}

describe("LumoClient (Lumo 2.0 chat/completions)", () => {
  it("accumulates reasoning separately from content, even without an onReasoning sink", async () => {
    const { client } = makeClient(() => [
      cc({ content: "Answer" }),
      cc({ reasoning: "thinking" }),
    ]);
    const res = await client.chatWithHistory([
      { role: Role.User, content: "hi" },
    ]);
    expect(res.message.content).toBe("Answer");
    expect(res.reasoning).toBe("thinking");
  });

  it("does not leak reasoning-targeted content into the answer", async () => {
    const { client } = makeClient(() => [
      cc({ content: "visible" }),
      {
        object: "CompletionChunk",
        choices: [{ delta: { target: "reasoning", content: "hidden" } }],
      },
    ]);
    const res = await client.chatWithHistory([
      { role: Role.User, content: "hi" },
    ]);
    expect(res.message.content).toBe("visible");
    expect(res.reasoning).toBe("hidden");
  });

  it("captures the full tool-call arguments from streamed deltas", async () => {
    const { client } = makeClient(() => [
      cc({ tool_calls: [{ index: 0, function: { name: "web_search" } }] }),
      cc({ tool_calls: [{ index: 0, function: { arguments: '{"q":' } }] }),
      cc({ tool_calls: [{ index: 0, function: { arguments: '"cats"}' } }] }),
    ]);
    const res = await client.chatWithHistory([
      { role: Role.User, content: "find cats" },
    ]);
    expect(res.message.toolCall).toBeDefined();
    expect(JSON.parse(res.message.toolCall!)).toEqual({
      name: "web_search",
      arguments: { q: "cats" },
    });
  });

  it("streams a generated image as a file reference by default and persists only the marker", async () => {
    const png = "iVBORw0KGgoAAAA";
    const { client } = makeClient(() => [
      cc({ content: "Voici :" }),
      { object: "lumo.image_data", image: { id: "img-1", data: png, seed: 7 } },
    ]);
    const chunks: string[] = [];
    const res = await client.chatWithHistory(
      [{ role: Role.User, content: "draw" }],
      (c) => chunks.push(c),
    );
    const streamed = chunks.join("");
    expect(streamed).toContain("![lumo:img-1](file://");
    expect(streamed).toContain("/lumo-box-images/");
    expect(streamed).not.toContain(png);
    expect(res.message.content).toContain(
      '<lumo-image id="img-1" source="assistant" />',
    );
    expect(res.message.content).not.toContain(png);
  });

  it("links a generated image through the box origin when the caller names it", async () => {
    const { client } = makeClient(() => [
      cc({ content: "Voici :" }),
      {
        object: "lumo.image_data",
        image: { id: "img-9", data: "iVBORw0KGgo=" },
      },
    ]);
    const chunks: string[] = [];
    await client.chatWithHistory(
      [{ role: Role.User, content: "draw" }],
      (c) => chunks.push(c),
      { imageBaseUrl: "http://127.0.0.1:3003" },
    );
    const streamed = chunks.join("");
    expect(streamed).toContain(
      "![lumo:img-9](http://127.0.0.1:3003/images/img-9.png)",
    );
    expect(streamed).not.toContain("file://");
  });

  it("treats image tools as native (no misrouted-tool bounce)", async () => {
    const { client, api } = makeClient(() => [
      {
        object: "chat.tool_call",
        tool_call: {
          id: "c1",
          name: "generate_image",
          arguments: '{"prompt":"cat"}',
        },
      },
      {
        object: "lumo.image_data",
        image: { id: "img-2", data: "iVBORw0KGgo=" },
      },
      cc({ content: "done" }),
    ]);
    const res = await client.chatWithHistory([
      { role: Role.User, content: "draw a cat" },
    ]);
    expect(api).toHaveBeenCalledTimes(1);
    expect(res.misrouted).toBe(false);
    expect(res.message.content).toContain("done");
  });

  it("keeps Proton's real prompt_tokens; estimate only fills the gap", async () => {
    let sentBody: unknown;
    const { client } = makeClient((opts) => {
      sentBody = opts.data;
      return [
        cc({ content: "x" }),
        {
          object: "CompletionChunk",
          model: "lumo-max",
          choices: [],
          usage: {
            completion_tokens: 2,
            prompt_tokens: 12345,
            total_tokens: 12347,
          },
        },
      ];
    });
    const res = await client.chatWithHistory([
      { role: Role.User, content: "hi" },
    ]);
    expect(res.usage?.prompt_tokens).toBe(12345);
    expect(res.usage?.total_tokens).toBe(12347);
  });

  it("falls back to the byte estimate when the chunk carries no prompt_tokens", async () => {
    let sentBody: unknown;
    const { client } = makeClient((opts) => {
      sentBody = opts.data;
      return [
        cc({ content: "x" }),
        {
          object: "CompletionChunk",
          model: "lumo-max",
          choices: [],
          usage: { completion_tokens: 2, applied_limit_category: "max" },
        },
      ];
    });
    const res = await client.chatWithHistory([
      { role: Role.User, content: "hi" },
    ]);
    // The transport adds the resume job fields; they are not prompt text.
    const { lumo, ...promptBody } = sentBody as {
      lumo?: Record<string, unknown>;
    } & Record<string, unknown>;
    if (lumo) {
      delete lumo.job_id;
      delete lumo.resumable;
    }
    const bytes = Buffer.byteLength(
      JSON.stringify({ ...promptBody, ...(lumo ? { lumo } : {}) }),
      "utf8",
    );
    expect(res.usage).toEqual({
      completion_tokens: 2,
      applied_limit_category: "max",
      model: "lumo-max",
      prompt_tokens: estimatePromptTokens(bytes),
    });
  });

  // Design note: the mock pipeline (src/mock/mock-api.ts + translateToV2)
  // never emits a "usage" SSE chunk; per the usage contract
  // (toOpenAIChatUsage: "omits usage when Proton sent none") the route then
  // legitimately omits `usage` from the response. The real-prompt_tokens
  // passthrough is covered by tests/unit/shared.test.ts against the real
  // wire shape — live verification of usage REQUIRES a real Proton session,
  // no mock scenario can show it. Don't chase this ghost:
  // mock ⇒ no usage, real ⇒ real usage.
  it("carries no usage when the stream sends no usage chunk (mock behavior)", async () => {
    const { client } = makeClient(() => [cc({ content: "Done read" })]);
    const res = await client.chatWithHistory([
      { role: Role.User, content: "hi" },
    ]);
    expect(res.message.content).toBe("Done read");
    expect(res.usage).toBeUndefined();
  });

  describe("output-cap guard (16384 completion-token per-turn server cap)", () => {
    // Wire shape: the server ends a generation at exactly 16384
    // completion_tokens with
    // reasoning_tokens >= 16331 and 0-162 chars of visible reply.
    // The cap counts ALL output of the turn — reasoning, visible text
    // and tool-call arguments.
    const capUsage = {
      object: "CompletionChunk",
      model: "lumo-max",
      choices: [{ index: 0, delta: {} }],
      usage: {
        completion_tokens: 16384,
        prompt_tokens: 57848,
        total_tokens: 74232,
        prompt_tokens_details: { cached_tokens: 57408 },
        completion_tokens_details: { reasoning_tokens: 16331 },
        remaining_limits: { lite: 888, max: 657, images: 200 },
        applied_limit_category: "max",
      },
      finish_reason: "stop",
    };

    it("BOUNCES a cap-hit reply: retries in-session with a corrective turn", async () => {
      let call = 0;
      const { client, api } = makeClient(() => {
        call++;
        if (call === 1) {
          return [cc({ reasoning: "long thinking".repeat(100) }), capUsage];
        }
        return [cc({ content: "Short final answer." })];
      });
      const res = await client.chatWithHistory([
        { role: Role.User, content: "hi" },
      ]);
      // The severed reply was re-queued: exactly ONE extra upstream request.
      expect(api).toHaveBeenCalledTimes(2);
      expect(res.finishState).toBe("stop");
      expect(res.message.content).toBe("Short final answer.");
      expect(res.message.content).not.toContain("[System]");
    });

    it("bounced retry turns carry the severed reply plus the short-path instruction", async () => {
      let call = 0;
      const { client, api } = makeClient(() => {
        call++;
        if (call === 1) {
          return [cc({ reasoning: "long thinking".repeat(100) }), capUsage];
        }
        return [cc({ content: "ok" })];
      });
      await client.chatWithHistory([{ role: Role.User, content: "hi" }]);
      const secondOpts = api.mock.calls[1]?.[0] as {
        data?: unknown;
      };
      const payload = secondOpts?.data as {
        messages?: { role: string; content: string }[];
      };
      const msgs = payload?.messages ?? [];
      const last = msgs[msgs.length - 1];
      expect(last.role).toBe("user");
      expect(last.content).toContain("output-token cap");
      expect(msgs[msgs.length - 2].role).toBe("assistant");
    });

    it("after a bounced second cap hit, surfaces finish=length with the footer (no loop)", async () => {
      const { client, api } = makeClient(() => [
        // First request: cap hit → bounce.
        cc({ reasoning: "long thinking".repeat(100) }),
        capUsage,
        // Bounce request: cap hit AGAIN → give up honestly.
        cc({ reasoning: "still thinking".repeat(100) }),
        capUsage,
      ]);
      const seen: string[] = [];
      const res = await client.chatWithHistory(
        [{ role: Role.User, content: "hi" }],
        (chunk) => seen.push(chunk),
      );
      expect(api).toHaveBeenCalledTimes(2);
      expect(res.finishState).toBe("length");
      expect(res.message.content).toContain("[Lumo-Box]");
      expect(seen.join("")).toContain("[Lumo-Box]");
    });

    it("blames the thinking block when reasoning dominated the budget (second hit footer)", async () => {
      const { client } = makeClient(() => [
        cc({ reasoning: "long thinking".repeat(100) }),
        capUsage,
        cc({ reasoning: "still thinking".repeat(100) }),
        capUsage,
      ]);
      const res = await client.chatWithHistory([
        { role: Role.User, content: "hi" },
      ]);
      expect(res.message.content).toContain("thinking block");
    });

    it("gives the generic turn-too-long hint when reasoning did NOT dominate (second hit footer)", async () => {
      const { client } = makeClient(() => [
        cc({ content: "a long-winded answer ".repeat(400) }),
        {
          ...capUsage,
          usage: {
            ...capUsage.usage,
            completion_tokens_details: { reasoning_tokens: 200 },
          },
        },
        cc({ content: "another long answer ".repeat(400) }),
        {
          ...capUsage,
          usage: {
            ...capUsage.usage,
            completion_tokens_details: { reasoning_tokens: 200 },
          },
        },
      ]);
      const res = await client.chatWithHistory([
        { role: Role.User, content: "hi" },
      ]);
      expect(res.finishState).toBe("length");
      expect(res.message.content).toContain(
        "hit the server's output-token cap",
      );
      expect(res.message.content).not.toContain("thinking block");
    });

    it("leaves sub-cap completions untouched (stop, no footer)", async () => {
      const { client } = makeClient(() => [
        cc({ content: "A normal answer." }),
        {
          ...capUsage,
          usage: {
            ...capUsage.usage,
            completion_tokens: 9479,
            completion_tokens_details: { reasoning_tokens: 9024 },
          },
        },
      ]);
      const res = await client.chatWithHistory([
        { role: Role.User, content: "hi" },
      ]);
      expect(res.finishState).toBe("stop");
      expect(res.message.content).toBe("A normal answer.");
    });

    it("does not rewrite a real context-length overflow (already length)", async () => {
      const { client } = makeClient(() => [
        cc({ content: "half an answer" }),
        {
          object: "CompletionChunk",
          model: "lumo-max",
          choices: [{ index: 0, delta: {} }],
          finish_reason: null,
        },
        {
          object: "CompletionChunk",
          model: "lumo-max",
          choices: [{ index: 0, delta: {} }],
          error: {
            message: "This model's maximum context length is 262144 tokens.",
            code: "context_length_exceeded",
          },
        },
      ]);
      const res = await client.chatWithHistory([
        { role: Role.User, content: "hi" },
      ]);
      expect(res.finishState).toBe("length");
      expect(res.message.content).toBe("half an answer");
    });
  });

  describe("reactive overflow retry", () => {
    const overflow = {
      object: "CompletionChunk",
      model: "lumo-max",
      choices: [{ index: 0, delta: {} }],
      error: {
        message: "This model's maximum context length is 131072 tokens.",
        code: "context_length_exceeded",
      },
    };

    it("compacts and retries once when overflow hits before any output", async () => {
      let calls = 0;
      const { client, api } = makeClient(() => {
        calls++;
        return calls === 1 ? [overflow] : [cc({ content: "recovered" })];
      });
      const res = await client.chatWithHistory(
        [{ role: Role.User, content: "hi" }],
        undefined,
        { conversationId: "conv-reactive-1" },
      );
      expect(api).toHaveBeenCalledTimes(2);
      expect(res.finishState).toBe("stop");
      expect(res.message.content).toBe("recovered");
    });

    it("retries once when the overflow arrives as HTTP 400 before the stream", async () => {
      let calls = 0;
      const api = vi.fn(async () => {
        calls++;
        if (calls === 1) {
          throw Object.assign(
            new Error("This model's maximum context length is 131072 tokens."),
            {
              status: 400,
              data: {
                object: "error",
                type: "BadRequestError",
                code: 400,
                message:
                  "This model's maximum context length is 131072 tokens. However, you requested 140000 tokens (139000 in the messages, 1000 in the completion).",
              },
            },
          );
        }
        return sseStream([cc({ content: "recovered" })]);
      });
      const client = new LumoClient(api as never, { enableEncryption: false });
      const res = await client.chatWithHistory(
        [{ role: Role.User, content: "hi" }],
        undefined,
        { conversationId: "conv-reactive-400" },
      );
      expect(api).toHaveBeenCalledTimes(2);
      expect(res.finishState).toBe("stop");
      expect(res.message.content).toBe("recovered");
    });

    it("does not retry after output already streamed", async () => {
      const { client, api } = makeClient(() => [
        cc({ content: "partial" }),
        overflow,
      ]);
      const res = await client.chatWithHistory(
        [{ role: Role.User, content: "hi" }],
        () => {},
        { conversationId: "conv-reactive-2" },
      );
      expect(api).toHaveBeenCalledTimes(1);
      expect(res.finishState).toBe("length");
    });
  });

  it("backs off and retries on 429, then succeeds", async () => {
    let calls = 0;
    const { client, api } = makeClient(() => {
      calls++;
      if (calls < 3) {
        const err = new Error("Too many requests") as ProtonApiError;
        err.status = 429;
        throw err;
      }
      return [cc({ content: "finally" })];
    });
    const res = await client.chatWithHistory([
      { role: Role.User, content: "hi" },
    ]);
    expect(api).toHaveBeenCalledTimes(3);
    expect(res.message.content).toBe("finally");
  });

  it("gives up after exhausting retry attempts and surfaces the error", async () => {
    const err = new Error("Too many requests") as ProtonApiError;
    err.status = 429;
    const { client, api } = makeClient(() => {
      throw err;
    });
    await expect(
      client.chatWithHistory([{ role: Role.User, content: "hi" }]),
    ).rejects.toThrow("Too many requests");
    // 1 initial dispatch + 3 retries (config default).
    expect(api).toHaveBeenCalledTimes(4);
  });

  it("does not retry non-retryable errors", async () => {
    const err = new Error("Forbidden") as ProtonApiError;
    err.status = 403;
    const { client, api } = makeClient(() => {
      throw err;
    });
    await expect(
      client.chatWithHistory([{ role: Role.User, content: "hi" }]),
    ).rejects.toThrow("Forbidden");
    expect(api).toHaveBeenCalledTimes(1);
  });

  describe("transient-error retry", () => {
    // Real-world stream error seen repeatedly in production:
    // Proton answers 200 then errors mid-stream when out of capacity.
    const capacityError = {
      error: {
        message:
          "API returned error: Request timed out waiting for capacity. Please try again.",
      },
    };

    // Backoff delays are no-ops under VITEST (sleepUnlessTesting), so the
    // pacing config's retry defaults exercise the real code path.

    it("retries a capacity timeout and returns the retried answer", async () => {
      let calls = 0;
      const { client, api } = makeClient(() => {
        calls++;
        return calls <= 2
          ? [capacityError]
          : [cc({ content: "answer after retry" })];
      });
      const res = await client.chatWithHistory([
        { role: Role.User, content: "do the task" },
      ]);
      expect(res.message.content).toBe("answer after retry");
      expect(api).toHaveBeenCalledTimes(3);
    });

    it("gives up after exhausting the retries", async () => {
      const { client, api } = makeClient(() => [capacityError]);
      await expect(
        client.chatWithHistory([{ role: Role.User, content: "hi" }]),
      ).rejects.toThrow(/timed out waiting for capacity/u);
      expect(api).toHaveBeenCalledTimes(3);
    });

    it("does not retry once content was already streamed to the client", async () => {
      const { client, api } = makeClient(() => [
        cc({ content: "partial" }),
        capacityError,
      ]);
      const chunks: string[] = [];
      await expect(
        client.chatWithHistory([{ role: Role.User, content: "hi" }], (c) =>
          chunks.push(c),
        ),
      ).rejects.toThrow(/timed out waiting for capacity/u);
      expect(api).toHaveBeenCalledTimes(1);
      expect(chunks.join("")).toBe("partial");
    });

    it("does not retry non-transient errors", async () => {
      const { client, api } = makeClient(() => [
        { error: { message: "API returned error: invalid model" } },
      ]);
      await expect(
        client.chatWithHistory([{ role: Role.User, content: "hi" }]),
      ).rejects.toThrow(/invalid model/u);
      expect(api).toHaveBeenCalledTimes(1);
    });
  });

  it("issues a separate title completion and uses its content", async () => {
    const { client, api } = makeClient((opts) => {
      const target = (opts.data as { lumo?: { target?: string } }).lumo?.target;
      return target === "title"
        ? [cc({ content: "A Good Title" })]
        : [cc({ content: "body" })];
    });
    const res = await client.chatWithHistory(
      [{ role: Role.User, content: "hi" }],
      undefined,
      { requestTitle: true },
    );
    expect(api).toHaveBeenCalledTimes(2);
    expect(res.message.content).toBe("body");
    expect(res.title).toBe("A Good Title");
  });

  it("bounces a malformed tool-call fence back to Lumo instead of emitting the terse note", async () => {
    let calls = 0;
    const { client } = makeClient(() => {
      calls++;
      return calls === 1
        ? [
            cc({
              content:
                '```json\n{"name": "bash", "arguments": {"command": "grep -rn "x" y"}}\n```',
            }),
          ]
        : [cc({ content: "recovered" })];
    });
    const emitted: string[] = [];
    const res = await client.chatWithHistory(
      [{ role: Role.User, content: "hi" }],
      (c) => emitted.push(c),
    );
    expect(calls).toBe(2);
    expect(res.message.content).toBe("recovered");
    expect(emitted.join("")).not.toContain("invalid JSON");
  });

  it("gives up on a persistently malformed fence without emitting or persisting a [System] footer", async () => {
    const bad = cc({
      content:
        '```json\n{"name": "bash", "arguments": {"command": "grep -rn "x" y"}}\n```',
    });
    const { client, api } = makeClient(() => [bad]);
    const emitted: string[] = [];
    const res = await client.chatWithHistory(
      [{ role: Role.User, content: "hi" }],
      (c) => emitted.push(c),
    );
    // 1 initial + 2 corrective bounces (TOOL_BOUNCE.MAX_DEPTH), then give up.
    expect(api).toHaveBeenCalledTimes(3);
    expect(emitted.join("")).not.toContain("[System]");
    expect(res.message.content).not.toContain("[System]");
  });

  it("gives up on a persistently misrouted custom tool without a [System] footer", async () => {
    const misrouted = cc({
      tool_calls: [
        {
          index: 0,
          function: { name: "my_custom_tool", arguments: '{"a":1}' },
        },
      ],
    });
    const { client, api } = makeClient(() => [misrouted]);
    client.defaultOptions = {
      enableEncryption: false,
      clientTools: [
        {
          type: "function",
          function: { name: "other_tool", parameters: { type: "object" } },
        },
      ],
    };
    const emitted: string[] = [];
    const res = await client.chatWithHistory(
      [{ role: Role.User, content: "hi" }],
      (c) => emitted.push(c),
    );
    // Misroute bounce suppression triggers on the first bounced reply; the
    // invariant under test is simply that no [System] footer is ever emitted
    // or persisted.
    expect(api.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(emitted.join("")).not.toContain("[System]");
    expect(res.message.content).not.toContain("[System]");
  });

  it("never sends caller-facing box-voice footers back upstream as history", async () => {
    const { client, api } = makeClient(() => [cc({ content: "ok" })]);
    const footer =
      "\n\n[System] The tool call above still contained invalid JSON after the correction request; giving up on this turn so the caller can see what happened.";
    await client.chatWithHistory([
      { role: Role.User, content: "hi" },
      { role: Role.Assistant, content: `Partial answer${footer}` },
      { role: Role.User, content: "continue" },
    ]);
    const payload = (api.mock.calls[0]?.[0] as { data?: unknown }).data as {
      messages?: { role: string; content: string }[];
    };
    const assistant = payload.messages?.find((m) => m.role === "assistant");
    expect(assistant?.content).toBe("Partial answer");
    expect(JSON.stringify(payload)).not.toContain("giving up on this turn");
  });

  it("drops a box-voice-only assistant turn from outgoing history entirely", async () => {
    const { client, api } = makeClient(() => [cc({ content: "ok" })]);
    await client.chatWithHistory([
      { role: Role.User, content: "hi" },
      {
        role: Role.Assistant,
        content:
          "[System] A tool call block contained invalid JSON and was not executed. Re-issue the call with syntactically valid JSON.",
      },
      { role: Role.User, content: "continue" },
    ]);
    const payload = (api.mock.calls[0]?.[0] as { data?: unknown }).data as {
      messages?: { role: string; content: string }[];
    };
    expect(payload.messages?.some((m) => m.role === "assistant")).toBe(false);
    expect(JSON.stringify(payload)).not.toContain("[System]");
  });

  it("bounces a malformed tool-call fence in legacy mode too", async () => {
    const cfg = getServerConfig().customTools as unknown as { mode: string };
    const prevMode = cfg.mode;
    cfg.mode = "legacy";
    try {
      let calls = 0;
      const { client } = makeClient(() => {
        calls++;
        return calls === 1
          ? [
              cc({
                content:
                  '```json\n{"name": "bash", "arguments": {"command": "grep -rn "x" y"}}\n```',
              }),
            ]
          : [cc({ content: "recovered" })];
      });
      const emitted: string[] = [];
      const res = await client.chatWithHistory(
        [{ role: Role.User, content: "hi" }],
        (c) => emitted.push(c),
      );
      expect(calls).toBe(2);
      expect(res.message.content).toBe("recovered");
      expect(emitted.join("")).not.toContain("invalid JSON");
    } finally {
      cfg.mode = prevMode;
    }
  });

  it("bounces a misrouted custom tool and requests the title only once", async () => {
    let messageCalls = 0;
    let titleCalls = 0;
    const { client } = makeClient((opts) => {
      const target = (opts.data as { lumo?: { target?: string } }).lumo?.target;
      if (target === "title") {
        titleCalls++;
        return [cc({ content: "Title" })];
      }
      messageCalls++;
      return messageCalls === 1
        ? [
            cc({
              tool_calls: [
                {
                  index: 0,
                  function: { name: "my_custom_tool", arguments: '{"a":1}' },
                },
              ],
            }),
          ]
        : [cc({ content: "final answer" })];
    });
    const res = await client.chatWithHistory(
      [{ role: Role.User, content: "hi" }],
      undefined,
      { requestTitle: true },
    );
    expect(res.message.content).toBe("final answer");
    expect(res.title).toBe("Title");
    expect(titleCalls).toBe(1);
    expect(messageCalls).toBe(2);
  });

  it("sends tier and reasoning_effort in the request body", async () => {
    const { client, api } = makeClient(() => [cc({ content: "ok" })]);
    await client.chatWithHistory(
      [{ role: Role.User, content: "hi" }],
      undefined,
      {
        modelTier: "lumo-max",
        enableReasoning: true,
      },
    );
    const body = api.mock.calls[0][0].data as {
      model: string;
      reasoning_effort: string;
    };
    expect(body.model).toBe("lumo-max");
    expect(body.reasoning_effort).toBe("high");
  });

  it("streams live once a coached reply outgrows the hold window", async () => {
    const part = "x".repeat(600);
    const { client } = makeClient(() => [
      cc({ content: part }),
      cc({ content: part }),
      cc({ content: part }),
      cc({ content: part }),
      cc({ content: part }),
    ]);
    client.defaultOptions = {
      enableEncryption: false,
      coachAnnounceWithoutTool: true,
    };
    const emissions: string[] = [];
    const res = await client.chatWithHistory(
      [{ role: Role.User, content: "hi" }],
      (c) => emissions.push(c),
    );
    // Past the hold window the buffer drains and the rest streams per chunk.
    expect(emissions.length).toBeGreaterThanOrEqual(2);
    expect(emissions.join("")).toBe(part.repeat(5));
    expect(res.message.content).toBe(part.repeat(5));
  });

  it("holds a short coached reply back as one lump until it completes", async () => {
    const { client } = makeClient(() => [
      cc({ content: "Hel" }),
      cc({ content: "lo!" }),
    ]);
    client.defaultOptions = {
      enableEncryption: false,
      coachAnnounceWithoutTool: true,
    };
    // The hold window is a legacy-mode heuristic; restore it for this test.
    const cfg = getServerConfig().customTools as any;
    const prevMode = cfg.mode;
    const prevHold = cfg.recovery.holdWindowChars;
    cfg.mode = "legacy";
    cfg.recovery.holdWindowChars = 2000;
    const emissions: string[] = [];
    await client.chatWithHistory([{ role: Role.User, content: "hi" }], (c) =>
      emissions.push(c),
    );
    cfg.mode = prevMode;
    cfg.recovery.holdWindowChars = prevHold;
    expect(emissions).toEqual(["Hello!"]);
  });

  it("streams every chunk live when holdWindowChars is 0", async () => {
    const { getServerConfig } = await import("../../src/app/config.js");
    const original = structuredClone(getServerConfig());
    getServerConfig().customTools.recovery.holdWindowChars = 0;
    try {
      const { client } = makeClient(() => [
        cc({ content: "Hel" }),
        cc({ content: "lo!" }),
      ]);
      client.defaultOptions = {
        enableEncryption: false,
        coachAnnounceWithoutTool: true,
      };
      const emissions: string[] = [];
      await client.chatWithHistory([{ role: Role.User, content: "hi" }], (c) =>
        emissions.push(c),
      );
      expect(emissions).toEqual(["Hel", "lo!"]);
    } finally {
      Object.assign(getServerConfig(), original);
    }
  });

  it("hands the usage chunk to onUsage without any routing label", async () => {
    const seen: Array<{ model?: string; args: number }> = [];
    const { client } = makeClient(
      () => [
        cc({ content: "x" }),
        {
          object: "CompletionChunk",
          model: "b1c5fed5",
          choices: [],
          usage: { completion_tokens: 2, applied_limit_category: "max" },
        },
      ],
      {
        modelTier: "lumo-max",
        enableReasoning: true,
        onUsage: (...args: unknown[]) => {
          const usage = args[0] as { model?: string };
          seen.push({ model: usage.model, args: args.length });
        },
      },
    );
    await client.chatWithHistory([{ role: Role.User, content: "hi" }]);
    // Only the upstream usage chunk: the box's own tier label is not passed
    // along (it is a routing label, not a Proton model).
    expect(seen).toEqual([{ model: "b1c5fed5", args: 1 }]);
  });
});

describe("HTTP-level quota exhaustion (Code 2028 on the POST)", () => {
  it("fails fast: no retry against a daily quota", async () => {
    const err = new Error(
      "You have reached your daily quota for premium models",
    ) as ProtonApiError;
    err.status = 429;
    err.Code = 2028;
    const { client, api } = makeClient(() => {
      throw err;
    });
    const res = await client.chatWithHistory([
      { role: Role.User, content: "hi" },
    ]);
    // The POST is fired exactly once — a backoff/retry loop would only
    // spam an already-exhausted daily bucket.
    expect(api).toHaveBeenCalledTimes(1);
    expect(res.finishState).toBe(FINISH_STATE_LIMIT_REACHED);
    expect(res.message.content).toBe("");
  });

  it("does not bounce on the blank quota reply", async () => {
    const err = new Error(
      "You have reached your daily quota for premium models",
    ) as ProtonApiError;
    err.status = 429;
    err.Code = 2028;
    const { client, api } = makeClient(() => {
      throw err;
    });
    await client.chatWithHistory([{ role: Role.User, content: "hi" }]);
    // A blank-reply bounce would fire a SECOND completion at the dead
    // quota; the early return must prevent that.
    expect(api).toHaveBeenCalledTimes(1);
  });

  it("still retries plain 429 rate limits", async () => {
    let calls = 0;
    const { client, api } = makeClient(() => {
      calls++;
      if (calls === 1) {
        const err = new Error("Slow down") as ProtonApiError;
        err.status = 429;
        throw err;
      }
      return [cc({ content: "ok" })];
    });
    const res = await client.chatWithHistory([
      { role: Role.User, content: "hi" },
    ]);
    expect(res.message.content).toBe("ok");
    expect(api).toHaveBeenCalledTimes(2);
  });

  it("429 + drained probe fails fast instead of retrying", async () => {
    const err = new Error("Slow down") as ProtonApiError;
    err.status = 429;
    const { client, api } = makeClient(
      () => {
        throw err;
      },
      { quotaProbe: async () => ({ lite: 0, max: 0, images: 5 }) },
    );
    await expect(
      client.chatWithHistory([{ role: Role.User, content: "hi" }]),
    ).rejects.toThrow(/Slow down/u);
    expect(api).toHaveBeenCalledTimes(1);
  });

  it("429 + stocked probe retries normally", async () => {
    let calls = 0;
    const { client, api } = makeClient(
      () => {
        calls++;
        if (calls === 1) {
          const err = new Error("Slow down") as ProtonApiError;
          err.status = 429;
          throw err;
        }
        return [cc({ content: "ok" })];
      },
      { quotaProbe: async () => ({ lite: 3, max: 10, images: 5 }) },
    );
    const res = await client.chatWithHistory([
      { role: Role.User, content: "hi" },
    ]);
    expect(res.message.content).toBe("ok");
    expect(api).toHaveBeenCalledTimes(2);
  });

  it("429 + failing probe falls back to retrying", async () => {
    let calls = 0;
    const { client, api } = makeClient(
      () => {
        calls++;
        if (calls === 1) {
          const err = new Error("Slow down") as ProtonApiError;
          err.status = 429;
          throw err;
        }
        return [cc({ content: "ok" })];
      },
      {
        quotaProbe: async () => {
          throw new Error("probe boom");
        },
      },
    );
    const res = await client.chatWithHistory([
      { role: Role.User, content: "hi" },
    ]);
    expect(res.message.content).toBe("ok");
    expect(api).toHaveBeenCalledTimes(2);
  });

  it("429 + half-known probe does not fail fast", async () => {
    const err = new Error("Slow down") as ProtonApiError;
    err.status = 429;
    const { client, api } = makeClient(
      () => {
        throw err;
      },
      { quotaProbe: async () => ({ lite: 0, max: null }) },
    );
    await expect(
      client.chatWithHistory([{ role: Role.User, content: "hi" }]),
    ).rejects.toThrow(/Slow down/u);
    // max is unknown → NOT drained → behaves like no probe: the full
    // postWithRetry budget (attempts 0..maxAttempts) is spent.
    expect(api).toHaveBeenCalledTimes(4);
  });
});

describe("isQuotaDrained (probe verdict)", () => {
  it("drained only when both message buckets are zero", () => {
    expect(isQuotaDrained({ lite: 0, max: 0 })).toBe(true);
    expect(isQuotaDrained({ lite: 0, max: 0, images: 0 })).toBe(true);
    expect(isQuotaDrained({ lite: 0, max: 5 })).toBe(false);
    expect(isQuotaDrained({ lite: 5, max: 0 })).toBe(false);
    expect(isQuotaDrained({ lite: 0, max: null })).toBe(false);
    expect(isQuotaDrained({})).toBe(false);
    expect(isQuotaDrained(null)).toBe(false);
  });
});
