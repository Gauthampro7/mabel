#!/usr/bin/env bash
# Abre as preferências da Mabel DENTRO do devkit isolado que já está rodando (tools/devkit.sh).
# Lê o barramento D-Bus e os XDG_* do próprio `gnome-shell --devkit` em /proc/<pid>/environ, então o
# `gnome-extensions prefs` fala com o dconf do sandbox e nunca com a sessão real. Abre uma janela na tela.
# Uso: tools/devkit-prefs.sh
set -euo pipefail
UUID="mabel@pedroborraz.github.io"

pid="$(pgrep -f '^gnome-shell --devkit' | head -n1 || true)"
if [ -z "$pid" ]; then
    echo "devkit-prefs: nenhum 'gnome-shell --devkit' rodando; abra antes com tools/devkit.sh <video>" >&2
    exit 1
fi

envvar() { tr '\0' '\n' < "/proc/$pid/environ" | sed -n "s/^$1=//p" | head -n1; }
bus="$(envvar DBUS_SESSION_BUS_ADDRESS)"
config="$(envvar XDG_CONFIG_HOME)"
data="$(envvar XDG_DATA_HOME)"
cache="$(envvar XDG_CACHE_HOME)"

# Recusa se o devkit não estiver isolado (sem os XDG_* do .sandbox): o comando alcançaria a sessão real.
for v in "$bus" "$config" "$data" "$cache"; do
    [ -n "$v" ] || { echo "devkit-prefs: ambiente do devkit incompleto em /proc/$pid/environ" >&2; exit 1; }
done
case "$config" in
    */.sandbox/*) ;;
    *) echo "devkit-prefs: XDG_CONFIG_HOME do devkit não está em .sandbox/ ($config); recusando" >&2; exit 1 ;;
esac

env DBUS_SESSION_BUS_ADDRESS="$bus" XDG_CONFIG_HOME="$config" XDG_DATA_HOME="$data" XDG_CACHE_HOME="$cache" \
    gnome-extensions prefs "$UUID"
echo "devkit-prefs: preferências abertas no devkit (pid $pid); erros em .sandbox/devkit/shell.log"
