/** Box-voice notices: internal diagnostics that must never reach a caller's
 * chat or persist into conversation history. Outgoing history strips them
 * (stripBoxVoice) for old stored conversations; the completion loop no
 * longer emits these footers — an exhausted bounce ends the turn silently
 * and is logged/metriced instead. */

/** Prefix of box-authored corrective notes ("[System] …") injected into
 * conversation content by the lumo-client producers. */
export const SYSTEM_NOTE_PREFIX = "[System]";

/** Observed server-side completion cap (16384 completion tokens per turn,
 * reasoning included). Neither the wire nor any upstream client sends
 * max_tokens, so a request cannot raise it. */
export const OUTPUT_TOKEN_CAP = 16384;

/** Legacy exhausted-bounce footers: no longer emitted, kept only so
 * stripBoxVoice still cleans them out of existing histories. */
export const MISROUTE_EXHAUSTED_FOOTER =
  "\n\n" +
    SYSTEM_NOTE_PREFIX +
    " The tool call above was routed through the built-in " +
  "pipeline again despite the correction request; giving up on this " +
  "turn so the caller can see what happened.";

export const MALFORMED_EXHAUSTED_FOOTER =
  "\n\n" +
    SYSTEM_NOTE_PREFIX +
    " The tool call above still contained invalid JSON after " +
  "the correction request; giving up on this turn so the caller can see what happened.";

export function buildOutputCapFooter(reasoningTokens: number | undefined): string {
  if (
    reasoningTokens !== undefined &&
    reasoningTokens >= OUTPUT_TOKEN_CAP / 2
  ) {
    return (
      `\n\n${SYSTEM_NOTE_PREFIX} Your thinking block consumed the entire output budget for this ` +
      `reply (server cap: ${OUTPUT_TOKEN_CAP} completion tokens per turn), so the answer was cut ` +
      "before it started. Answer again, drastically shorter: skip or condense the " +
      "reasoning and give the final response directly."
    );
  }
  return (
    `\n\n${SYSTEM_NOTE_PREFIX} This reply hit the server's output-token cap (${OUTPUT_TOKEN_CAP} completion ` +
    "tokens per turn) and was cut off. Answer again, drastically shorter: give the " +
    "essential result directly, drop elaboration."
  );
}

/** Box-generated corrective voices (notices and bounce instructions). Matched
 * by shape, not exact string, so wording tweaks don't silently break the
 * checks. */
const BOX_VOICE_RES = [
  new RegExp(`^${SYSTEM_NOTE_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s`),
  /^Note: your previous tool call went through your built-in function-calling/i,
  /^Note: your last message ended without emitting a tool call/i,
  /^Note: your last message announced a tool action/i,
];

export function isBoxVoice(content: string | undefined | null): boolean {
  if (!content) return false;
  const text = content.trim();
  if (!text) return false;
  return BOX_VOICE_RES.some((r) => r.test(text));
}

/** Trailing [System] footer appended by the box after an exhausted bounce or a
 * cap hit. Derived from the footer constants themselves so wording edits can
 * never drift out of stripBoxVoice; ordinary prose that merely quotes
 * "[System]" is left untouched. */
function footerStartIndex(content: string): number {
  let earliest = -1;
  for (const footer of [
    MISROUTE_EXHAUSTED_FOOTER,
    MALFORMED_EXHAUSTED_FOOTER,
    buildOutputCapFooter(undefined),
    buildOutputCapFooter(Number.POSITIVE_INFINITY),
  ]) {
    const idx = content.indexOf(footer);
    if (idx !== -1 && (earliest === -1 || idx < earliest)) earliest = idx;
  }
  return earliest;
}

/** Remove box-voice notices from an assistant reply before it is sent back
 * upstream as history. Whole-content stubs return ""; trailing footers are cut
 * at their insertion point. Legacy histories carrying the terse malformed-fence
 * note are handled by the same isBoxVoice check. */
export function stripBoxVoice(content: string): string {
  const idx = footerStartIndex(content);
  if (idx !== -1) return content.slice(0, idx);
  if (isBoxVoice(content)) return "";
  return content;
}
