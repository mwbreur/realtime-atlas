#!/usr/bin/env bash
# Release packager for realtime-atlas. Stages the shippable tree into
# dist-staging/realtime-atlas-$VERSION/, then produces
#   dist-staging/realtime-atlas-$VERSION.tar.gz
#   dist-staging/sha256sums.txt          (sha256 of the tarball)
# Idempotent: staging dir is wiped first. Zero dependencies beyond tar + sha256sum
# (with shasum -a 256 fallback on BSD/macOS). Excludes dotfiles, secrets, node junk.
set -euo pipefail
cd "$(dirname "$0")/.."

VERSION="$(tr -d '[:space:]' < VERSION)"
[ -n "$VERSION" ] || { echo "ERROR: VERSION file missing or empty" >&2; exit 1; }

STAGE_ROOT="dist-staging"
NAME="realtime-atlas-$VERSION"
STAGE="$STAGE_ROOT/$NAME"
ARTIFACT="$STAGE_ROOT/$NAME.tar.gz"
SUMS="$STAGE_ROOT/sha256sums.txt"

# ---- clean staging (idempotent) ------------------------------------------------
rm -rf "$STAGE_ROOT"
mkdir -p "$STAGE"

# ---- stage shipped files -------------------------------------------------------
copy() { [ -e "$1" ] && cp -r "$1" "$STAGE/" ; }
for f in bridge.mjs index.html README.md CHANGELOG.md LICENSE VERSION; do
  [ -f "$f" ] || { echo "ERROR: required file missing: $f" >&2; exit 1; }
  cp "$f" "$STAGE/"
done
for d in atlas lib patches docs; do
  copy "$d"
done
# Tests ship too (small, reproducible suites); never key/material artifacts.
if [ -d tests ]; then
  mkdir -p "$STAGE/tests"
  cp tests/smoke.sh tests/e2e.sh tests/mock-engine.mjs "$STAGE/tests/"
fi

# ---- hygiene: strip anything secret-shaped / OS noise --------------------------
find "$STAGE" \( -name '*.env' -o -name '.DS_Store' -o -name '*.key' -o -name 'node_modules' \) -exec rm -rf {} + 2>/dev/null || true

# ---- checksum helper ------------------------------------------------------------
sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@"
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$@"
  else echo "ERROR: neither sha256sum nor shasum available" >&2; exit 1; fi
}

# ---- build tarball (tar.gz), reproducibly ordered top-level entry --------------
tar -czf "$ARTIFACT" -C "$STAGE_ROOT" "$NAME"

# ---- checksums file (tarball only; contents list lives inside the archive) -----
( cd "$STAGE_ROOT" && sha256 "$NAME.tar.gz" > sha256sums.txt )
verify_out="$( cd "$STAGE_ROOT" && sha256 -c sha256sums.txt )"
echo "$verify_out"

# ---- report --------------------------------------------------------------------
echo "--- package ok ---"
echo "version : $VERSION"
ls -l "$ARTIFACT" "$SUMS" | awk '{print $5" bytes  "$9}'
printf "staged files: %s\n" "$(find "$STAGE" -type f | wc -l | tr -d ' ')"
du -sh "$ARTIFACT" | awk '{print "tarball size: "$1}'