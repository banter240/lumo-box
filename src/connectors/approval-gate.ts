/**
 * Approval gate: pending "ask" calls wait for a resolver (the bridge SSE +
 * respond_tool_approval) or time out denied.
 *
 * Desktop parity (src-tauri/tools/approvals.rs): an approval can settle as
 * "always" — the user clicked "Always allow" — which pins the connector+tool
 * pair for the rest of the session so later calls skip asking. The desktop
 * persists this in connector_state.json and lapses it when an MCP server
 * changes the tool fingerprint; persistence here is a follow-up.
 */

import { randomUUID } from "crypto";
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

export class ApprovalGate {
  private pending = new Map<string, Pending>();
  /** connectorId -> Set<toolName> pinned via "Always allow" this session. */
  private alwaysApproved = new Map<string, Set<string>>();

  constructor(
    private timeoutMs: number,
    private onAsk: ApprovalResponder = () => {},
    private onSettled: (
      request: ApprovalRequest,
      outcome: ApprovalOutcome,
    ) => void = () => {},
  ) {}

  /** True when the user pinned this connector+tool via "Always allow". */
  isAlwaysApproved(connectorId: string, toolName: string): boolean {
    return this.alwaysApproved.get(connectorId)?.has(toolName) ?? false;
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
   * `always` pins the connector+tool pair for this session (desktop
   * "Always allow"). */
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
