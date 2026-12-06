#!/usr/bin/env bash
# Compile the extension into build/<uuid>/ (must run inside the toolbox; use tools/dev.sh).
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="build/mabel@pedroborraz.github.io"
rm -rf "$OUT"
npx tsc -p tsconfig.json
cp src/metadata.json src/stylesheet.css "$OUT/"
cp src/renderer/ascii.frag src/renderer/ascii-bloom.frag "$OUT/renderer/"
mkdir -p "$OUT/schemas"
cp src/schemas/*.xml "$OUT/schemas/"
glib-compile-schemas "$OUT/schemas"
mkdir -p "$OUT/po"
cp po/*.po "$OUT/po/" 2>/dev/null || true
