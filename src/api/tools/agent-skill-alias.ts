/**
 * Wire alias for the agent-host's own `skill` tool (OpenCode's skill loader).
 *
 * Proton Skills ride the native channel under use_skill/read_skill_file/
 * execute_skill_script (upstream skillTool.ts). The agent host ALSO advertises
 * a tool literally named `skill` (loading its own agent skills). Lumo Cloud
 * sees both and — asked to "use the deep-research skill" — picks the wrong
 * one: it emits a native `skill` tool_call meant for the agent host, which
 * then fails to find a Proton skill among ITS skill list.
 *
 * Namespace separation on the wire, mirroring nothing upstream (upstream has
 * no competing host tool): outbound, the agent's `skill` tool is advertised
 * as `agent_skill`; inbound, native tool_calls named `agent_skill` are mapped
 * back to `skill` before they reach the loop/routes. Every internal surface
 * (loop turns, persistence, the OpenAI response surface) keeps `skill`, so
 * the rename is invisible except between us and Lumo Cloud.
 *
 * Translation lives HERE and nowhere else (SSOT): request-prep renames on
 * advertisement, NativeToolCallProcessor maps back on receipt.
 */

/** The agent host's original tool name — what routes/OpenCode speak. */
export const HOST_SKILL_TOOL_NAME = "skill";

/** The wire name the Lumo request carries (avoids the Proton-skills clash). */
export const AGENT_SKILL_WIRE_NAME = "agent_skill";

/** Outbound: rename the host tool for the wire advertisement. Internal
 * callers keep using HOST_SKILL_TOOL_NAME everywhere else. */
export function toWireToolName(name: string): string {
  return name === HOST_SKILL_TOOL_NAME ? AGENT_SKILL_WIRE_NAME : name;
}

/** Inbound: map a wire tool name back to the host surface. Unknown names
 * (including Proton's use_skill family) pass through untouched. */
export function fromWireToolName(name: string): string {
  return name === AGENT_SKILL_WIRE_NAME ? HOST_SKILL_TOOL_NAME : name;
}

/** True when a wire tool name is the aliased agent skill tool. */
export function isAliasedAgentSkill(name: string): boolean {
  return name === AGENT_SKILL_WIRE_NAME;
}
