#!/bin/bash
# Home Assistant app entrypoint.
#
# Writes the box config from the app options, starts the sidebar front and the
# box, and keeps the pair alive until the Supervisor stops the app. A clean
# box exit (settings saved, logout) starts a fresh box; a crash ends the app
# so the Supervisor sees it.
set -euo pipefail

DATA_DIR=/data
KEY_FILE="${DATA_DIR}/vault-key"
# config.yaml lives in the Home Assistant config folder so a file editor or
# Samba can reach the host-only settings; the box sees it as /data/config.yaml.
HA_CONFIG_DIR=/homeassistant
CONFIG_DIR="${HA_CONFIG_DIR}/lumo-box"
CONFIG_FILE="${CONFIG_DIR}/config.yaml"
OPTIONS_FILE="${DATA_DIR}/options.json"
BOX_USER=1000

say() { echo "[lumo-box] $*"; }

# Background PIDs; 0 means nothing to stop.
front_pid=0
box_pid=0
on_stop() {
  say "Stopping."
  for pid in "${box_pid}" "${front_pid}"; do
    if [[ "${pid}" -ne 0 ]]; then
      kill "${pid}" 2>/dev/null || true
    fi
  done
  wait 2>/dev/null || true
  exit 0
}
trap on_stop TERM INT

# The image's entrypoint runs as root; the box itself must not.
drop_root() {
  if [[ "$(id -u)" -eq 0 ]]; then
    setpriv --reuid "${BOX_USER}" --regid "${BOX_USER}" --clear-groups "$@"
  else
    "$@"
  fi
}

# The vault key is generated once: a new key would orphan an existing vault.
ensure_key() {
  if [[ -s "${KEY_FILE}" ]]; then
    return
  fi
  node -e '
    const fs = require("node:fs");
    const { randomBytes } = require("node:crypto");
    fs.writeFileSync(process.argv[1], randomBytes(32).toString("base64") + "\n", { mode: 0o600 });
  ' "${KEY_FILE}"
  say "Vault key created."
}

prepare_dir() {
  mkdir -p "${DATA_DIR}"
  if [[ "$(id -u)" -eq 0 ]]; then
    chown -R "${BOX_USER}:${BOX_USER}" "${DATA_DIR}"
  fi
}

# Locked listener port from the shared deployment-locks.json: the box and
# config-gen read the same value, so BOX_PORT can never disagree with it.
HA_HTTPS_PORT="$(node /app/ha-addon/locks.mjs server.port)"

start_box() {
  cd /app
  drop_root env \
    BOX_HOME="${DATA_DIR}" \
    BOX_HOST=0.0.0.0 \
    BOX_PORT="${HA_HTTPS_PORT}" \
    BOX_DISARM_BASH=1 \
    BOX_DEPLOYMENT=ha-addon \
    NODE_ENV=production \
    HOME="${DATA_DIR}" \
    node dist/src/box.js server &
  box_pid=$!
}

# The box reads config.yaml from its home (/data); point that at the shared file.
link_config() {
  mkdir -p "${CONFIG_DIR}"
  ln -sfn "${CONFIG_FILE}" "${DATA_DIR}/config.yaml"
}

main() {
  prepare_dir
  ensure_key
  link_config
  node /app/ha-addon/config-gen.mjs \
    --options "${OPTIONS_FILE}" \
    --config "${CONFIG_FILE}" \
    --key-file "${KEY_FILE}" \
    || { say "Could not write the configuration — set the API key in the app options."; exit 1; }
  # A hand-edited config.yaml with a retired key or a wrong value would fail
  # the box's schema check and exit on every Supervisor restart; drop the
  # offending leaves first (the previous file is kept as config.yaml.bak).
  BOX_DEPLOYMENT=ha-addon node /app/dist/src/box.js config clean --config "${CONFIG_FILE}" \
    || { say "Could not clean config.yaml — see the message above."; exit 1; }
  say "Settings live in the sidebar panel (Settings); config.yaml is at ${CONFIG_DIR#/homeassistant/} in the Home Assistant config folder."
  if [[ "$(id -u)" -eq 0 ]]; then
    chown -R "${BOX_USER}:${BOX_USER}" "${CONFIG_DIR}"
    chown "${BOX_USER}:${BOX_USER}" "${CONFIG_FILE}" "${KEY_FILE}"
  fi

  drop_root node /app/ha-addon/ingress.mjs &
  front_pid=$!
  say "Sidebar front ready."

  while true; do
    start_box
    rc=0
    wait "${box_pid}" || rc=$?
    box_pid=0
    if [[ "${rc}" -ne 0 ]]; then
      say "lumo-box ended with exit code ${rc}."
      exit "${rc}"
    fi
    say "lumo-box asked for a restart."
    sleep 1
  done
}

main "$@"
