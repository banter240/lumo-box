/**
 * E2E smoke for the server-executed skill loop: a mocked Lumo emits a
 * native use_skill tool call, lumo-box must execute it itself (NOT forward
 * it to the client), feed the result back through the native wire roles,
 * and return only the final text answer to the OpenAI client.
 *
 * This is the invariant pin the whole feature hangs on: skill tool calls
 * never surface as function_call items on the client side, and no skill
 * protocol text ever lands in message history. Uses the skillToolCall mock
 * scenario (round 1: use_skill call, round 2: text quoting the result).
 *
 * Config harness: same vi.mock pattern as tests/unit/skill-tools.test.ts —
 * getSkillsConfig mocked on (enabled/intentGated off so the schemas are
 * always appended in native mode); everything else passes through the
 * real config initialized by tests/setup.ts.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ── config harness ────────────────────────────────────────────────────
const cfgMocks = vi.hoisted(() => ({
  getSkillsConfig: vi.fn(),
}));

vi.mock("../../src/app/config.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/app/config.js")>();
  return {
    ...actual,
    getSkillsConfig: cfgMocks.getSkillsConfig,
  };
});

// ── imports (after the mock so they bind to it) ───────────────────────
import { createTestServer, type TestServer } from "../helpers/test-server.js";
import { SkillCache } from "../../src/skills/skill-cache.js";
import { SkillSyncService } from "../../src/skills/skill-sync.js";
import type { SkillRuntime } from "../../src/skills/runtime.js";

/** Minimal skill runtime wired like server.ts does for the real thing.
 * The sync service's inventory is stubbed at the instance level (the
 * executor only reads listSkills() through it). */
function stubRuntime(
  skills: {
    skillId: string;
    name: string;
    description: string;
    enabled?: boolean;
    instructions?: string;
    files?: string[];
  }[],
): { runtime: SkillRuntime; cache: SkillCache } {
  const cache = new SkillCache(
    join(mkdtempSync(join(tmpdir(), "skill-e2e-")), "cache"),
  );
  cache.activate("vault");
  const sync = new SkillSyncService({
    skillCache: cache,
    account: () => "vault",
    protonApi: () => undefined,
    keyPassword: () => undefined,
    intervalMs: 0,
  });
  (sync as unknown as { listSkills: () => unknown[] }).listSkills = () =>
    skills.map((s) => ({ ...s, revision: "rev-1", enabled: true }));
  const runtime: SkillRuntime = {
    cache,
    sync,
    account: () => "vault",
    registry: () => undefined,
    refresh: () => {},
    start: () => {},
    stop: () => {},
  };
  return { runtime, cache };
}

describe("skill loop e2e (skillToolCall scenario)", () => {
  let ts: TestServer;
  let cache: SkillCache;

  beforeAll(async () => {
    cfgMocks.getSkillsConfig.mockReturnValue({
      enabled: true,
      syncIntervalSec: 60,
      // Off so the schemas ride along on every native request in this
      // suite; the intent-gated behavior is covered by skill-tools.test.ts.
      intentGated: false,
    });
    const stub = stubRuntime([
      {
        skillId: "sk-demo",
        name: "Demo Skill",
        description: "A demo",
        enabled: true,
        instructions: "# Demo skill instructions: sk-demo marker.",
        files: ["SKILL.md"],
      },
    ]);
    cache = stub.cache;
    ts = await createTestServer("skillToolCall", {
      deps: { skillRuntime: stub.runtime },
    });
  });
  afterAll(async () => {
    cfgMocks.getSkillsConfig.mockReset();
    await ts.close();
    cache.activate(null);
  });

  it("executes skill_list server-side and answers with text only", async () => {
    const res = await fetch(`${ts.baseUrl}/v1/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        input: "List my skills",
        stream: false,
        tools: [
          {
            type: "function",
            function: {
              name: "SomeClientTool",
              description: "dummy",
              parameters: { type: "object", properties: {} },
            },
          },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      output: Array<{
        type: string;
        content?: Array<{ text?: string }>;
        name?: string;
      }>;
    };
    // The ONLY output items are the final assistant message: no
    // function_call item for skill_list may reach the client.
    const types = body.output.map((item) => item.type);
    expect(types).toContain("message");
    expect(types).not.toContain("function_call");
    const message = body.output.find((item) => item.type === "message");
    const text = message?.content?.[0]?.text ?? "";
    // Round 2 quoted the executed skill_list inventory: proves the tool
    // RESULT flowed through the native tool_result turn back to Lumo.
    expect(text).toContain("Mocked");
    expect(text).toContain("sk-demo");
  });

  it("chat-completions route: skill calls stay out of tool_calls", async () => {
    const res = await fetch(`${ts.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "lumo",
        stream: false,
        messages: [{ role: "user", content: "List my skills" }],
        tools: [
          {
            type: "function",
            function: {
              name: "SomeClientTool",
              description: "dummy",
              parameters: { type: "object", properties: {} },
            },
          },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      choices: Array<{
        message: { content: string; tool_calls?: unknown[] };
        finish_reason: string;
      }>;
    };
    const choice = body.choices[0]!;
    // No tool_call for skill_list surfaces to the client, and the answer
    // is the final text round.
    expect(choice.message.tool_calls ?? []).toHaveLength(0);
    expect(choice.finish_reason).not.toBe("tool_calls");
    expect(choice.message.content).toContain("Mocked");
    expect(choice.message.content).toContain("sk-demo");
  });

  it("streaming: skill call eaten, final text streamed exactly once", async () => {
    const res = await fetch(`${ts.baseUrl}/v1/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        input: "List my skills",
        stream: true,
        tools: [
          {
            type: "function",
            function: {
              name: "SomeClientTool",
              description: "dummy",
              parameters: { type: "object", properties: {} },
            },
          },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    // No function_call item lifecycle may appear on the stream: the
    // server ate the skill call instead of forwarding it.
    expect(text).not.toContain('"type":"function_call"');
    expect(text).not.toContain("use_skill");
    // The response completes and the final round's text arrives in full.
    // The Responses SSE format repeats the final text in several
    // closing events (output_text.done, content_part.done,
    // output_item.done, response.completed); the incremental delta
    // events may split across the replayed body and the detector's
    // finalize flush (keep-tail hold-back), so assert on completeness
    // and ordering rather than an exact delta count.
    expect(text).toContain("response.completed");
    const deltaEvents = text
      .split("\n")
      .filter((l) => l.includes('"type":"response.output_text.delta"'))
      .map((l) => {
        const json = JSON.parse(l.replace(/^data:\s*/, "")) as {
          delta?: string;
        };
        return json.delta ?? "";
      });
    expect(deltaEvents.length).toBeGreaterThan(0);
    const joined = deltaEvents.join("");
    expect(joined).toContain("Mocked");
    expect(joined).toContain("sk-demo");
    // Nothing may be double-streamed: deltas must not repeat each other.
    for (const d of deltaEvents) {
      const others = deltaEvents.filter((x) => x !== d).join("");
      expect(others).not.toContain(d);
    }
  });
});

describe("skill loop e2e (mixedClientSkillCall scenario)", () => {
  let ts: TestServer;
  let cache: SkillCache;
  beforeAll(async () => {
    cfgMocks.getSkillsConfig.mockReturnValue({
      enabled: true,
      syncIntervalSec: 60,
      intentGated: false,
    });
    const stub = stubRuntime([
      {
        skillId: "sk-demo",
        name: "Demo Skill",
        description: "A demo",
        enabled: true,
        instructions: "# Demo skill instructions: sk-demo marker.",
        files: ["SKILL.md"],
      },
    ]);
    cache = stub.cache;
    ts = await createTestServer("mixedClientSkillCall", {
      deps: { skillRuntime: stub.runtime },
    });
  });
  afterAll(async () => {
    await ts.close();
    cache.activate(null);
  });

  it("mixed round: skill call eaten, client call surfaced, final text present", async () => {
    const res = await fetch(`${ts.baseUrl}/v1/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        input: "List my skills and grab live context",
        stream: false,
        tools: [
          {
            type: "function",
            function: {
              name: "GetLiveContext",
              description: "dummy client tool",
              parameters: { type: "object", properties: {} },
            },
          },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      output: Array<{ type: string; name?: string; content?: unknown }>;
    };
    const types = body.output.map((o) => o.type);
    // The client tool call survives as a function_call item...
    expect(types).toContain("function_call");
    const fnCall = body.output.find((o) => o.type === "function_call");
    expect(fnCall?.name).toBe("GetLiveContext");
    // ...the skill call never surfaces...
    expect(JSON.stringify(body.output)).not.toContain("use_skill");
    // ...and the final text answer from the post-skill round is present.
    const msg = body.output.find((o) => o.type === "message");
    const text = JSON.stringify(msg?.content ?? "");
    expect(text).toContain("(Mocked) mixed skills:");
    expect(text).toContain("sk-demo");
  });
});
