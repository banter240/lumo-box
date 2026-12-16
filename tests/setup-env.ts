/**
 * FIRST vitest setup file — must import nothing from src/.
 *
 * The vault/config chain (src/app/config.ts `authConfig`) evaluates at
 * module import time and caches forever. If this strip ran later (e.g. in
 * tests/setup.ts after imports), a developer shell exporting BOX_HOME /
 * BOX_VAULT_KEY_FILE (production slot env leaked through dev-opencode.sh)
 * would be baked into authConfig BEFORE the strip, silently turning a
 * keychain-less CI failure (13 red accounts-store tests, /run/secrets
 * EACCES) green locally. Runner parity: strip before any src import.
 */
const AMBIENT_BOX_ENV = [
  "BOX_HOME",
  "BOX_VAULT_KEY_FILE",
  "BOX_HOST",
  "BOX_PORT",
  "LUMO_HOME",
  "LUMO_BOX_ROOT",
  "LUMO_VAULT_KEY_FILE",
];

for (const key of AMBIENT_BOX_ENV) {
  delete process.env[key];
}
