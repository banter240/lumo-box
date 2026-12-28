// Local shim replacing upstream core/desktop-tools.ts (NOT synced: upstream
// is the desktop IPC surface — React hooks, Tauri bridge detection, approval
// window events). lumo-box runs headless in Node: there is no desktop bridge,
// clientType comes from config instead. The synced core only consumes
// isDesktopEnvironment() (always false) and createDesktopClientToolExecutor
// (only invoked when enableDesktopTools is true — impossible here). The stub
// executor satisfies the import/type contract and rejects everything, so a
// misconfiguration surfaces as per-call errors instead of a crash.
import type {
  ClientToolExecutor,
  ClientToolResult,
  PendingClientToolCall,
} from "./client-tools";

export function isDesktopEnvironment(): boolean {
  return false;
}

export function createDesktopClientToolExecutor(): ClientToolExecutor {
  return {
    canExecute: () => false,
    execute: async (
      calls: PendingClientToolCall[],
    ): Promise<ClientToolResult[]> =>
      calls.map((): ClientToolResult => ({
        content: "Desktop tool executor unavailable in lumo-box (headless)",
        is_error: true,
      })),
  };
}

// Schedule scoping consumers in vendored services/schedules/restrictedTools.ts
// import these from this shim; the headless box has no desktop bridge, so tool
// search names are never advertised and scoped tools stay connector-only.
export const DESKTOP_TOOL_SEARCH_TOOLS = [
  "tool_search__search_tools",
  "tool_search__call_tool",
];

export function supportsDesktopScheduleScopedTools(): boolean {
  return false;
}

/** Manifest shape consumed by restrictScheduleTools (subset of upstream). */
export type DesktopConnector = {
  id: string;
  display_name?: string;
  enabled?: boolean;
  read_only?: boolean;
  readiness?: { state: "ready" } | { state: "blocked"; reason: string };
  status?:
    | { state: "ready" }
    | { state: "warning"; error: string }
    | { state: "not_ready"; reason: string };
  tools?: {
    name: string;
    title?: string;
    description?: string;
    read_only?: boolean;
  }[];
};
