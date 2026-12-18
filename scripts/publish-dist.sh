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

VERSION="$(node -p "require('$REPO_ROOT/package.json').version")"

echo "==> Publishing dist branch v$VERSION to $REMOTE ($REMOTE_URL)..."
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

cp "$REPO_ROOT/LICENSE" "$REPO_ROOT/README.md" "$WORK/"
node -e "
  const fs = require('fs');
  const pkg = JSON.parse(fs.readFileSync('$REPO_ROOT/package.json', 'utf8'));
  pkg.main = 'dist/userScript-' + pkg.version + '.js';
  fs.writeFileSync('$WORK/package.json', JSON.stringify(pkg, null, 2) + '\n');
"
mkdir -p "$WORK/dist"
cp "$REPO_ROOT/dist/userScript.js" "$WORK/dist/userScript-${VERSION}.js"
cp "$REPO_ROOT/dist/userScript.js" "$REPO_ROOT/dist/service.js" "$WORK/dist/"

(
  cd "$WORK"
  git init -q -b dist
  git add -A
  git commit -q -m "Build TizenBrew module v$VERSION from $SHA"
  git push --force "$REMOTE_URL" dist:dist
)

echo "==> Purging jsDelivr CDN cache..."
sleep 5
curl -fsS "https://purge.jsdelivr.net/gh/MiloMatic/TizenTube@dist/package.json" >/dev/null || true
curl -fsS "https://purge.jsdelivr.net/gh/MiloMatic/TizenTube@dist/dist/userScript-${VERSION}.js" >/dev/null || true
curl -fsS "https://purge.jsdelivr.net/gh/MiloMatic/TizenTube@dist/dist/userScript.js" >/dev/null || true
curl -fsS "https://purge.jsdelivr.net/gh/MiloMatic/TizenTube@dist/dist/service.js" >/dev/null || true

echo "==> Done! Live at gh/MiloMatic/TizenTube@dist"
