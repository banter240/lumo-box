/**
 * Approval gate: pending "ask" calls wait for a resolver (the bridge SSE +
 * respond_tool_approval) or time out denied.
 *
 * Mirrors src-tauri/tools/approvals.rs: an approval can settle as
 * "always" — the user clicked "Always allow" — which pins the
 * connector+tool+argument-fingerprint for the rest of the session so
 * later calls skip asking. The desktop persists this in
 * connector_state.json and lapses it when an MCP server changes the tool
 * fingerprint; the session pin here additionally re-prompts when the
 * call's arguments differ from the approved one.
 */

import { createHash, randomUUID } from "crypto";
import {
  ConnectorError,
  type ApprovalRequest,
  type ApprovalResponder,
} from "./types.js";

interface Pending {
  request: ApprovalRequest;
  resolve: (approved: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

export type ApprovalOutcome = "approved" | "denied" | "timeout";

/** Truncated hex sha256 digest length used for session fingerprints.
 * Collisions are irrelevant here (worst case: a re-prompt, not a bypass). */
const FINGERPRINT_HEX_CHARS = 16;

/** Stable, truncated fingerprint of a tool call's arguments. The
 * session always-allow pin stores it alongside the connector+tool pair,
 * so "Always allow" covers argument shapes like the approved one, not
 * every future call with different arguments (mirrors the persisted
 * pin's tool-fingerprint lapse in the desktop approvals.rs). */
function argumentFingerprint(input: unknown): string {
  try {
    const json = JSON.stringify(input ?? null);
    return createHash("sha256")
      .update(json)
      .digest("hex")
      .slice(0, FINGERPRINT_HEX_CHARS);
  } catch {
    // Non-serializable input (shouldn't happen): the argument differs from
    // anything previously approved, so the fingerprint is unique.
    return `unserializable-${randomUUID().slice(0, 8)}`;
  }
}

export class ApprovalGate {
  private pending = new Map<string, Pending>();
  /** connectorId -> Set<toolName> pinned via "Always allow" this session. */
  private alwaysApproved = new Map<string, Set<string>>();
  /** connectorId:toolName:fingerprint -> true, pinned with "Always allow". */
  private alwaysApprovedArgs = new Map<string, true>();
  /** connectorId:toolName pairs pinned WITHOUT a fingerprint — seeded only
   * by an explicit legacy API, never by respond() (which always stores
   * one). Lets a compat layer honor pre-fingerprint pins without the
   * unsound "map is empty" heuristic that mixed all pins together. */
  private legacyPins = new Set<string>();

  constructor(
    private timeoutMs: number,
    private onAsk: ApprovalResponder = () => {},
    private onSettled: (
      request: ApprovalRequest,
      outcome: ApprovalOutcome,
    ) => void = () => {},
  ) {}

  /** True when the user pinned this connector+tool (with the same argument
   * fingerprint) via "Always allow". An explicit legacy pin
   * (pinAlwaysAllowed) is honored argument-agnostically; respond()-created
   * pins never are. */
  isAlwaysApproved(
    connectorId: string,
    toolName: string,
    input?: unknown,
  ): boolean {
    const pairPinned = this.alwaysApproved.get(connectorId)?.has(toolName) ?? false;
    if (!pairPinned) return false;
    // No input known (shouldn't happen from the registry) — keep the
    // argument-agnostic behavior so approval never silently lapses.
    if (input === undefined) return true;
    const pairKey = `${connectorId}:${toolName}`;
    if (this.legacyPins.has(pairKey)) return true;
    return this.alwaysApprovedArgs.has(
      `${pairKey}:${argumentFingerprint(input)}`,
    );
  }

  /** Seed a pre-fingerprint "Always allow" pin (compat hook for persisted
   * state restored from disk, where an old connector_state.json predates
   * argument fingerprints). Honors every future call argument-agnostically,
   * like the pre-fingerprint behavior did. */
  pinAlwaysAllowed(connectorId: string, toolName: string): void {
    const tools =
      this.alwaysApproved.get(connectorId) ?? new Set<string>();
    tools.add(toolName);
    this.alwaysApproved.set(connectorId, tools);
    this.legacyPins.add(`${connectorId}:${toolName}`);
  }

  /** Resolve true when approved, false on denial or timeout. */
  ask(
    connectorId: string,
    toolName: string,
    input: unknown,
    conversationId?: string | null,
  ): Promise<boolean> {
    return new Promise((resolve) => {
      const request: ApprovalRequest = {
        requestId: randomUUID(),
        connectorId,
        toolName,
        input,
        ...(conversationId !== undefined
          ? { conversationId }
          : { conversationId: null }),
      };
      const timer = setTimeout(() => {
        this.pending.delete(request.requestId);
        this.onSettled(request, "timeout");
        resolve(false);
      }, this.timeoutMs);
      this.pending.set(request.requestId, { request, resolve, timer });
      this.onAsk(request);
    });
  }

  /** Answer a pending request. Unknown ids (already timed out) are ignored.
   * `always` pins the connector+tool pair AND the argument fingerprint for
   * this session (desktop "Always allow"). */
  respond(requestId: string, approved: boolean, always?: boolean): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    this.onSettled(entry.request, approved ? "approved" : "denied");
    if (approved && always) {
      const tools =
        this.alwaysApproved.get(entry.request.connectorId) ?? new Set<string>();
      tools.add(entry.request.toolName);
      this.alwaysApproved.set(entry.request.connectorId, tools);
      this.alwaysApprovedArgs.set(
        `${entry.request.connectorId}:${entry.request.toolName}:${argumentFingerprint(entry.request.input)}`,
        true,
      );
    }
    entry.resolve(approved);
    return true;
  }

  pendingCount(): number {
    return this.pending.size;
  }

  pendingRequests(): ApprovalRequest[] {
    return [...this.pending.values()].map((p) => p.request);
  }
}
