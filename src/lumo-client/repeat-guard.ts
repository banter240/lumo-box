/**
 * Repeat guard: detect an agent stuck in an identical tool-call loop.
 *
 * Agent hosts close the tool loop OUTSIDE lumo-box (tool_calls go out, the
 * host executes, outputs come back on the NEXT request). A confused model
 * re-issues the exact same call over and over — e.g. twelve identical find
 * commands whose result stays empty. The proxy sees every past round in the
 * turns, so it is the natural place to notice: N trailing rounds of the
 * SAME tool with the SAME arguments.
 *
 * Waits are exempt BY DESIGN: polling (sleep / timeout / watch / until)
 * legitimately repeats identical calls with identical output until the
 * awaited thing flips (CI runs, semantic-release finishing, …). Those must
 * never be flagged, so any call matching a wait idiom is ignored.
 */

import { Role, type Turn } from "./types.js";

/**
 * Call shapes that EXPECT repetition because they wait for an external
 * thing (clock, CI, file change). Matched against tool name + serialized
 * arguments, case-insensitive, word-bounded.
 */
const WAITING_CALL_RE =
  /\b(sleep|timeout|wait|watch(?:ing)?|poll(?:ing)?|inotify\w*|until|retry(?:ing)?)\b/i;

/** One executed call round: the call frame and the result that followed. */
interface CallRound {
  name: string;
  args: string;
}

/**
 * Parse a past tool-call turn's content into (name, serialized arguments).
 *
 * Native mode carries the raw frame ({"id","name","arguments"}); legacy
 * mode carries a ```json fence. Both are JSON objects with name+arguments.
 */
function parseCallFrame(content: string): CallRound | null {
  let text = content.trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) text = fence[1].trim();
  if (!text.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(text) as {
      name?: unknown;
      arguments?: unknown;
    };
    if (typeof parsed.name !== "string") return null;
    return {
      name: parsed.name,
      args: JSON.stringify(parsed.arguments ?? null),
    };
  } catch {
    return null;
  }
}

export interface RepeatedCall {
  /** Unprefixed tool name as the round-trip sees it. */
  name: string;
  /** Serialized arguments of the repeated call. */
  args: string;
  /** How many trailing rounds carried this exact call (>= threshold). */
  count: number;
  /** True when every repeated round also returned the identical result. */
  sameResult: boolean;
}

/**
 * Detect a stuck loop: the trailing rounds of the history repeat one exact
 * call (same name + same arguments) `threshold` times or more. Rounds are
 * the trailing (tool_call, tool_result) pairs; any other turn ends the
 * streak. Waiting calls (poll/sleep/watch idioms) never count.
 *
 * Returns null when below the threshold, disabled (threshold <= 0), or the
 * tail is not a repeated-call streak.
 */
export function detectRepeatedToolCall(
  turns: Turn[],
  threshold: number,
): RepeatedCall | null {
  if (threshold <= 0 || turns.length < 2) return null;

  // Walk the trailing call rounds: [..., ToolCall, ToolResult]* at the end.
  const rounds: CallRound[] = [];
  for (let i = turns.length - 1; i >= 1; i -= 2) {
    const result = turns[i];
    const call = turns[i - 1];
    if (result?.role !== Role.ToolResult || call?.role !== Role.ToolCall) {
      break;
    }
    const frame = parseCallFrame(call.content ?? "");
    if (!frame) break;
    if (WAITING_CALL_RE.test(`${frame.name} ${frame.args}`)) return null;
    rounds.push(frame);
    if (rounds.length >= threshold) break;
  }
  if (rounds.length < threshold) return null;

  // Every trailing round must be the identical call.
  const [latest] = rounds;
  const repeated = rounds.every(
    (r) => r.name === latest.name && r.args === latest.args,
  );
  if (!repeated) return null;

  // Same-result check: informational (empty/uniform output is the classic
  // stuck signature), computed on the raw result contents.
  const results: string[] = [];
  for (
    let i = turns.length - 1;
    i >= 0 && results.length < rounds.length;
    i -= 2
  ) {
    if (turns[i]?.role !== Role.ToolResult) break;
    results.push(turns[i].content ?? "");
  }
  const sameResult =
    results.length === rounds.length && results.every((r) => r === results[0]);

  return {
    name: latest.name,
    args: latest.args,
    count: rounds.length,
    sameResult,
  };
}

/**
 * Warning appended to the (non-persisted) instructions: nudges the model
 * out of the loop without touching conversation history.
 */
export function buildStuckWarning(call: RepeatedCall): string {
  return (
    `[lumo-box] You have called ${JSON.stringify(call.name)} with IDENTICAL ` +
    `arguments ${call.count} times in a row${call.sameResult ? " with the identical result" : ""} — ` +
    `you are stuck in a loop. Do NOT issue the same call again. Change ` +
    `something: different arguments, a different approach, or stop and tell ` +
    `the user what the repeated call keeps returning and why that blocks you.`
  );
}
