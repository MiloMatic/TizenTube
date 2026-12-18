#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REMOTE="${1:-origin}"
SHA="$(git -C "$REPO_ROOT" rev-parse --short HEAD)"
REMOTE_URL="$(git -C "$REPO_ROOT" remote get-url "$REMOTE")"

echo "==> Building and testing mods..."
npm --prefix "$REPO_ROOT/mods" test

echo "==> Building DIAL service..."
(cd "$REPO_ROOT/service" && npx rollup -c rollup.config.js)

test -s "$REPO_ROOT/dist/userScript.js"
test -s "$REPO_ROOT/dist/service.js"

echo "==> Publishing dist branch to $REMOTE ($REMOTE_URL)..."
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

cp "$REPO_ROOT/package.json" "$REPO_ROOT/LICENSE" "$REPO_ROOT/README.md" "$WORK/"
mkdir -p "$WORK/dist"
cp "$REPO_ROOT/dist/userScript.js" "$REPO_ROOT/dist/service.js" "$WORK/dist/"

(
  cd "$WORK"
  git init -q -b dist
  git add -A
  git commit -q -m "Build TizenBrew module from $SHA"
  git push --force "$REMOTE_URL" dist:dist
)

echo "==> Purging jsDelivr CDN cache..."
curl -fsS "https://purge.jsdelivr.net/gh/MiloMatic/TizenTube@dist/package.json" >/dev/null || true
curl -fsS "https://purge.jsdelivr.net/gh/MiloMatic/TizenTube@dist/dist/userScript.js" >/dev/null || true
curl -fsS "https://purge.jsdelivr.net/gh/MiloMatic/TizenTube@dist/dist/service.js" >/dev/null || true

echo "==> Done! Live at gh/MiloMatic/TizenTube@dist"
