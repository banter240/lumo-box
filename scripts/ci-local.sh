#!/bin/bash
# Same checks as .github/workflows/ci.yml (test job). Run before push.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "== tsc =="
npx tsc --noEmit

echo "== unit =="
npm run test:unit

echo "== integration =="
npm run test:integration

echo "== e2e =="
# Deterministic suites (mocked CLI smoke + ephemeral-port test server),
# so the chain covers every suite a bare `vitest run` would.
npx vitest run tests/e2e/

echo "== rust: tool core =="
cargo test --manifest-path crates/lumo-tools-core/Cargo.toml --quiet

echo "== rust: privacy guard =="
cargo test --manifest-path crates/lumo-privacy/Cargo.toml --quiet

echo "== rust: napi seam =="
cargo test --manifest-path crates/lumo-tools-core-napi/Cargo.toml --quiet

echo "== rust: clippy (only on our napi seam) =="
# Deliberately NOT linting crates/lumo-tools-core: it is verbatim-adopted
# Proton code (crates/lumo-tools-core/UPSTREAM.md) — clippy flags there are
# upstream's business. Our seam crate is held to -D warnings.
cargo clippy --manifest-path crates/lumo-tools-core-napi/Cargo.toml --quiet -- -D warnings

echo "OK — same as GitHub CI tests."
