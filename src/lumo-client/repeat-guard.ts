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
import stableStringify from "../shims/json-stable-stringify.js";
import { BOX_NOTE_PREFIX, SYSTEM_NOTE_PREFIX } from "./box-notices.js";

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

/** Structural JSON equality via the vendored stable-stringify shim. */
function sameJson(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return stableStringify(JSON.parse(a)) === stableStringify(JSON.parse(b));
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
 * Walk the trailing call rounds: [..., ToolCall, ToolResult]* at the end.
 * Tolerant walk: parallel batches mean several tool_call/tool results in a
 * row, and a stray user/assistant turn between batches should not cut a
 * genuine repeat streak — only UNPARSED tail shapes end the walk. Collects
 * at most `max` rounds, newest first. Single source of truth for the round
 * walk used by exact-repeat, near-repeat and fuse counting.
 */
function collectTrailingRounds(turns: Turn[], max: number): CallRound[] {
  const rounds: CallRound[] = [];
  for (let i = turns.length - 1; i >= 1; i--) {
    const result = turns[i];
    const call = turns[i - 1];
    if (result?.role === Role.ToolResult && call?.role === Role.ToolCall) {
      const frame = parseCallFrame(call.content ?? "");
      if (!frame) break;
      frame.result = result.content ?? "";
      rounds.push(frame);
      if (rounds.length >= max) break;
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
  return rounds;
}

/**
 * Shared detector preamble: disabled below threshold, fewer than 2 turns,
 * fewer than `threshold` trailing rounds, or a waiting tool in the streak
 * (waiting tools never count — matched on the NAME only). All three
 * detectors (exact / near / family) boot from this one guard so the
 * eligibility rules cannot drift between them.
 */
function collectGuardRounds(
  turns: Turn[],
  threshold: number,
): CallRound[] | null {
  if (threshold <= 0 || turns.length < 2) return null;
  const rounds = collectTrailingRounds(turns, threshold);
  if (rounds.length < threshold) return null;
  if (rounds.some((r) => WAITING_TOOL_RE.test(r.name))) return null;
  return rounds;
}

/** Near/family common core: all rounds name the latest tool and every
 * pair differs only trivially. Null when the family is not uniform. */
function buildNearRepeat(rounds: CallRound[]): NearRepeatedCall | null {
  const [latest] = rounds;
  const near = rounds.every(
    (r) => r.name === latest.name && nearSameArgs(r.args, latest.args),
  );
  if (!near) return null;
  return {
    name: latest.name,
    args: latest.args,
    count: rounds.length,
    argVariants: [...new Set(rounds.map((r) => r.args))],
  };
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
  const rounds = collectGuardRounds(turns, threshold);
  if (!rounds) return null;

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
 * Breaker mode: after the advisory warning was proven ignorable at
 * scale, the identical call is BLOCKED — a breaker tool-result turn is
 * appended to the non-persisted copy (the verbatim result stays
 * untouched as evidence). Wording alone does not stop a determined loop,
 * so the guard escalates to enforcement once escalationLevel proves the
 * warning is being ignored.
 */
/** Consecutive detections of the SAME call before the breaker arms
 * (escalation 1-2 = advisory warnings, 3 = advisory proven ignored twice). */
export const BREAKER_ESCALATION_LEVEL = 3;

/**
 * True when the detected repeated call crosses from advisory into breaker
 * territory: long enough streak, an actionable result kind (inconclusive
 * repeats stay legal — legitimate waits), and the escalation history shows
 * the advisory warning was already ignored repeatedly. Pure predicate.
 */
export function shouldBreakRepetition(
  detection: RepeatedCall,
  escalationLevel: number,
  threshold: number,
): boolean {
  if (threshold <= 0) return false;
  if (detection.kind === "inconclusive") return false; // unreachable via detectRepeatedToolCall; kept explicit
  return (
    detection.count >= threshold && escalationLevel >= BREAKER_ESCALATION_LEVEL
  );
}

/** The breaker tool-result payload (skill-loop decline style: structured,
 * flat, names the way out). Appended as an EXTRA tool_result turn — the
 * model keeps its verbatim evidence and reads the refusal next to it. */
export function buildBreakerResult(call: RepeatedCall): string {
  return JSON.stringify({
    error: "repetition_breaker",
    detail:
      `tool '${call.name}' issued ${call.count} times with identical/effectively identical arguments. ` +
      "Further identical calls are blocked. Change approach, change arguments, or report the blocker to the user.",
  });
}

// Variation-tolerant near-repeat detection

/**
 * Trivial difference between two argument strings: tiny edit distance on
 * the serialized form, OR equality up to one short differing suffix token
 * (pagination pages, incrementing counters, trailing indices). No external
 * lib — bounded plain Levenshtein, early exit far above tolerance.
 */
function nearSameArgs(a: string, b: string): boolean {
  if (sameJson(a, b)) return true;
  // Suffix-token shape: shared prefix, then a short numeric-ish tail each.
  let p = 0;
  const min = Math.min(a.length, b.length);
  while (p < min && a[p] === b[p]) p++;
  const suffixA = a.slice(p);
  const suffixB = b.slice(p);
  if (
    suffixA.length <= 8 &&
    suffixB.length <= 8 &&
    /^\d+$/.test(suffixA) &&
    /^\d+$/.test(suffixB)
  ) {
    return true;
  }
  // Bounded Levenshtein ≤ 2 on the serialized strings (single-row DP).
  if (Math.abs(a.length - b.length) > 2) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    for (let j = 1; j <= b.length; j++) {
      curr[j] = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    if (Math.min(...curr) > 2) return false;
    prev = curr;
  }
  return prev[b.length] <= 2;
}

export interface NearRepeatedCall {
  name: string;
  /** Representative serialized args of the varying call family. */
  args: string;
  count: number;
  /** Serialized argument forms seen across the streak (deduped). */
  argVariants: string[];
}

/**
 * Near-repeat detection: the trailing rounds repeat the SAME TOOL with
 * arguments that differ only trivially (Levenshtein ≤ 2 or a short
 * numeric-suffix bump). Softer than detectRepeatedToolCall: one ADVISORY
 * pre-warning max, never a breaker — a legit iteration loop (paging
 * through results, retrying with nudged flags) must not be blocked.
 *
 * Returns null when below the threshold, when a waiting tool is involved,
 * or when the rounds are exact repeats (detectRepeatedToolCall owns that).
 */
export function detectNearRepeatedToolCall(
  turns: Turn[],
  threshold: number,
): NearRepeatedCall | null {
  const rounds = collectGuardRounds(turns, threshold);
  if (!rounds) return null;

  const [latest] = rounds;
  // Exact repeats belong to detectRepeatedToolCall — avoid double-reporting.
  const exact = rounds.every(
    (r) => r.name === latest.name && sameJson(r.args, latest.args),
  );
  if (exact) return null;

  // All rounds same tool, every pair only trivially different.
  return buildNearRepeat(rounds);
}

// Variation-tolerant FAMILY escalation (breaker-reachable)

/**
 * Streak-level threshold for the near-repeat FAMILY to become
 * breaker-eligible. Deliberately higher than the exact-repeat threshold:
 * variation-tolerant matching has more legitimate shapes (paging,
 * counters, retries with nudged flags), so the family must prove the loop
 * harder before enforcement is even considered.
 */
export const NEAR_FAMILY_BREAKER_THRESHOLD = 5;

/**
 * Normalize a result for the STUCK-signature comparison: volatile detail
 * that changes between identical runs must not make distinct outcomes look
 * alike (or vice versa). Masked away: durations, timestamps/epoch numbers,
 * byte sizes, counters (progress "x of y"), percentages, ISO dates,
 * clock times.
 */
function normalizeResultText(raw: string): string {
  return (
    raw
      .replace(
        /\b\d+(?:\.\d+)?\s*(?:ms|s|sec|secs|seconds|min|mins|minutes|h|hrs|hours)\b/gi,
        "<dur>",
      )
      .replace(/\b\d{10,13}\b/g, "<epoch>")
      .replace(
        /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?)?\b/g,
        "<date>",
      )
      .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, "<clock>")
      .replace(/\b\d+(?:\.\d+)?\s*(?:KB|MB|GB|TB|B)\b/gi, "<size>")
      .replace(/\b\d+(?:\.\d+)?\s*%/g, "<pct>")
      .replace(/\b\d+\s+of\s+\d+\b/g, "N of N")
      // No leading word-boundary here: counters glued to words (halt1,
      // file2.txt, v3) are exactly the trivial jitter this masks away.
      .replace(/\d+(?:\.\d+)?/g, "<num>")
  );
}

/** The trailing rounds carry the SAME normalized result — no new
 * information between iterations. The signal for "variation family,
 * stuck": identical calls modulo volatile noise still yield equivalent
 * outcomes. Legitimate reads (different files → different content)
 * diverge after normalization and never qualify. */
function sameNormalizedResult(rounds: CallRound[]): boolean {
  if (rounds.length === 0) return false;
  const [latest] = rounds;
  const norm = normalizeResultText(latest.result);
  if (norm.trim() === "") return false; // empty stays empty-success territory
  return rounds.every((r) => normalizeResultText(r.result) === norm);
}

/**
 * Family-repetition detection — the BREAKER-eligible tier of
 * variation-tolerant matching. Fires when the trailing rounds repeat one
 * tool in trivially-varied forms AND every result is informationally
 * identical after normalization (durations, timestamps, counters masked).
 * This is the vitest-loop shape: same command (modulo argument jitter),
 * same verdict each time, grind forever. Distinct results (paging through
 * real data, reading different files) never arm it.
 *
 * Returns null below the family threshold or when the results diverge.
 */
export function detectRepeatedFamily(
  turns: Turn[],
  threshold: number,
): NearRepeatedCall | null {
  const rounds = collectGuardRounds(turns, threshold);
  if (!rounds) return null;

  const near = buildNearRepeat(rounds);
  if (!near) return null;

  // Result signal: every round equivalent after volatile-noise masking.
  // This is the distinction between stuck and iterating: iterating
  // produces NEW information, stuck produces the same verdict on repeat.
  if (!sameNormalizedResult(rounds)) return null;

  // Inconclusive results keep their legitimate-wait exemption.
  const kinds = new Set(rounds.map((r) => classifyResult(r.result)));
  if (kinds.has("inconclusive")) return null;

  return near;
}

/** Breaker result for the repeated-family shape. */
export function buildFamilyBreakerResult(call: NearRepeatedCall): string {
  return JSON.stringify({
    error: "repetition_breaker",
    detail:
      `tool '${call.name}' issued ${call.count} times with effectively identical arguments (${call.argVariants.length} slight variants) ` +
      "and informationally identical results each time. Further variants of this call are blocked. " +
      "Change approach, or report the blocker to the user.",
  });
}

/** Advisory-to-imperative warning for the repeated-family shape. Levels
 * mirror buildStuckWarning: 1 observation, 2 reinforced, 3+ imperative —
 * enforcement (buildFamilyBreakerResult) arms at level 3 via the same
 * shared escalation key (conversation + tool). */
export function buildFamilyStuckWarning(
  call: NearRepeatedCall,
  level = 1,
): string {
  const lead =
    level >= 3
      ? `${SYSTEM_NOTE_PREFIX} STOP. You have issued ${JSON.stringify(call.name)} ${call.count} times in a row with only trivially varied arguments (${call.argVariants.length} variants), and every run returned the same information. This warning has fired ${level} consecutive times. You MUST NOT issue this call again. The repeated result is the answer — continue the task with it, or report to the user what keeps coming back and why that blocks you.`
      : level === 2
        ? `${SYSTEM_NOTE_PREFIX} Reminder (repeated): ${JSON.stringify(call.name)} ${call.count} times in a row with trivially varied arguments, same result each time. Unless the next run will genuinely differ, stop repeating it — continue with the result you have, or change approach and report what blocks you.`
        : `${SYSTEM_NOTE_PREFIX} Observation: ${JSON.stringify(call.name)} ${call.count} times in a row with trivially varied arguments, and the results carry no new information. If the variations are deliberate iteration toward a different outcome, continue. If not, use the result you have and move on.`;
  return lead;
}

/** Advisory pre-warning for a NEAR-repeat streak (variations on one call).
 * Explicitly NOT a block — the model may legitimately be iterating. */
export function buildNearRepeatWarning(call: NearRepeatedCall): string {
  return (
    `${SYSTEM_NOTE_PREFIX} Pre-warning: you have called ${JSON.stringify(call.name)} ${call.count} times in a row ` +
    `with arguments that differ only trivially (${call.argVariants.length} distinct variants, e.g. ${JSON.stringify(call.argVariants[0])}). ` +
    "If you are iterating deliberately (paging, retrying with a small change), continue — nothing is blocked. " +
    "If the variations are not moving you forward, step back and change the approach."
  );
}

// Round fuse

/** Fallback cap on trailing consecutive tool rounds (no server config: CLI
 * and tests). The operator-facing value is `customTools.recovery.toolRoundLimit`
 * in config.defaults.yaml; 0 disables the cap. The fuse counts uninterrupted
 * trailing tool rounds (call block then result block), so any text turn (a
 * progress message the model writes) ends the streak and resets the count. */
export const ROUND_FUSE_LIMIT = 40;

/** Advisory window start, as a fraction of the limit. */
export const ROUND_FUSE_WARN_RATIO = 0.75;

/** Tool-free wrap-up rounds allowed per over-limit streak before the fuse
 * refuses the request outright. The wrap-up reply is text, so a host that
 * persists it leaves the history ending in a text turn and the next request
 * starts fresh; the cap only bounds hosts that ignore the reply and keep
 * appending tool rounds. */
export const ROUND_FUSE_MAX_WRAPUPS = 2;

/** Escalation stage for a trailing tool-round count against a limit:
 * - null: below the advisory window (normal request)
 * - "warn": 3/4 of the limit reached, nudge the model (advisory, not a block)
 * - "final": one round before the limit, the next round triggers the wrap-up
 * - "wrapup": above the limit, this request is forwarded with tools disabled
 *   and the wrap-up instruction instead of a refusal.
 * A limit of 0 disables the fuse entirely. */
export type RoundFuseStage = "warn" | "final" | "wrapup";

export function roundFuseStage(
  count: number,
  limit: number,
): RoundFuseStage | null {
  if (limit <= 0 || count <= 0) return null;
  if (count > limit) return "wrapup";
  if (count >= limit - 1) return "final";
  if (count >= Math.ceil(limit * ROUND_FUSE_WARN_RATIO)) return "warn";
  return null;
}

/** Advisory text for the "warn"/"final" stages. It asks for a STATUS report
 * (done / open / next step), not for filler text: the counter resets on any
 * text turn, and a trivial "ok" would reset it without helping the model
 * see whether it is actually looping. The status itself is the self-check. */
export function buildRoundFuseRampInstruction(
  stage: "warn" | "final",
  count: number,
  limit: number,
): string {
  const head =
    `${SYSTEM_NOTE_PREFIX} Tool-loop notice: the history currently ends with ${count} consecutive tool rounds and no message to the user ` +
    `(limit ${limit}). This is advisory, nothing is blocked.`;
  const status =
    "Before the next tool call, write a short status to the user: what is done, what is still open, and your next step. " +
    "That text turn resets the counter, so you can keep working afterwards. If the last few rounds repeated the same result " +
    "without progress, stop and say what blocks you instead of continuing.";
  if (stage === "final") {
    return (
      `${head} One more tool round without a text turn reaches the limit: the next request then runs with tools disabled ` +
      `and asks you for a status report. ${status}`
    );
  }
  return `${head} ${status}`;
}

/** Instruction for the tool-free wrap-up round: tools are withdrawn for this
 * request, the model must answer with a status report in text. Non-persisted:
 * it rides a trailing turn of the outbound copy only. */
export function buildRoundFuseWrapUpInstruction(
  count: number,
  limit: number,
): string {
  return (
    `${SYSTEM_NOTE_PREFIX} Tool use is disabled for this round: the history ends with ${count} consecutive tool rounds and no message to the user ` +
    `(limit ${limit}). Do not call tools and do not emit tool-call JSON. ` +
    "Write a status report for the user now: (1) what you completed, with the concrete result; (2) what is still open and " +
    "why; (3) the next step you would take when tools return. If you are stuck in a repeated or failing call, say so and " +
    "name the error — do not restate the attempt. This text reply resets the counter; tools are available again on the next request."
  );
}

/** Readable refusal for the hard backstop (over the limit and the wrap-up
 * rounds already went unanswered by text): plain prose, not a JSON blob, and
 * it tells the reader what unblocks the conversation. Any text turn (a host
 * message after this refusal, or the user's next turn) resets the count.
 * Carries the box name (not [System]): this text is the reply the caller
 * reads, not an instruction to the model. */
export function buildRoundFuseRefusal(count: number, limit: number): string {
  return (
    `${BOX_NOTE_PREFIX} The tool loop was stopped before the model was called: this conversation has ${count} consecutive tool rounds ` +
    `with no text turn (limit ${limit}), and the tool-free status round was requested ${ROUND_FUSE_MAX_WRAPUPS} times ` +
    "without a text reply. Send a message to continue — any text turn resets the counter and tools come back."
  );
}

/**
 * Bucket a history length (in turns) for repeat telemetry: the counter label
 * is the bucket's upper bound (16/32/64/128/256), "more" beyond 256. Pure
 * formatting helper — has no effect on detection.
 */
export function repeatTurnsBucket(turnsLength: number): string {
  if (turnsLength < 16) return "16";
  if (turnsLength < 32) return "32";
  if (turnsLength < 64) return "64";
  if (turnsLength < 128) return "128";
  if (turnsLength < 256) return "256";
  return "more";
}

/**
 * Count trailing consecutive tool rounds in the incoming history: one round
 * is a block of ToolCall turns immediately followed by a block of ToolResult
 * turns (a single call, or a parallel batch). The FIRST non-tool turn (a
 * text reply, a user message, a bounce instruction) ends the count — a
 * progress line written alongside a tool call therefore resets the streak.
 * That is also the deliberate Bounce interaction: bounceOnce APPENDS an
 * assistant reply and a synthetic user instruction, so a bounced roundtrip's
 * history no longer ends in tool pairs and the fuse never inflates across
 * bounce attempts.
 */
export function countTrailingToolRounds(turns: Turn[]): number {
  let count = 0;
  let i = turns.length - 1;
  while (i >= 0) {
    if (turns[i]?.role !== Role.ToolResult) break;
    while (i >= 0 && turns[i]?.role === Role.ToolResult) i--;
    if (i < 0 || turns[i]?.role !== Role.ToolCall) break;
    while (i >= 0 && turns[i]?.role === Role.ToolCall) i--;
    count++;
  }
  return count;
}

/**
 * Warning appended to the (non-persisted) instructions: nudges the model
 * out of the loop without touching conversation history.
 *
 * Escalation levels (consecutive detections of the SAME call in the SAME
 * conversation): 1 = observation, 2 = reinforced, 3+ = imperative. This
 * instruction STAYS advisory — the breaker (shouldBreakRepetition) is the
 * separate enforcement stage that arms at level 3 and appends a blocking
 * tool-result next to it. A repeated call can be a legitimate wait the
 * result text merely fails to phrase; the inconclusive exemption covers the
 * phrased ones, but mis-phrased waits exist, so the wording never claims
 * certainty about kind.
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
      ? `${SYSTEM_NOTE_PREFIX} STOP. You have issued ${JSON.stringify(call.name)} with identical arguments ${call.count} times in a row${call.sameResult ? ", each time with the same result" : ""}, and this warning has fired ${level} consecutive times.${verbatim} You MUST NOT issue this exact call again. If the result is the answer, continue the task with it. If you are waiting for something external to change, say so to the user and move on or pick a different approach — repeating the identical call will not change the outcome.`
      : level === 2
        ? `${SYSTEM_NOTE_PREFIX} Reminder (repeated): you have issued ${JSON.stringify(call.name)} with identical arguments ${call.count} times in a row${call.sameResult ? ", each time with the same result" : ""}.${verbatim} Do not issue this exact call again unless you can point at concrete evidence in the last result that the situation has changed. If it is not the answer, change arguments or approach, or report to the user what keeps coming back and why that blocks you.`
        : `${SYSTEM_NOTE_PREFIX} Observation: you have issued ${JSON.stringify(call.name)} with identical ` +
          `arguments ${call.count} times in a row${call.sameResult ? ", each time with the same result" : ""}.${verbatim} ` +
          `Do not issue this exact call again. If the result is the answer, continue the task with it. ` +
          `If it is not, change arguments or approach, or report to the user what keeps coming ` +
          `back and why that blocks you.`;
  return lead;
}
