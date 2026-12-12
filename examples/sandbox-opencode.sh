#!/usr/bin/env bash
# sandbox-opencode.sh — run the OpenCode client inside a bubblewrap sandbox.
# Linux only (needs `bubblewrap`; Arch: pacman -S bubblewrap, Debian: apt install bubblewrap).
#
# WHY: OpenCode executes shell commands from AI suggestions. This wrapper
# gives the agent a working environment WITHOUT write access to your system:
# the whole OS is visible read-only (all tools work), ONE project directory
# is writable, your real home directory does not exist for the agent at all.
#
# This complements lumo-box's own protections (API key, vault) — it confines
# the CLIENT side: file damage, accidental `rm -rf`, junk writes outside the
# project. It is not a defense against kernel exploits; it prevents mistakes.
#
# Usage:
#   ./sandbox-opencode.sh /path/to/project        # opens OpenCode in the project
#   ./sandbox-opencode.sh                        # uses current directory
#
# What the agent sees:
#   rw:      <project dir>            (everything it needs to work)
#   ro:      the whole OS             (tools, compilers, interpreters usable)
#   private: /tmp                     (throwaway)
#   absent:  your real $HOME           (documents, browser profile, ssh keys…)
#            except ~/.config/opencode and the opencode data/cache dirs,
#            which are bound so sessions/logins/formatters keep working.
set -euo pipefail

command -v bwrap >/dev/null 2>&1 || {
    echo "bubblewrap not found. Install it first (pacman -S bubblewrap / apt install bubblewrap)." >&2
    exit 1
}
command -v opencode >/dev/null 2>&1 || { echo "opencode not found in PATH." >&2; exit 1; }

PROJECT="${1:-$PWD}"
PROJECT="$(cd "$PROJECT" && pwd)"

# Persistent scratch home next to the project (keeps opencode data alive
# across runs — sessions, login state, formatter cache). Safe to delete.
SBX_HOME="$PROJECT/.opencode-sandbox-home"
mkdir -p "$SBX_HOME"

ro() { [ -e "$1" ] || return 0; ARGS+=(--ro-bind "$1" "$1"); }
rw() { [ -e "$1" ] || return 0; ARGS+=(--bind "$1" "$1"); }

ARGS=(
    --ro-bind / /
    --dev-bind /dev /dev
    --proc /proc
    --tmpfs /tmp
    --tmpfs /var/tmp
    --share-net
    --die-with-parent
    --bind "$SBX_HOME" "${HOME:?HOME unset}"
)

# Re-bind opencode's own dirs so logins/sessions/caches keep working:
#  config (auth/provider settings), data (sessions), cache (formatters), state (locks)
for d in ".config/opencode" ".local/share/opencode" ".cache/opencode" ".local/state/opencode"; do
    [ -e "$HOME/$d" ] || mkdir -p "$HOME/$d"
    rw "$HOME/$d"
done

# The one writable workspace:
ARGS+=(--bind "$PROJECT" "$PROJECT")

echo "🔒 sandbox: project rw · OS ro · \$HOME hidden (except opencode dirs)" >&2
exec bwrap "${ARGS[@]}" --chdir "$PROJECT" -- opencode "$@"
