#!/usr/bin/env bash
# Abre um gnome-shell aninhado (--devkit) ISOLADO da sessão real, com a Mabel instalada e o vídeo
# configurado. Abre uma janela na sua tela.
# Uso: [MABEL_DEVKIT_MONITORS=N] tools/devkit.sh <video>
# MABEL_DEVKIT_MONITORS=N (1-4) abre com N monitores (os extras em 1280x1024); o menu do devkit
# (Monitors → Add monitor) acrescenta mais com a sessão rodando.
# Isolamento: dconf, extensões e cache próprios em .sandbox/devkit/. XDG_RUNTIME_DIR continua o
# real (o devkit precisa dele para alcançar o compositor do host); o socket privado da Mabel fica
# em $XDG_RUNTIME_DIR/mabel/ e é removido no disable().
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$PWD"
UUID="mabel@pedroborraz.github.io"
SB="$ROOT/.sandbox/devkit"
LOG="$SB/shell.log"

[ $# -eq 1 ] || { echo "uso: tools/devkit.sh <video>" >&2; exit 2; }
[ -f "$1" ] || { echo "devkit: vídeo não encontrado: $1" >&2; exit 2; }
if pgrep -f '^gnome-shell --devkit' >/dev/null; then
    echo "devkit: já existe um 'gnome-shell --devkit' rodando; encerre-o antes" >&2
    exit 1
fi
VIDEO="$(realpath "$1")"
URI="$(gjs -c 'print(imports.gi.GLib.filename_to_uri(ARGV[0], null))' "$VIDEO")"

tools/dev.sh npm run build

rm -rf "$SB"
mkdir -p "$SB"/{config,cache,runtime,data/gnome-shell/extensions}
chmod 700 "$SB/runtime"
cp -r "build/$UUID" "$SB/data/gnome-shell/extensions/$UUID"

echo "devkit: vídeo $URI"
echo "devkit: log em $LOG"

SESSION_PID=""
cleanup() {
    trap '' INT TERM
    if [ -n "$SESSION_PID" ]; then
        # The session runs in its own session/process group (setsid): kill the whole group.
        pkill -TERM -s "$SESSION_PID" 2>/dev/null || true
        sleep 1
        pkill -KILL -s "$SESSION_PID" 2>/dev/null || true
        sleep 0.3
        if pgrep -f "^gjs .*renderer/main\.js --control " >/dev/null; then
            echo "devkit: AVISO: ainda há um renderizador 'renderer/main.js --control' rodando" >&2
        fi
    fi
    echo "devkit: terminou (log em .sandbox/devkit/shell.log)"
}
trap cleanup EXIT
MONITORS="${MABEL_DEVKIT_MONITORS:-1}"
[[ "$MONITORS" =~ ^[1-4]$ ]] || { echo "devkit: MABEL_DEVKIT_MONITORS deve ser de 1 a 4" >&2; exit 2; }
DEVKIT_ARGS=""
for ((i = 1; i < MONITORS; i++)); do DEVKIT_ARGS+="${DEVKIT_ARGS:+ }--add-monitor=1280x1024"; done
trap 'exit 130' INT
trap 'exit 143' TERM

# The variables go BEFORE dbus-run-session so the new bus's dconf-service also writes inside
# .sandbox/devkit/.
setsid env \
    XDG_CONFIG_HOME="$SB/config" XDG_DATA_HOME="$SB/data" XDG_CACHE_HOME="$SB/cache" \
    MABEL_URI="$URI" DEVKIT_ARGS="$DEVKIT_ARGS" \
    dbus-run-session -- bash -c '
        gsettings set org.gnome.shell disable-user-extensions false
        gsettings set org.gnome.shell enabled-extensions "['"'$UUID'"']"
        gsettings --schemadir "$XDG_DATA_HOME/gnome-shell/extensions/'"$UUID"'/schemas" \
            set org.gnome.shell.extensions.mabel video-uri "$MABEL_URI"
        if [ -n "$DEVKIT_ARGS" ]; then
            exec gnome-shell --devkit --devkit-args="$DEVKIT_ARGS"
        fi
        exec gnome-shell --devkit
    ' > >(tee "$LOG") 2>&1 &
SESSION_PID=$!

# Return status is irrelevant: the cleanup trap reports the outcome.
wait "$SESSION_PID" || true
