/**
 * Single source of truth for collapsing internal roles onto the two
 * persistable speakers (user/assistant). The Lumo API only has
 * user/assistant RoleInts, so tool traffic persists as speaker-role
 * messages carrying the tool JSON as content. AD-encryption correctness
 * depends on the sync codec deriving its AD role from THIS mapping —
 * a drifted copy would produce ciphertext the web client cannot
 * associate with the right speaker.
 */
import { Role } from "@lumo/types.js";
import { RoleInt } from "@lumo/remote/types.js";

/** Internal role -> API RoleInt (System folds to user, ToolResult too). */
export const ROLE_TO_PERSISTABLE_INT: Record<Role, RoleInt> = {
  [Role.User]: RoleInt.User,
  [Role.Assistant]: RoleInt.Assistant,
  [Role.System]: RoleInt.User,
  [Role.ToolCall]: RoleInt.Assistant,
  [Role.ToolResult]: RoleInt.User,
};

/** The persistable speaker role an internal role collapses to. */
export function persistableRole(role: Role): Role {
  return ROLE_TO_PERSISTABLE_INT[role] === RoleInt.Assistant
    ? Role.Assistant
    : Role.User;
}

/** The wire string the web client reconstructs from the RoleInt. */
export function persistableRoleString(role: Role): "user" | "assistant" {
  return ROLE_TO_PERSISTABLE_INT[role] === RoleInt.Assistant
    ? "assistant"
    : "user";
}
