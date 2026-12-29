#!/bin/bash
# Called by semantic-release with the next version: bumps package.json and the
# Home Assistant app manifest and hands the version to the image jobs.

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
  echo "Not in CI — skip Docker image trigger"
  exit 0
fi

# The release commit (this version bump) is what the image jobs check out and
# build; they report the version back to the workflow.
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  {
    echo "released=true"
    echo "version=${VERSION}"
  } >> "$GITHUB_OUTPUT"
fi

echo "Release ${VERSION} bumped; docker_image matrix builds it natively"
