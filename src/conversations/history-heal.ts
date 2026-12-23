/**
 * History healing: a client's replayed history and the box's conversation
 * store can diverge. Mechanism:
 *
 *  1. The model emits a malformed tool-call fence ({"name": "user:bash", …}).
 *  2. The box's streaming detector suppresses the leak and emits a terse
 *     "[System] …" stub to the CLIENT — but the STORE keeps the original
 *     fence text (persisted from the completion result, not the emitted
 *     view). From that round on, stored[1] ≠ incoming[1].
 *  3. findNewMessages' positional walk breaks at the mismatch and re-appends
 *     the whole post-divergence span every round; plus the box's own
 *     assistant-turn persistence can duplicate what the client replays.
 *     Net effect: stored grows faster than the client view — the STORE is
 *     the drifting side.
 *  4. Every upstream request is built from the client view, so the client
 *     history is the wire-authoritative sequence. Rebuilding the request
 *     from the store would inject the drift duplicates upstream.
 *
 * Therefore this module:
 *   - diagnoseContinuation: classify the relationship (always on, WARN).
 *   - healContinuation: ALIGN the two views with box-voice stub equivalence
 *     ("[System] …" notes, bounce instructions — the box's corrective voices
 *     replace the original content on the wire). Aligned or not, the REQUEST
 *     stays the client view (wire continuity); the strategies exist to
 *     classify the divergence precisely for metrics/logs and to refuse when
 *     the histories genuinely conflict (reorder/branch/restart).
 * The store-side duplicate storm is fixed separately in findNewMessages
 * (set-filter after the positional walk breaks).
 */

import { Role } from "@lumo/types.js";
import type { ConversationId, Message, MessageForStore } from "./types.js";
import { persistableRole } from "./role-mapping.js";
import { semanticIdOf, hashMessage } from "./deduplication.js";
import { logger } from "../app/logger.js";
import { getMetrics } from "../app/metrics.js";
import { BoundedMap } from "../app/bounded-map.js";
import { isBoxVoice } from "../lumo-client/box-notices.js";

export { isBoxVoice };

/** Semantic id on the COLLAPSED-speaker basis both sides share: stored
 * messages got their sid from persistableRole at append time; incoming
 * views carry raw internal roles (tool_call/tool_result). Comparing raw
 * roles would manufacture phantom mismatches. */
function viewSid(msg: { id?: string; role: Role; content?: string }): string {
  return (
    msg.id ??
    semanticIdOf({
      id: msg.id,
      role: persistableRole(msg.role),
      content: msg.content ?? "",
    })
  );
}

/** Stored messages always carry a semanticId (append path sets it); the
 * fallback keeps the type honest without changing behaviour. */
function hashOfStored(m: Message): string {
  return m.semanticId ?? hashMessage(m.role, m.content ?? "").slice(0, 16);
}

export interface ContinuationDiagnosis {
  valid: boolean;
  reason?: string;
  incomingCount: number;
  storedCount: number;
  /** Index of the first mismatching message (-1 when not applicable). */
  divergenceAt: number;
  /** True when stored is a strict prefix of incoming (plain continuation). */
  isPlainContinuation: boolean;
  /** True when the store carries more than the client view (drift / drop). */
  isTruncation: boolean;
  /** Incoming indices aligned via box-voice stub equivalence. */
  stubNormalized: number[];
}

interface Alignment {
  /** incoming index reached. */
  i: number;
  /** stored index reached. */
  j: number;
  normalized: number[];
  conflictAt: number;
}

function rolesCompatible(a: Role, b: Role): boolean {
  return persistableRole(a) === persistableRole(b);
}

/** Two-pointer alignment tolerant of box-voice substitutions and of
 * store-side drift duplicates (a stored message the client no longer
 * carries, or the reverse). Stops at the first unresolvable conflict. */
function alignOverlap(
  incoming: MessageForStore[],
  stored: Message[],
): Alignment {
  const a: Alignment = { i: 0, j: 0, normalized: [], conflictAt: -1 };
  while (a.i < incoming.length && a.j < stored.length) {
    const inc = incoming[a.i];
    const sto = stored[a.j];
    if (viewSid(inc) === sto.semanticId) {
      a.i++;
      a.j++;
      continue;
    }
    // Box-voice substitution: same speaker, exactly one side is a stub.
    if (
      rolesCompatible(inc.role, sto.role) &&
      isBoxVoice(inc.content) !== isBoxVoice(sto.content)
    ) {
      a.normalized.push(a.i);
      a.i++;
      a.j++;
      continue;
    }
    // Store-only extra (drift duplicate): the next stored message matches
    // the current incoming one — skip the stale stored copy.
    if (
      a.j + 1 < stored.length &&
      viewSid(inc) === stored[a.j + 1].semanticId
    ) {
      a.j++;
      continue;
    }
    // Client-only extra: the next incoming matches the current stored one.
    if (
      a.i + 1 < incoming.length &&
      viewSid(incoming[a.i + 1]) === sto.semanticId
    ) {
      a.i++;
      continue;
    }
    // Overlap exhausted: remaining incoming messages are a plain append
    // (the client continued past the shared history) — never compared
    // against stored, never a conflict.
    if (a.j >= stored.length) {
      break;
    }
    a.conflictAt = a.i;
    break;
  }
  return a;
}

/**
 * Classify how the incoming (client) history relates to the stored one.
 * Pure inspection: no persistence, no rewrite.
 */
export function diagnoseContinuation(
  incoming: MessageForStore[],
  stored: Message[],
): ContinuationDiagnosis {
  const base: ContinuationDiagnosis = {
    valid: true,
    incomingCount: incoming.length,
    storedCount: stored.length,
    divergenceAt: -1,
    isPlainContinuation: true,
    isTruncation: false,
    stubNormalized: [],
  };
  if (stored.length === 0) return base;

  const limit = Math.min(stored.length, incoming.length);
  let matchedPrefix = limit; // default: no divergence within the overlap
  for (let i = 0; i < limit; i++) {
    if (viewSid(incoming[i]) !== stored[i].semanticId) {
      matchedPrefix = i;
      break;
    }
  }

  if (matchedPrefix === limit) {
    // Overlap agrees positionally. Store longer than client = drift
    // (duplicated persistence) or a client-side drop; client longer =
    // plain continuation.
    if (stored.length > incoming.length) {
      return {
        ...base,
        valid: false,
        reason:
          "Store ahead of client view (+duplicates) - possible drift or client truncation",
        divergenceAt: -1,
        isPlainContinuation: false,
        isTruncation: true,
      };
    }
    return base;
  }

  // Divergence inside the overlap: try the tolerant alignment before
  // declaring a conflict. Once the overlap is consumed, remaining incoming
  // messages are a plain append (the client continued past the shared
  // history) — never compared against stored.
  const al = alignOverlap(incoming, stored);
  if (al.conflictAt >= 0) {
    // Diverged tails with a proven shared prefix (matchedPrefix > 0):
    // remaining incoming messages absent from the stored remainder and
    // vice versa = client continued while the store carries drift extras.
    // Resolvable; the request stays the client view.
    if (matchedPrefix > 0) {
      const remIncSids = new Set(
        incoming.slice(al.conflictAt).map((m) => viewSid(m)),
      );
      const remStoSids = new Set(
        stored
          .slice(al.j)
          .map((m) => m.semanticId ?? hashOfStored(m)),
      );
      const disjoint =
        incoming.slice(al.conflictAt).every((m) => !remStoSids.has(viewSid(m))) &&
        stored
          .slice(al.j)
          .every((m) => !remIncSids.has(m.semanticId ?? hashOfStored(m)));
      if (disjoint) {
        return {
          ...base,
          valid: false,
          reason:
            "Diverged tails with shared prefix - client continued, store carries extras",
          divergenceAt: al.conflictAt,
          isPlainContinuation: incoming.length >= stored.length,
          isTruncation: incoming.length < stored.length,
          stubNormalized: al.normalized,
        };
      }
    }
    return {
      ...base,
      valid: false,
      reason: `Message conflict at index ${al.conflictAt} - histories genuinely differ`,
      divergenceAt: al.conflictAt,
      isPlainContinuation: false,
      isTruncation: false,
      stubNormalized: al.normalized,
    };
  }
  return {
    ...base,
    valid: false,
    reason: al.normalized.length
      ? `Aligned with ${al.normalized.length} box-voice substitution(s) from index ${al.normalized[0]}`
      : "Divergence resolved by alignment (store-only or client-only extras)",
    divergenceAt: matchedPrefix,
    isPlainContinuation: incoming.length >= stored.length,
    isTruncation: incoming.length < stored.length,
    stubNormalized: al.normalized,
  };
}

/** Last logged diagnosis signature per conversation, so a persisting
 * divergence (histories differ at the same index every request) is logged
 * once instead of on every turn. */
const lastDiagnosisSignature = new BoundedMap<string, string>(2_000);

function rememberDiagnosisSignature(key: string, signature: string): void {
  lastDiagnosisSignature.set(key, signature);
}

/** Log a Stage-A diagnosis on the WARN channel when it is new or changed. */
export function logContinuationDiagnosis(
  conversationId: ConversationId | undefined,
  diagnosis: ContinuationDiagnosis,
): void {
  if (diagnosis.valid) {
    if (conversationId) lastDiagnosisSignature.delete(conversationId);
    return;
  }
  const signature = `${diagnosis.reason}|${diagnosis.divergenceAt}|${diagnosis.stubNormalized.length}`;
  const key = conversationId ?? "<none>";
  if (lastDiagnosisSignature.get(key) === signature) return;
  rememberDiagnosisSignature(key, signature);
  logger.warn(
    {
      historyHeal: "diagnose",
      conversationId,
      reason: diagnosis.reason,
      incomingCount: diagnosis.incomingCount,
      storedCount: diagnosis.storedCount,
      divergenceAt: diagnosis.divergenceAt,
      isTruncation: diagnosis.isTruncation,
      stubNormalized: diagnosis.stubNormalized.length
        ? diagnosis.stubNormalized
        : undefined,
    },
    "[history-heal] conversation history divergence detected",
  );
}

/** Test hook: forget logged signatures. */
export function __resetHistoryHealLogForTest(): void {
  lastDiagnosisSignature.clear();
}

/**
 * Stage B: decide what the upstream request should carry. Wire continuity
 * rules: every prior upstream request was built from the client view, so
 * the client view IS the server-visible history — the request stays the
 * incoming list in every non-conflicting case. The strategies exist to
 * classify precisely (metrics/logs) and to REFUSE loudly on genuine
 * conflicts (restart-under-same-id, reorder/branch), where forwarding is
 * the conservative pre-existing behaviour.
 */
export function healContinuation(
  incoming: MessageForStore[],
  stored: Message[],
): {
  turns: { role: Role; content: string; images?: unknown[] }[];
  repaired: boolean;
  strategy: string;
} {
  const diagnosis = diagnoseContinuation(incoming, stored);

  if (diagnosis.valid) {
    return {
      turns: incoming as { role: Role; content: string; images?: unknown[] }[],
      repaired: false,
      strategy: "none",
    };
  }

  if (diagnosis.stubNormalized.length > 0) {
    getMetrics()?.historyRepairsTotal.inc({ strategy: "stub-normalized" });
    logger.warn(
      {
        historyHeal: "repair",
        strategy: "stub-normalized",
        incomingCount: incoming.length,
        storedCount: stored.length,
        normalizedPositions: diagnosis.stubNormalized,
      },
      "[history-heal] box-voice substitutions aligned; client view forwarded unchanged",
    );
    return {
      turns: incoming as { role: Role; content: string; images?: unknown[] }[],
      repaired: true,
      strategy: "stub-normalized",
    };
  }

  if (diagnosis.isTruncation) {
    // Store ahead of the client view. Do NOT rebuild from the store: the
    // surplus is drift duplicates, and injecting
    // them upstream would fabricate history the server never saw. Forward
    // the client view unchanged and keep the divergence visible.
    getMetrics()?.historyRepairsTotal.inc({ strategy: "store-ahead-forwarded" });
    logger.warn(
      {
        historyHeal: "repair",
        strategy: "store-ahead-forwarded",
        incomingCount: incoming.length,
        storedCount: stored.length,
      },
      "[history-heal] store ahead of client view; client view forwarded (no store rebuild)",
    );
    return {
      turns: incoming as { role: Role; content: string; images?: unknown[] }[],
      repaired: true,
      strategy: "store-ahead-forwarded",
    };
  }

  // Genuine conflict — refuse to rewrite. Forwarding the client's view is
  // the pre-existing behaviour; the Stage-A WARN records the divergence.
  // NOTE: "diverged tails with shared prefix" (client continued while the
  // store carries extras) and a mid-history rewrite of one message are
  // structurally distinguishable here, but their downstream behaviour is
  // identical — forward the client view and keep the divergence visible —
  // so both share the refused-conflict strategy. The diagnosis reason is
  // what tells them apart in the logs.
  getMetrics()?.historyRepairsTotal.inc({ strategy: "refused-conflict" });
  logger.warn(
    {
      historyHeal: "repair",
      strategy: "refused-conflict",
      incomingCount: incoming.length,
      storedCount: stored.length,
      divergenceAt: diagnosis.divergenceAt,
    },
    "[history-heal] history conflict — repair refused, forwarding client view",
  );
  return {
    turns: incoming as { role: Role; content: string; images?: unknown[] }[],
    repaired: false,
    strategy: "refused-conflict",
  };
}
