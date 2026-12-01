#!/usr/bin/env bash
# Build the extension and zip it into dist/ for a GitHub release (gnome-extensions install <zip>).
# Needs node, npm, glib-compile-schemas and zip; locally run it in the toolbox: tools/dev.sh tools/pack.sh
set -euo pipefail
cd "$(dirname "$0")/.."
UUID="mabel@pedroborraz.github.io"
ZIP="$PWD/dist/$UUID.shell-extension.zip"
npm run build >/dev/null
mkdir -p dist
rm -f "$ZIP"
(cd "build/$UUID" && zip -qr "$ZIP" .)
echo "$ZIP"
