/**
 * skill-loop activity labels: desktop ThinkingPath parity.
 *
 * runSkillCalls must emit onActivity start/done labels for every skill-family
 * call, mirroring the web client's getToolCallLabel wording ("Reading a
 * skill…" / "Read a skill") enriched with the skill name from the arguments.
 * The loop consumer forwards these into the reasoning channel (see
 * skill-completion.ts onActivity wiring), so hosts render skill activity in
 * the thinking block instead of the calls vanishing server-side.
 */

import { describe, expect, it, vi } from "vitest";
import {
  runSkillCalls,
  type SkillLoopDeps,
} from "../../src/api/tools/skill-loop.js";
import type { PendingSkillCall } from "../../src/api/tools/skill-loop.js";
import type { ConversationId } from "../../src/conversations/types.js";

const call = (name: string, args: unknown): PendingSkillCall => ({
  name,
  arguments: args,
  callId: `${name}__test`,
});

describe("skill-loop activity labels", () => {
  it("emits start and done labels per call, with the skill name", async () => {
    const onActivity = vi.fn();
    const deps = {
      laneId: undefined,
      runtime: undefined,
      account: () => null,
      conversationId: null,
      onActivity,
    } as unknown as SkillLoopDeps & { laneId: ConversationId | undefined };

    await runSkillCalls(deps, [
      call("use_skill", { name: "Deep Research" }),
      call("read_skill_file", { skill: "Deep Research", path: "x.md" }),
    ]);

    const labels = onActivity.mock.calls.map((c) => c[0]);
    // Desktop ThinkingPath wording with the skill-name enrichment.
    expect(labels).toContain("Reading a skill: Deep Research…");
    expect(labels).toContain("Read a skill: Deep Research");
    // read_skill_file with `skill` key (upstream schema) falls back to the
    // generic wording unless the name is under `name`.
    expect(labels.some((l) => l.includes("skill file"))).toBe(true);
    // Order: start before done for each call.
    expect(labels.indexOf("Reading a skill: Deep Research…")).toBeLessThan(
      labels.indexOf("Read a skill: Deep Research"),
    );
  });

  it("declines cloud-native picker calls with a structured error", async () => {
    const onActivity = vi.fn();
    const deps = {
      laneId: undefined,
      runtime: undefined,
      account: () => null,
      conversationId: null,
      onActivity,
    } as unknown as SkillLoopDeps & { laneId: ConversationId | undefined };

    const turns = await runSkillCalls(deps, [
      call("skill", { revision: "r", id: "x", text: "hi" }),
      call("skill", {}),
    ]);
    // Declined, not executed: every picker call answers with the
    // unsupported_skill_channel error (runtime absent → same error path).
    const json = turns.map((t) => ("content" in t ? t.content : ""));
    // Turn pairs: ToolCall echo + ToolResult. Every RESULT must be the decline.
    const results = json.filter((c) => c.startsWith('{"ok":'));
    expect(results.length).toBe(2);
    expect(results.every((c) => c.includes("unsupported_skill_channel"))).toBe(
      true,
    );
    // And the decline is visible in the activity channel.
    const labels = onActivity.mock.calls.map((c) => c[0]);
    expect(labels.some((l) => l.includes("use_skill"))).toBe(true);
  });

  it("declines empty-id skill calls without hitting the agent host", async () => {
    const deps = {
      laneId: undefined,
      runtime: undefined,
      account: () => null,
      conversationId: null,
    } as unknown as SkillLoopDeps & { laneId: ConversationId | undefined };
    // Picker-style first attempt: `skill` with an EMPTY id string. Must
    // bounce with missing_skill_id (id retry), NOT the picker decline
    // (which would steer the model to use_skill and break host skills).
    const turns = await runSkillCalls(deps, [call("skill", { id: "" })]);
    const json = turns.map((t) => ("content" in t ? t.content : ""));
    const results = json.filter((c) => c.startsWith('{"ok":'));
    expect(results.length).toBe(1);
    expect(results[0]).toContain("missing_skill_id");
    expect(results[0]).not.toContain("unsupported_skill_channel");
  });

  it("survives an absent onActivity callback", async () => {
    const deps = {
      laneId: undefined,
      runtime: undefined,
      account: () => null,
      conversationId: null,
    } as unknown as SkillLoopDeps & { laneId: ConversationId | undefined };
    // No throw — calls run without a listener (unit-ended execution path).
    const turns = await runSkillCalls(deps, [call("use_skill", { name: "X" })]);
    expect(turns.length).toBeGreaterThan(0);
  });
});
