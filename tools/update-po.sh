#!/usr/bin/env bash
# Regenerates po/mabel.pot from the _('…') calls in src/ and merges it into every po/<lang>.po.
# Builds in the toolbox (tools/dev.sh), runs with the host gjs; msgmerge (package gettext) is optional.
set -euo pipefail
cd "$(dirname "$0")/.."
tools/dev.sh npm run build:test >/dev/null
gjs -m build/test/tools/i18n/main.js
shopt -s nullglob
for po in po/*.po; do
    if command -v msgmerge >/dev/null; then
        msgmerge --quiet --update --backup=none --no-fuzzy-matching --no-wrap "$po" po/mabel.pot
        echo "merged $po"
    else
        echo "msgmerge not found (package gettext): $po was not updated" >&2
    fi
done
