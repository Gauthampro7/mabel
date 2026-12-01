#!/usr/bin/env bash
# Rehearsal of the criterion-1 frame probe (tests/frame-probe) inside an isolated HEADLESS nested
# gnome-shell. It checks the mechanics only: headless numbers (no KMS, no real vblank) say nothing
# about criterion 1. Nothing touches the real session.
# Exit 0 only if: DONE, no ABORT/JS ERROR/Gjs-CRITICAL, every scenario (overview, calendar,
# quick-settings) has intervals>0 on both sides, "SKIP vitals" appears and `overview base` latePct <= 5.
# FRAME_PROBE_REHEARSAL_NO_MABEL=1 enables only the probe (Mabel off at the trigger): the run's path with
# Mabel initially off (expects the same checks as a normal run).
# Abort modes (each expects ABORT, a restore line, DONE and exit 1):
#   FRAME_PROBE_REHEARSAL_OPEN_WINDOW=1   opens an ordinary window ~5 s after the trigger
#   FRAME_PROBE_REHEARSAL_WINDOW_BEFORE=1 opens it before the trigger (precondition abort)
#   FRAME_PROBE_REHEARSAL_EMPTY_URI=1     leaves Mabel's video-uri empty (precondition abort)
#   FRAME_PROBE_REHEARSAL_REAL_DISABLE=1  runs `gnome-extensions disable` on the probe ~20 s after the
#                                         trigger (expects RESTORE-REQUESTED mabel=on, ABORT probe disabled,
#                                         DONE, and no probe line after DONE)
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"
SB="$ROOT/.sandbox/frame-probe-rehearsal"
UUID="mabel@pedroborraz.github.io"
PROBE="mabel-frame-probe@mabel.test"
LOG="$SB/shell.log"
TIMEOUT="${FRAME_PROBE_REHEARSAL_TIMEOUT:-600}"
PIDFILE="$ROOT/.sandbox/frame-probe-rehearsal.pid"
TAG='\[mabel-frame-probe\]'
OPEN_WINDOW="${FRAME_PROBE_REHEARSAL_OPEN_WINDOW:-0}"
NO_MABEL="${FRAME_PROBE_REHEARSAL_NO_MABEL:-0}"
WINDOW_BEFORE="${FRAME_PROBE_REHEARSAL_WINDOW_BEFORE:-0}"
EMPTY_URI="${FRAME_PROBE_REHEARSAL_EMPTY_URI:-0}"
REAL_DISABLE="${FRAME_PROBE_REHEARSAL_REAL_DISABLE:-0}"
ABORT_MODE=0
if [ "$OPEN_WINDOW" = 1 ] || [ "$WINDOW_BEFORE" = 1 ] || [ "$EMPTY_URI" = 1 ] || [ "$REAL_DISABLE" = 1 ]; then ABORT_MODE=1; fi

unmount_fuse() {
    local m
    for m in gvfs doc; do
        if grep -qs " $SB/runtime/$m " /proc/mounts; then
            fusermount3 -u -z "$SB/runtime/$m" 2>/dev/null || true
        fi
    done
}

if [ -f "$PIDFILE" ]; then
    old="$(cat "$PIDFILE")"
    if [[ "$old" =~ ^[0-9]+$ ]] && tr '\0' '\n' < "/proc/$old/environ" 2>/dev/null \
            | grep -qxF "XDG_RUNTIME_DIR=$SB/runtime"; then
        echo "frame-probe-rehearsal: killing orphaned nested shell session $old"
        pkill -KILL -s "$old" 2>/dev/null || true
        sleep 0.5
    fi
    rm -f "$PIDFILE"
fi

tools/dev.sh npm run build
rm -rf build/test
tools/dev.sh npm run build:test

unmount_fuse
rm -rf "$SB"
mkdir -p "$SB"/{config,cache,data/gnome-shell/extensions,runtime,"vídeos de teste"}
chmod 700 "$SB/runtime"
cp -r "build/$UUID" "$SB/data/gnome-shell/extensions/$UUID"
PD="$SB/data/gnome-shell/extensions/$PROBE"
mkdir -p "$PD"
cp build/test/tests/frame-probe/extension.js build/test/tests/frame-probe/stats.js \
    tests/frame-probe/metadata.json "$PD/"

# 1920x1080 @ 60 fps, 10 s.
CLIP="$SB/vídeos de teste/clip.webm"
gst-launch-1.0 -q videotestsrc num-buffers=600 ! video/x-raw,width=1920,height=1080,framerate=60/1 \
    ! vp8enc ! webmmux ! filesink location="$CLIP"
URI="$(python3 -I -c 'import pathlib,sys; print(pathlib.Path(sys.argv[1]).as_uri())' "$CLIP")"

cleanup() {
    [ -n "${WIN_PID:-}" ] && kill -KILL "$WIN_PID" 2>/dev/null || true
    if [ -n "${SHELL_PID:-}" ]; then
        pkill -KILL -s "$SHELL_PID" 2>/dev/null || true
        kill -KILL -- "-$SHELL_PID" 2>/dev/null || true
    fi
    sleep 0.5
    unmount_fuse
    pkill -KILL -f "$SB/data/gnome-shell/extensions/$UUID/renderer/main.js" 2>/dev/null || true
}
trap cleanup EXIT

if [ "$NO_MABEL" = 1 ]; then ENABLED="['$PROBE']"; else ENABLED="['$UUID','$PROBE']"; fi
: > "$LOG"
setsid env -u WAYLAND_DISPLAY -u DISPLAY \
    XDG_CONFIG_HOME="$SB/config" XDG_DATA_HOME="$SB/data" XDG_CACHE_HOME="$SB/cache" \
    XDG_RUNTIME_DIR="$SB/runtime" MABEL_TEST_URI="$URI" MABEL_FRAME_PROBE_REHEARSAL=1 \
    dbus-run-session -- bash -c '
        gsettings set org.gnome.shell disable-user-extensions false
        gsettings set org.gnome.shell enabled-extensions "'"$ENABLED"'"
        if [ "'"$EMPTY_URI"'" != 1 ]; then
            gsettings --schemadir "$XDG_DATA_HOME/gnome-shell/extensions/'"$UUID"'/schemas" \
                set org.gnome.shell.extensions.mabel video-uri "$MABEL_TEST_URI"
        fi
        exec gnome-shell --headless --wayland --no-x11 --virtual-monitor 1920x1080
    ' >"$LOG" 2>&1 &
SHELL_PID=$!
echo "$SHELL_PID" > "$PIDFILE"

open_window() {
    local sock
    sock="$(cd "$SB/runtime" && ls -d wayland-* 2>/dev/null | grep -v '\.lock$' | head -1)"
    env XDG_RUNTIME_DIR="$SB/runtime" WAYLAND_DISPLAY="$sock" DBUS_SESSION_BUS_ADDRESS=disabled: \
        gjs -m build/test/tests/fixtures/test-window.js >/dev/null 2>&1 &
    WIN_PID=$!
}
# Runs a command inside the nested session (same bus and env as the nested shell).
nested_env() {
    local sock bus
    sock="$(cd "$SB/runtime" && ls -d wayland-* 2>/dev/null | grep -v '\.lock$' | head -1)"
    bus="$(tr '\0' '\n' < "/proc/$(pgrep -s "$SHELL_PID" -x gnome-shell | head -1)/environ" \
        | sed -n 's/^DBUS_SESSION_BUS_ADDRESS=//p')"
    env XDG_CONFIG_HOME="$SB/config" XDG_DATA_HOME="$SB/data" XDG_CACHE_HOME="$SB/cache" \
        XDG_RUNTIME_DIR="$SB/runtime" WAYLAND_DISPLAY="$sock" DBUS_SESSION_BUS_ADDRESS="$bus" "$@"
}
has() { grep -qE "$1" "$LOG"; }
start=$SECONDS
result=timeout
triggered=0
while (( SECONDS - start < TIMEOUT )); do
    if has "$TAG DONE"; then result=done; break; fi
    kill -0 "$SHELL_PID" 2>/dev/null || { result=died; break; }
    # The rehearsal hook of the probe opens the calendar once; wait for its FIRST-CALENDAR line.
    if (( triggered == 0 )) && has "$TAG FIRST-CALENDAR"; then
        if [ "$WINDOW_BEFORE" = 1 ]; then open_window; sleep 4; fi
        mkdir -p "$SB/runtime/mabel-frame-probe"
        : > "$SB/runtime/mabel-frame-probe/run"
        triggered=1
        trig_at=$SECONDS
    fi
    if [ "$OPEN_WINDOW" = 1 ] && (( triggered == 1 )) && (( SECONDS - trig_at >= 5 )); then
        triggered=2
        open_window
    fi
    if [ "$REAL_DISABLE" = 1 ] && (( triggered == 1 )) && (( SECONDS - trig_at >= 20 )); then
        triggered=2
        nested_env gnome-extensions disable "$PROBE" >/dev/null 2>&1 || echo "frame-probe-rehearsal: gnome-extensions disable failed"
    fi
    sleep 1
done
cleanup
{ wait "$SHELL_PID"; } 2>/dev/null || true
rm -f "$PIDFILE"

grep -E "$TAG|\[mabel\]|\[mabel-renderer\]|JS ERROR|Gjs-CRITICAL|Gjs-WARNING" "$LOG" || true
echo "frame-probe-rehearsal: $result"
ok=1
has "$TAG DONE" || { echo "frame-probe-rehearsal: FAIL: no DONE"; ok=0; }
if has "$TAG ABORT"; then
    echo "frame-probe-rehearsal: FAIL: $(grep -E "$TAG ABORT" "$LOG" | head -1)"; ok=0
fi
if grep -qE 'JS ERROR|Gjs-CRITICAL' "$LOG"; then
    echo "frame-probe-rehearsal: FAIL: JS ERROR or Gjs-CRITICAL in the log"; ok=0
fi
if [ "$ABORT_MODE" = 1 ]; then
    # Whatever the abort, Mabel must be back to its initial state (on in the rehearsal).
    if [ "$REAL_DISABLE" = 1 ]; then
        has "$TAG RESTORE-REQUESTED mabel=on" || { echo "frame-probe-rehearsal: FAIL: no 'RESTORE-REQUESTED mabel=on'"; ok=0; }
        # Nothing of the probe may be logged after DONE.
        if awk '/\[mabel-frame-probe\] DONE/ {d=1; next} d && /\[mabel-frame-probe\]/ {bad=1} END{exit !bad}' "$LOG"; then
            echo "frame-probe-rehearsal: FAIL: probe line after DONE"; ok=0
        fi
    else
        has "$TAG RESTORE mabel=on \(was on\)" || { echo "frame-probe-rehearsal: FAIL: no 'RESTORE mabel=on (was on)'"; ok=0; }
    fi
    if [ "$REAL_DISABLE" = 1 ]; then want='ABORT probe disabled'
    elif [ "$EMPTY_URI" = 1 ]; then want='ABORT video-uri is empty'
    elif [ "$WINDOW_BEFORE" = 1 ]; then want='ABORT active workspace is not empty'
    else want='ABORT normal window appeared'; fi
    has "$TAG $want" || { echo "frame-probe-rehearsal: FAIL: expected $want"; ok=0; }
else
    for s in overview calendar quick-settings; do
        for c in base mabel; do
            n="$(grep -oE "$TAG $s $c intervals=[0-9]+" "$LOG" | head -1 | grep -oE '[0-9]+$' || true)"
            if [ -z "$n" ] || [ "$n" -le 0 ]; then
                echo "frame-probe-rehearsal: FAIL: $s $c has no intervals"; ok=0
            fi
        done
    done
    has "$TAG SKIP vitals" || { echo "frame-probe-rehearsal: FAIL: no SKIP vitals line"; ok=0; }
    pct="$(grep -oE "$TAG overview base .*latePct=[0-9.]+" "$LOG" | head -1 | grep -oE '[0-9.]+$' || true)"
    if [ -z "$pct" ] || ! awk -v p="$pct" 'BEGIN{exit !(p <= 5)}'; then
        echo "frame-probe-rehearsal: FAIL: overview base latePct=${pct:-missing} > 5 (window swallows idleness?)"; ok=0
    fi
fi
[ "$ok" = 1 ] && exit 0
exit 1
