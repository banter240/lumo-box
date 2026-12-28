#!/bin/bash
# Called by semantic-release with the next version.
# Bumps package.json and, in GitHub Actions, builds/pushes GHCR.

set -euo pipefail

if [ $# -ne 1 ]; then
  echo "Usage: $0 <version>" >&2
  exit 1
fi

VERSION="$1"

node --input-type=module -e '
import { readFileSync, writeFileSync } from "fs";
const version = process.argv[1];
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
pkg.version = version;
writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
' "$VERSION"

echo "package.json set to ${VERSION}"

# The Home Assistant app manifest pulls the image tagged with its own version.
node --input-type=module -e '
import { readFileSync, writeFileSync } from "fs";
const version = process.argv[1];
const file = "ha-addon/lumo-box/config.yaml";
const text = readFileSync(file, "utf8");
const next = text.replace(/^version: ".*"$/m, `version: "${version}"`);
if (next === text && !text.includes(`version: "${version}"`)) {
  console.error(`could not set version in ${file}`);
  process.exit(1);
}
writeFileSync(file, next);
' "$VERSION"

echo "ha-addon/lumo-box/config.yaml set to ${VERSION}"

if [ -z "${GITHUB_ACTIONS:-}" ]; then
  echo "Not in CI — skip Docker push"
  exit 0
fi

IMAGE="${IMAGE_NAME:?IMAGE_NAME is required in CI (ghcr.io/owner/repo)}"
IMAGE="$(echo "$IMAGE" | tr '[:upper:]' '[:lower:]')"
OWNER="${GITHUB_REPOSITORY_OWNER:-}"
PKG="${IMAGE##*/}"

# One manifest list for every supported platform. The arm64 leg runs under
# QEMU (set up by the release workflow), where the Rust addon compiles in
# emulation too.
PLATFORMS="${PLATFORMS:-linux/amd64,linux/arm64}"

# A multi-platform build cannot be --load'ed into the local engine, so build
# and push in one step. Reuses the CI job's GHA Buildx cache (same scope as
# .github/workflows/ci.yml).
docker_build() {
  local tag="$1"
  local i
  for i in 1 2 3 4 5; do
    docker buildx build \
      --platform "$PLATFORMS" \
      --cache-from type=gha,scope=lumo-box \
      --cache-to type=gha,mode=max,scope=lumo-box \
      --push \
      -t "$tag" \
      . && return 0
    echo "docker build failed (attempt $i), retry in 15s" >&2
    sleep 15
  done
  echo "docker build timed out: $tag" >&2
  return 1
}

docker_build "${IMAGE}:${VERSION}"

# Channel tag points at the same manifest list (no second build).
if [[ "$VERSION" == *-* ]]; then
  CHANNEL_TAG="dev"
else
  CHANNEL_TAG="latest"
fi
i=1
until docker buildx imagetools create -t "${IMAGE}:${CHANNEL_TAG}" "${IMAGE}:${VERSION}"; do
  if [ "$i" -ge 5 ]; then
    echo "docker tag ${IMAGE}:${CHANNEL_TAG} timed out" >&2
    exit 1
  fi
  echo "docker tag failed (attempt $i), retry in 15s" >&2
  i=$((i + 1))
  sleep 15
done

# First GHCR package may be private. Best-effort public so unauthenticated
# pulls work. User repos are /user/packages; 404 = already public or no pkg yet.
if command -v gh >/dev/null && [ -n "${GITHUB_TOKEN:-}" ] && [ -n "$OWNER" ]; then
  gh api --method PATCH "/user/packages/container/${PKG}" -f visibility=public >/dev/null 2>&1 \
    || gh api --method PATCH "/orgs/${OWNER}/packages/container/${PKG}" -f visibility=public >/dev/null 2>&1 \
    || true
fi

echo "Pushed ${IMAGE}:${VERSION}"
