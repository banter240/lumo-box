/**
 * Repeat guard: detect an agent stuck in an identical tool-call loop.
 *
 * Agent hosts close the tool loop OUTSIDE lumo-box (tool_calls go out, the
 * host executes, outputs come back on the NEXT request). A confused model
 * re-issues the exact same call over and over. The proxy sees every past
 * round in the turns, so it is the natural place to notice: N trailing
 * rounds of the SAME tool with the SAME arguments.
 *
 * The RESULT is the signal, not the call: repeating an identical call is
 * legitimate while a result is inconclusive (a wait not ready yet, a
 * transient failure). The guard only fires when the repeated rounds carry
 * a result the model can act on — an empty-but-successful shell (no
 * matches found), a hard failure (exit != 0, not found, permission), or a
 * uniform success that still gets re-issued verbatim. Result text carries
 * the semantics hosts already emit ("(no output, exit code 0)",
 * "exit code 1", "No such file or directory", …); classifyResult reads them.
 */

import { Role, type Turn } from "./types.js";

/**
 * Call shapes that EXPECT repetition because they wait for an external
 * thing (clock, CI, file change). Matched against the TOOL NAME ONLY,
 * case-insensitive, word-bounded: matching the arguments too produced
 * false exemptions (a grep for "until" or a path containing /watch
 * silenced the guard for calls that are not waits at all).
 */
const WAITING_TOOL_RE =
  /\b(sleep|timeout|wait|watch(?:ing)?|poll(?:ing)?|inotify\w*)\b/i;

/** Result says the command ran and failed. */
const FAILURE_RESULT_RE =
  /\b(exit code [1-9]\d*|exit:\s*[1-9]\d*|no such file or directory|permission denied|command not found|enoent|eacces|not found\b)/i;

/** Line-initial CLI error banners: "Error: …", "ERROR …". Hosts pipe
 * stderr verbatim, so a failing binary that only prints "Error: …" (no
 * exit-code text — observed: lumo CLI "Error: provider `lumo-box` needs
 * an API key" looped as kind:"success") must classify as failure. */
const ERROR_BANNER_RE = /^\s*(?:error|fatal|panic)\b[:! ]/im;

/** Result says the command ran and succeeded — "empty" is definitive here. */
const SUCCESS_RESULT_RE =
  /\b(exit code 0|exit:\s*0|"exit_code":\s*0\b|\bexit_code\s*0\b)/i;

/** Result texts that mean "external thing not ready, try later". */
const INCONCLUSIVE_RESULT_RE =
  /\b(not ready|in progress|pending|running\b|starting|building|deploying|queued|unavailable|try again|still\w*\s+(?:waiting|processing)|timed? out)\b/i;

export type ResultKind =
  "failure" | "empty-success" | "success" | "inconclusive";

/**
 * Classify a raw tool result by its text. Order matters: failure beats
 * success (a stderr line "Permission denied" plus "exit code 0" wording is
 * still a failure), inconclusive beats both when it is the verdict
 * ("still running", "not ready yet").
 */
export function classifyResult(raw: string): ResultKind {
  const text = raw.trim();
  if (text === "") return "empty-success"; // replaced upstream-style upstream; kept for safety
  if (INCONCLUSIVE_RESULT_RE.test(text)) return "inconclusive";
  if (FAILURE_RESULT_RE.test(text) || ERROR_BANNER_RE.test(text))
    return "failure";
  if (SUCCESS_RESULT_RE.test(text)) {
    // Success with no visible payload: definitive "ran, nothing came back".
    const body = text
      .replace(SUCCESS_RESULT_RE, "")
      .replace(/[\s()[\]"{},;:]+/g, "");
    if (body === "" || /^(no|empty)?output?$/i.test(body)) {
      return "empty-success";
    }
    return "success";
  }
  // No exit-code semantics at all: non-empty means success-ish.
  return "success";
}

/** One executed call round: the call frame and the result that followed. */
interface CallRound {
  name: string;
  args: string;
  result: string;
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
      result: "",
    };
  } catch {
    return null;
  }
}

/** Structural JSON equality: recursive key sort before comparing. */
function normalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(normalizeJson);
  }
  if (value && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = normalizeJson((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

function sameJson(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return (
      JSON.stringify(normalizeJson(JSON.parse(a))) ===
      JSON.stringify(normalizeJson(JSON.parse(b)))
    );
  } catch {
    return false;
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
  /** The classified result kind shared by the repeated rounds. */
  kind: ResultKind;
  /** Verbatim text of the last result — the model judges with evidence. */
  resultPreview: string;
}

/**
 * Detect a stuck loop: the trailing rounds of the history repeat one exact
 * call (same name + structurally equal arguments) `threshold` times or
 * more, and every repeated round's result is one the model can act on
 * (definitive empty-success, failure, or plain success). Rounds are the
 * trailing (tool_call, tool_result) pairs; a non-pair tail ends the streak,
 * with text turns tolerated between rounds for parallel batches. Waiting
 * tools never count.
 *
 * Returns null when below the threshold, disabled (threshold <= 0), the
 * tail is not a repeated-call streak, or the results are inconclusive.
 */
export function detectRepeatedToolCall(
  turns: Turn[],
  threshold: number,
): RepeatedCall | null {
  if (threshold <= 0 || turns.length < 2) return null;

  // Walk the trailing call rounds: [..., ToolCall, ToolResult]* at the end.
  // Tolerant walk: parallel batches mean several tool_call/tool results in a
  // row, and a stray user/assistant turn between batches should not cut a
  // genuine repeat streak — only UNPARSED tail shapes end the walk.
  const rounds: CallRound[] = [];
  for (let i = turns.length - 1; i >= 1; i--) {
    const result = turns[i];
    const call = turns[i - 1];
    if (result?.role === Role.ToolResult && call?.role === Role.ToolCall) {
      const frame = parseCallFrame(call.content ?? "");
      if (!frame) break;
      frame.result = result.content ?? "";
      rounds.push(frame);
      if (rounds.length >= threshold) break;
      i--; // consumed the pair; step past the call turn too
      continue;
    }
    // Not a strict pair: keep walking only while text turns sit between
    // rounds (parallel batches echo several results before the next call).
    if (rounds.length === 0) break;
    if (
      result?.role === Role.User ||
      result?.role === Role.Assistant ||
      result?.role === Role.System
    ) {
      continue;
    }
    break;
  }
  if (rounds.length < threshold) return null;

  // Waiting tools never count — matched on the NAME only (see WAITING_TOOL_RE).
  if (rounds.some((r) => WAITING_TOOL_RE.test(r.name))) return null;

  // Every trailing round must be the identical call. Arguments compare by
  // NORMALIZED JSON (key order differences in host echoes must not mask a
  // loop), the name by equality.
  const [latest] = rounds;
  const repeated = rounds.every(
    (r) => r.name === latest.name && sameJson(r.args, latest.args),
  );
  if (!repeated) return null;

  // Same-result check: empty/uniform output is the classic stuck signature.
  const sameResult = rounds.every((r) => r.result === latest.result);

  // Result semantics decide whether the repeat is actionable at all.
  // Inconclusive results (still running, not ready) may legitimately repeat;
  // empty-success and failure must NEVER be re-issued identically.
  const kinds = new Set(rounds.map((r) => classifyResult(r.result)));
  if (kinds.has("inconclusive")) return null;
  const kind = kinds.size === 1 ? [...kinds][0]! : "success";

  return {
    name: latest.name,
    args: latest.args,
    count: rounds.length,
    sameResult,
    kind,
    resultPreview: latest.result.trim().slice(0, 500),
  };
}

/**
 * Warning appended to the (non-persisted) instructions: nudges the model
 * out of the loop without touching conversation history.
 *
 * Escalation levels (consecutive detections of the SAME call in the SAME
 * conversation): 1 = observation, 2 = reinforced, 3+ = imperative. Always
 * advisory — a repeated call can be a legitimate wait the result text merely
 * fails to phrase; the inconclusive exemption covers the phrased ones, but
 * mis-phrased waits exist, so the wording never claims certainty about kind.
 */
export function buildStuckWarning(call: RepeatedCall, level = 1): string {
  // Evidence over verdict: the model judges the false-flag risk itself.
  // The observation (count, identical args) is stated, the last result is
  // attached verbatim, and the stop is explicit — but the KIND is not
  // asserted; a misclassification must not poison the instruction.
  const verbatim =
    call.resultPreview && call.sameResult
      ? ` The last result, verbatim, so you can judge whether it truly warrants another identical attempt: ${JSON.stringify(call.resultPreview)}.`
      : "";
  const lead =
    level >= 3
      ? `[lumo-box] STOP. You have issued ${JSON.stringify(call.name)} with identical arguments ${call.count} times in a row${call.sameResult ? ", each time with the same result" : ""}, and this warning has fired ${level} consecutive times.${verbatim} You MUST NOT issue this exact call again. If the result is the answer, continue the task with it. If you are waiting for something external to change, say so to the user and move on or pick a different approach — repeating the identical call will not change the outcome.`
      : level === 2
        ? `[lumo-box] Reminder (repeated): you have issued ${JSON.stringify(call.name)} with identical arguments ${call.count} times in a row${call.sameResult ? ", each time with the same result" : ""}.${verbatim} Do not issue this exact call again unless you can point at concrete evidence in the last result that the situation has changed. If it is not the answer, change arguments or approach, or report to the user what keeps coming back and why that blocks you.`
        : `[lumo-box] Observation: you have issued ${JSON.stringify(call.name)} with identical ` +
          `arguments ${call.count} times in a row${call.sameResult ? ", each time with the same result" : ""}.${verbatim} ` +
          `Do not issue this exact call again. If the result is the answer, continue the task with it. ` +
          `If it is not, change arguments or approach, or report to the user what keeps coming ` +
          `back and why that blocks you.`;
  return lead;
}
