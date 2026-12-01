#!/usr/bin/env bash
# Criterion-1 frame probe on the REAL session (tests/frame-probe). Usage:
#   tools/frame-probe.sh install <video>   build, copy Mabel + probe to ~/.local/share/gnome-shell/extensions,
#                                          set Mabel's video-uri, save the previous state. Enables nothing.
#   tools/frame-probe.sh run               trigger the probe and wait for its verdict (~4-5 min)
#   tools/frame-probe.sh clean             disable both, restore the saved state, remove everything
# Flow: install -> new login -> gnome-extensions enable mabel-frame-probe@mabel.test -> (optional) open the
# calendar once by hand (FIRST-CALENDAR) -> go to an EMPTY workspace -> run -> clean.
# `run` is ~4-5 min hands-off after a visible countdown (FRAME_PROBE_COUNTDOWN seconds, default 15). The screen
# may lock at idle-delay (300 s here): turn on Do Not Disturb and keep the session from idling (or temporarily
# raise idle-delay yourself; this script does not touch it).
# `run` needs a new login after `install` (the Shell only loads new extension code at login) and the
# probe enabled. During `run` do not touch the machine or Mabel; the active workspace must be empty.
# FRAME_PROBE_DRY_RUN=1 prints the commands that touch the real session instead of running them.
# Exit of `run`: 0 CRITERION-1 PASS, 1 FAIL/ABORT, 2 timeout.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"
MABEL="mabel@pedroborraz.github.io"
PROBE="mabel-frame-probe@mabel.test"
EXT_DIR="$HOME/.local/share/gnome-shell/extensions"
STATE="$ROOT/.sandbox/frame-probe-state.txt"
TAG='\[mabel-frame-probe\]'
RUN_TIMEOUT="${FRAME_PROBE_TIMEOUT:-900}"
DRY="${FRAME_PROBE_DRY_RUN:-0}"

# Runs a command that touches the real session (or only prints it, in dry-run).
sess() {
    if [ "$DRY" = 1 ]; then printf 'DRY-RUN:'; printf ' %q' "$@"; printf '\n'; return 0; fi
    "$@"
}
msettings() { local op="$1"; shift; gsettings --schemadir "$EXT_DIR/$MABEL/schemas" "$op" org.gnome.shell.extensions.mabel "$@"; }

# 1 if the dconf key has a user value (not just the schema default), else 0.
# Prints 1/0 (user value or default). `set -e` does not reach inside command substitutions, so every failure
# is explicit: the function returns 1 and each call site must check it.
dconf_user() { local v; v="$(dconf read "$1")" || return 1; if [ -n "$v" ]; then echo 1; else echo 0; fi; }
DC_ENABLED=/org/gnome/shell/enabled-extensions
DC_DISABLED=/org/gnome/shell/disabled-extensions
DC_VIDEO=/org/gnome/shell/extensions/mabel/video-uri

cmd_install() {
    [ $# -ge 1 ] || { echo "uso: tools/frame-probe.sh install <video>" >&2; exit 64; }
    local video="$1" uri
    [ -f "$video" ] || { echo "frame-probe: video not found: $video" >&2; exit 1; }
    video="$(realpath "$video")"
    uri="$(python3 -I -c 'import pathlib,sys; print(pathlib.Path(sys.argv[1]).as_uri())' "$video")"
    if [ -e "$STATE" ] || [ -e "$EXT_DIR/$PROBE" ] || [ -e "$EXT_DIR/$MABEL" ]; then
        echo "frame-probe: already installed (state or extension folders exist); run 'clean' first" >&2
        exit 1
    fi
    if [ "$DRY" != 1 ] && gsettings get org.gnome.shell enabled-extensions | grep -qF -e "'$MABEL'" -e "'$PROBE'"; then
        echo "frame-probe: $MABEL or $PROBE is already in enabled-extensions; the Shell would activate the" >&2
        echo "frame-probe: copied folders at the next login. Disable it first (gnome-extensions disable ...)." >&2
        exit 1
    fi
    command -v dconf >/dev/null || { echo "frame-probe: dconf not found; cannot record the previous state" >&2; exit 1; }
    tools/dev.sh npm run build
    rm -rf build/test
    tools/dev.sh npm run build:test
    # Previous state, verbatim (GVariant text), for `clean`. Gathered before anything is copied or written; any
    # failing read aborts here. video-uri is read through the repository's own schema (same dconf key).
    local en en_u dis dis_u vu vu_u fail="frame-probe: cannot read the previous state; nothing was installed"
    en="$(gsettings get org.gnome.shell enabled-extensions)" && en_u="$(dconf_user "$DC_ENABLED")" \
        && dis="$(gsettings get org.gnome.shell disabled-extensions)" && dis_u="$(dconf_user "$DC_DISABLED")" \
        && vu="$(gsettings --schemadir "$ROOT/build/$MABEL/schemas" get org.gnome.shell.extensions.mabel video-uri)" \
        && vu_u="$(dconf_user "$DC_VIDEO")" || { echo "$fail" >&2; exit 1; }
    if [ -z "$en" ] || [ -z "$dis" ] || [ -z "$vu" ]; then echo "$fail (empty value)" >&2; exit 1; fi
    mkdir -p "$ROOT/.sandbox"
    sess mkdir -p "$EXT_DIR"
    sess cp -r "build/$MABEL" "$EXT_DIR/$MABEL"
    sess mkdir -p "$EXT_DIR/$PROBE"
    sess cp build/test/tests/frame-probe/extension.js build/test/tests/frame-probe/stats.js \
        tests/frame-probe/metadata.json "$EXT_DIR/$PROBE/"
    if [ "$DRY" = 1 ]; then
        echo "DRY-RUN: save enabled-extensions, disabled-extensions and video-uri to $STATE"
    else
        printf 'enabled=%s\nenabled-user=%s\ndisabled=%s\ndisabled-user=%s\nvideo-uri=%s\nvideo-uri-user=%s\n' \
            "$en" "$en_u" "$dis" "$dis_u" "$vu" "$vu_u" > "$STATE"
    fi
    sess gsettings --schemadir "$EXT_DIR/$MABEL/schemas" set org.gnome.shell.extensions.mabel video-uri "$uri"
    echo "frame-probe: installed with video $video"
    echo "frame-probe: log out and back in; then enable the probe with:"
    echo "    gnome-extensions enable $PROBE"
    echo "frame-probe: optionally open the calendar once by hand (FIRST-CALENDAR); then, on an EMPTY workspace, run: tools/frame-probe.sh run"
}

shell_start() {
    local pid
    pid="$(pgrep -o -u "$UID" -x gnome-shell || true)"
    [ -n "$pid" ] || { echo "frame-probe: no gnome-shell process" >&2; return 1; }
    date -d "$(LC_ALL=C ps -o lstart= -p "$pid")" '+%F %T'
}
probe_lines() { journalctl --user -o cat --since "$1" _COMM=gnome-shell 2>/dev/null | grep -E "$TAG" || true; }

countdown() {
    local n="${FRAME_PROBE_COUNTDOWN:-15}"
    while (( n > 0 )); do printf '\rframe-probe: starting in %2d s (go to an empty workspace; hands off after that) ' "$n"; sleep 1; n=$((n - 1)); done
    printf '\rframe-probe: starting now%60s\n' ''
}

cmd_run() {
    if [ "$DRY" = 1 ]; then
        echo "DRY-RUN: gnome-extensions list --active | grep -x $PROBE"
        echo "DRY-RUN: journalctl --user --since <gnome-shell start> | grep READY"
        countdown
        echo "DRY-RUN: touch \$XDG_RUNTIME_DIR/mabel-frame-probe/run; poll the journal for DONE (timeout ${RUN_TIMEOUT}s)"
        return 0
    fi
    local since t0 lines
    gnome-extensions list --active | grep -qxF "$PROBE" || {
        echo "frame-probe: probe is not ACTIVE. After a new login run: gnome-extensions enable $PROBE" >&2; exit 1; }
    since="$(shell_start)"
    probe_lines "$since" | grep -qE "$TAG READY" || {
        echo "frame-probe: no READY in the journal since $since (new login after install?)" >&2; exit 1; }
    echo "frame-probe: DO NOT touch the machine or Mabel for ~4-5 minutes. The active workspace must be empty."
    echo "frame-probe: (optional step already done?) the calendar opened once by hand before this gives FIRST-CALENDAR."
    countdown
    t0="$(date '+%F %T')"
    mkdir -p "$XDG_RUNTIME_DIR/mabel-frame-probe"
    : > "$XDG_RUNTIME_DIR/mabel-frame-probe/run"
    local start=$SECONDS result=timeout
    while (( SECONDS - start < RUN_TIMEOUT )); do
        lines="$(probe_lines "$t0")"
        if grep -qE "$TAG DONE" <<<"$lines"; then result=done; break; fi
        sleep 5
    done
    # The run's own lines (since t0), plus FIRST-CALENDAR from the shell start.
    lines="$(probe_lines "$t0")"
    { probe_lines "$since" | grep -E "$TAG FIRST-CALENDAR" || true; grep -vE "$TAG FIRST-CALENDAR" <<<"$lines" || true; } | sed 's/^.*\(\[mabel-frame-probe\]\)/\1/'
    if [ "$result" = timeout ]; then echo "frame-probe: TIMEOUT (no DONE in ${RUN_TIMEOUT}s)" >&2; exit 2; fi
    if grep -qE "$TAG trigger ignored" <<<"$lines"; then
        echo "frame-probe: FAIL: the trigger was ignored (a run was already in progress)" >&2; exit 1
    fi
    if ! grep -qE "$TAG (START|ABORT)" <<<"$lines"; then
        echo "frame-probe: FAIL: no START after the trigger; the verdict is not from this run" >&2; exit 1
    fi
    if grep -qE "$TAG RESTORE-MISMATCH" <<<"$lines"; then
        echo "frame-probe: ATTENTION: Mabel's live state differs from what was requested (RESTORE-MISMATCH)" >&2; exit 1
    fi
    # RESTORE-REQUESTED is the synchronous disable path: an abort, Mabel's state only requested.
    if grep -qE "$TAG (ABORT|RESTORE-REQUESTED)" <<<"$lines"; then
        echo "frame-probe: ABORTED (see ABORT above)" >&2; exit 1
    fi
    grep -qE "$TAG CRITERION-1 PASS" <<<"$lines" && exit 0
    exit 1
}

# Restores one key to its saved state: `set` when it had a user value, `reset` otherwise.
# $1 = prefix in the state file, $2 = gsettings schema, $3 = key, rest = extra gsettings args (schemadir).
restore_key() {
    local prefix="$1" schema="$2" key="$3" v user; shift 3
    v="$(sed -n "s/^$prefix=//p" "$STATE")"
    user="$(sed -n "s/^$prefix-user=//p" "$STATE")"
    if [ "$user" = 1 ]; then gsettings "$@" set "$schema" "$key" "$v"; else gsettings "$@" reset "$schema" "$key"; fi
}

cmd_clean() {
    local schemadir="$EXT_DIR/$MABEL/schemas" list u
    # Settings are written only when the state file exists (a second `clean` must not touch dconf: the Shell
    # keeps removed extensions in its map until logout and its disableExtension always appends to
    # disabled-extensions).
    if [ -f "$STATE" ]; then
        list="$(gnome-extensions list 2>/dev/null || true)"
        for u in "$PROBE" "$MABEL"; do
            if [ "$DRY" = 1 ] || grep -qxF "$u" <<<"$list"; then sess gnome-extensions disable "$u" || true; fi
        done
    fi
    if [ "$DRY" = 1 ] && [ -f "$STATE" ]; then
        echo "DRY-RUN: per key (enabled-extensions, disabled-extensions, video-uri), 'set' the saved value if it had a"
        echo "DRY-RUN: user value (dconf), else 'reset' it"
    elif [ "$DRY" = 1 ]; then
        echo "frame-probe: no state file; not touching any setting"
    elif [ -f "$STATE" ]; then
        # Both lists verbatim: enable/disableExtension rewrite and reorder them.
        restore_key enabled org.gnome.shell enabled-extensions
        restore_key disabled org.gnome.shell disabled-extensions
        if [ -d "$schemadir" ]; then
            restore_key video-uri org.gnome.shell.extensions.mabel video-uri --schemadir "$schemadir"
        else
            echo "frame-probe: Mabel's schema folder is gone; skipping video-uri"
        fi
    else
        echo "frame-probe: no state file; not touching any setting"
    fi
    sess rm -rf "$EXT_DIR/$PROBE" "$EXT_DIR/$MABEL"
    if [ "$DRY" != 1 ]; then
        # Mabel stops its renderer asynchronously: give it a few seconds.
        for _ in 1 2 3 4 5 6 7 8 9 10; do
            pgrep -u "$UID" -f "^gjs .*$MABEL/renderer/main\.js" >/dev/null || break
            sleep 1
        done
        # Renderer processes are identified by argv, never by substring. The state file stays until this succeeds.
        if pgrep -u "$UID" -f "^gjs .*$MABEL/renderer/main\.js" >/dev/null; then
            echo "frame-probe: a renderer process is still alive (state file kept):" >&2
            pgrep -u "$UID" -af "^gjs .*$MABEL/renderer/main\.js" >&2
            exit 1
        fi
    fi
    sess rm -f "$STATE"
    echo "frame-probe: clean. The removed extensions stay loaded in the Shell until the next logout."
}

case "${1:-}" in
    install) shift; cmd_install "$@" ;;
    run) cmd_run ;;
    clean) cmd_clean ;;
    *) echo "usage: $0 install [video] | run | clean" >&2; exit 64 ;;
esac
