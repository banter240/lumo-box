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
