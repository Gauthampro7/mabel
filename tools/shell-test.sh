#!/usr/bin/env bash
# Integration test: Mabel + a probe extension inside an isolated HEADLESS nested gnome-shell.
# Exit 0 only if every probe scenario passed (DONE pass=$SCENARIOS fail=0), Mabel's focus safeguard never
# fired and no JS error/Gjs critical was logged. Nothing touches the real session.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"
SB="$ROOT/.sandbox/shell-test"
UUID="mabel@pedroborraz.github.io"
PROBE="mabel-probe@mabel.test"
LOG="$SB/shell.log"
TIMEOUT="${MABEL_SHELL_TEST_TIMEOUT:-180}"
SCENARIOS=48 # number of scenarios in tests/shell/probe/extension.ts
SCENARIOS_MULTI=10 # number of multi-* scenarios (MABEL_SHELL_TEST_MONITORS=2)
# MABEL_SHELL_TEST_MONITORS=2: two virtual monitors of different sizes and only the multi-monitor scenarios.
MONITORS="${MABEL_SHELL_TEST_MONITORS:-1}"
case "$MONITORS" in
    1) VIRTUAL_MONITORS="--virtual-monitor 1920x1080" ;;
    2) VIRTUAL_MONITORS="--virtual-monitor 1920x1080 --virtual-monitor 1280x1024"; SCENARIOS=$SCENARIOS_MULTI ;;
    *) echo "shell-test: MABEL_SHELL_TEST_MONITORS must be 1 or 2" >&2; exit 2 ;;
esac
PIDFILE="$ROOT/.sandbox/shell-test.pid"

# The nested session mounts gvfs/document-portal FUSE filesystems inside its runtime dir.
unmount_fuse() {
    local m
    for m in gvfs doc; do
        if grep -qs " $SB/runtime/$m " /proc/mounts; then
            fusermount3 -u -z "$SB/runtime/$m" 2>/dev/null || true
        fi
    done
}

# A previous run killed with SIGKILL could not tear down its nested shell. Kill that session only
# if its leader still runs with this sandbox's runtime dir.
if [ -f "$PIDFILE" ]; then
    old="$(cat "$PIDFILE")"
    if [[ "$old" =~ ^[0-9]+$ ]] && tr '\0' '\n' < "/proc/$old/environ" 2>/dev/null \
            | grep -qxF "XDG_RUNTIME_DIR=$SB/runtime"; then
        echo "shell-test: killing orphaned nested shell session $old"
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
cp build/test/tests/shell/probe/extension.js tests/shell/probe/metadata.json "$PD/"
cp build/test/tests/fixtures/test-window.js "$PD/"

CLIP="$SB/vídeos de teste/clip.webm"
gst-launch-1.0 -q videotestsrc num-buffers=150 ! video/x-raw,width=1920,height=1080,framerate=30/1 \
    ! vp8enc ! webmmux ! filesink location="$CLIP"
# mp4 with 4 s of H.264 video and 1 s of silent Opus audio (the headless Shell has no audio server). The audio is
# shorter than the video on purpose: qtdemux then sends the audio EOS long before the end (scenario sound-on-near-end;
# a webm clip does not reproduce that bug). Needs x264enc (gstreamer1-plugins-ugly), opusenc and mp4mux.
AUDIO_CLIP="$SB/vídeos de teste/clip-short-audio.mp4"
gst-launch-1.0 -q mp4mux name=mux ! filesink location="$AUDIO_CLIP" \
    videotestsrc num-buffers=120 ! video/x-raw,width=64,height=64,framerate=30/1 ! x264enc ! mux. \
    audiotestsrc num-buffers=47 wave=silence ! audio/x-raw,rate=48000,channels=2 ! audioconvert ! opusenc ! mux.
AUDIO_URI="$(python3 -I -c 'import pathlib,sys; print(pathlib.Path(sys.argv[1]).as_uri())' "$AUDIO_CLIP")"
URI="$(python3 -I -c 'import pathlib,sys; print(pathlib.Path(sys.argv[1]).as_uri())' "$CLIP")"
# A solid red clip: the multi-monitor probe tells monitors apart by colour in a screenshot of the spanned still frame.
RED_CLIP="$SB/vídeos de teste/red.webm"
gst-launch-1.0 -q videotestsrc num-buffers=60 pattern=red ! video/x-raw,width=320,height=240,framerate=30/1 \
    ! vp8enc ! webmmux ! filesink location="$RED_CLIP"
RED_URI="$(python3 -I -c 'import pathlib,sys; print(pathlib.Path(sys.argv[1]).as_uri())' "$RED_CLIP")"

cleanup() {
    # The nested shell runs in its own session/process group (setsid): kill the whole group.
    if [ -n "${SHELL_PID:-}" ]; then
        pkill -KILL -s "$SHELL_PID" 2>/dev/null || true
        kill -KILL -- "-$SHELL_PID" 2>/dev/null || true
    fi
    sleep 0.5
    unmount_fuse
    pkill -KILL -f "$SB/data/gnome-shell/extensions/$UUID/renderer/main.js" 2>/dev/null || true
}
trap cleanup EXIT

: > "$LOG"
# Variables go BEFORE dbus-run-session so dconf also writes inside the sandbox.
setsid env -u WAYLAND_DISPLAY -u DISPLAY \
    XDG_CONFIG_HOME="$SB/config" XDG_DATA_HOME="$SB/data" XDG_CACHE_HOME="$SB/cache" \
    XDG_RUNTIME_DIR="$SB/runtime" MABEL_TEST_URI="$URI" MABEL_TEST_URI_AUDIO="$AUDIO_URI" MABEL_TEST_URI_RED="$RED_URI" \
    MABEL_SHELL_TEST_MONITORS="$MONITORS" VIRTUAL_MONITORS="$VIRTUAL_MONITORS" \
    dbus-run-session -- bash -c '
        gsettings set org.gnome.shell disable-user-extensions false
        gsettings set org.gnome.shell enabled-extensions "['"'$UUID'"','"'$PROBE'"']"
        gsettings --schemadir "$XDG_DATA_HOME/gnome-shell/extensions/'"$UUID"'/schemas" \
            set org.gnome.shell.extensions.mabel video-uri "$MABEL_TEST_URI"
        gsettings --schemadir "$XDG_DATA_HOME/gnome-shell/extensions/'"$UUID"'/schemas" \
            set org.gnome.shell.extensions.mabel pause-on-battery false
        # The power profile comes from the REAL system bus: a host in power-saver would pause every scenario.
        gsettings --schemadir "$XDG_DATA_HOME/gnome-shell/extensions/'"$UUID"'/schemas" \
            set org.gnome.shell.extensions.mabel pause-on-power-saver false
        # Pin the interface language: the host locale must not decide which labels the probe sees.
        gsettings --schemadir "$XDG_DATA_HOME/gnome-shell/extensions/'"$UUID"'/schemas" \
            set org.gnome.shell.extensions.mabel language en
        gsettings set org.gnome.desktop.background picture-uri "file:///mabel-test/user-light.png"
        gsettings set org.gnome.desktop.background picture-options centered
        exec gnome-shell --headless --wayland --no-x11 $VIRTUAL_MONITORS
    ' >"$LOG" 2>&1 &
SHELL_PID=$!
echo "$SHELL_PID" > "$PIDFILE"

start=$SECONDS
result=timeout
while (( SECONDS - start < TIMEOUT )); do
    if grep -q '\[mabel-probe\] DONE' "$LOG"; then result=done; break; fi
    kill -0 "$SHELL_PID" 2>/dev/null || { result=died; break; }
    sleep 1
done
cleanup
{ wait "$SHELL_PID"; } 2>/dev/null || true
rm -f "$PIDFILE"

grep -E '\[mabel-probe\]|\[mabel\]|\[mabel-renderer\]|JS ERROR|Gjs-CRITICAL|Gjs-WARNING' "$LOG" || true
echo "shell-test: $result"
ok=1
if ! grep -qE "\[mabel-probe\] DONE pass=$SCENARIOS fail=0" "$LOG"; then
    echo "shell-test: FAIL: expected [mabel-probe] DONE pass=$SCENARIOS fail=0"; ok=0
fi
# Compat's focus safeguard restores focus synchronously, possibly before the probe can see it.
# Its info line "got the fallback focus" (Mutter focusing the DESKTOP window when no other window
# can take it) is expected; this warning means the renderer took focus from a real window.
if grep -q 'renderer window received focus' "$LOG"; then
    echo "shell-test: FAIL: the renderer window received focus (compat safeguard fired)"; ok=0
fi
if grep -qE 'JS ERROR|Gjs-CRITICAL' "$LOG"; then
    echo "shell-test: FAIL: JS ERROR or Gjs-CRITICAL in the log"; ok=0
fi
[ "$ok" = 1 ] && exit 0
exit 1
