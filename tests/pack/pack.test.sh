#!/usr/bin/env bash
# Checks the contents of the extension zip made by tools/pack.sh. Usage: tests/pack/pack.test.sh [zip]
set -uo pipefail
cd "$(dirname "$0")/../.."
ZIP="${1:-dist/mabel@pedroborraz.github.io.shell-extension.zip}"
[ -f "$ZIP" ] || { echo "not ok - zip not found: $ZIP"; exit 1; }
LIST="$(unzip -Z1 "$ZIP")"
META="$(unzip -p "$ZIP" metadata.json)"
fail=0
check() { # check <description> <command...>
    local desc="$1"; shift
    if "$@" >/dev/null 2>&1; then echo "ok   $desc"; else echo "FAIL $desc"; fail=1; fi
}
has() { grep -qxF "$1" <<<"$LIST"; }
for f in metadata.json extension.js prefs.js stylesheet.css renderer/main.js renderer/snapshot.js renderer/ascii.frag renderer/ascii-bloom.frag po/pt_BR.po \
         schemas/org.gnome.shell.extensions.mabel.gschema.xml; do
    check "has $f" has "$f"
done
check "no sources, maps, tests or build files" \
    bash -c '! grep -qE "\.ts$|\.map$|^tests?/|tsconfig|package(-lock)?\.json|frame-probe|probe/" <<<"$1"' _ "$LIST"
check "uuid" jq -e '.uuid == "mabel@pedroborraz.github.io"' <<<"$META"
check "url" jq -e '.url == "https://github.com/pedroborraz/mabel"' <<<"$META"
check "shell-version" jq -e '."shell-version" == ["51"]' <<<"$META"
check "version-name 1.3" jq -e '."version-name" | test("^1\\.3( dev [0-9a-f]{7})?$")' <<<"$META"
check "no version / session-modes" jq -e 'has("version") or has("session-modes") | not' <<<"$META"
[ "$fail" = 0 ] && echo "pack: ok" || echo "pack: FAILED"
exit "$fail"
