#!/usr/bin/env bash
# Build the extension and zip it into dist/ for a GitHub release (gnome-extensions install <zip>).
# Needs node, npm, glib-compile-schemas and zip; locally run it in the toolbox: tools/dev.sh tools/pack.sh
set -euo pipefail
cd "$(dirname "$0")/.."
UUID="mabel@pedroborraz.github.io"
ZIP="$PWD/dist/$UUID.shell-extension.zip"
npm run build >/dev/null
# Optional suffix for CI nightly builds (e.g. " dev abc1234"), so bug reports say which build they came from.
if [ -n "${MABEL_VERSION_SUFFIX:-}" ]; then
    META="build/$UUID/metadata.json"
    sed -i "s/\"version-name\": \"\([^\"]*\)\"/\"version-name\": \"\1$MABEL_VERSION_SUFFIX\"/" "$META"
    grep -q "\"version-name\": \".*$MABEL_VERSION_SUFFIX\"" "$META" || { echo "pack: could not stamp version" >&2; exit 1; }
fi
mkdir -p dist
rm -f "$ZIP"
(cd "build/$UUID" && zip -qr "$ZIP" .)
echo "$ZIP"
