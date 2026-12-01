#!/usr/bin/env bash
# CPU e GPU do renderizador da Mabel que está rodando na sessão (só lê /proc e /sys; não altera nada).
# Uso: tools/renderer-cpu.sh [segundos=5]
# Imprime: pid, CPU em % de UM núcleo (100 = um núcleo cheio) e a média de gpu_busy_percent.
# Antes de medir: confira se nenhuma janela cobre o monitor (a política pausa o vídeo e o número vira 0%):
#   journalctl --user --since -3min | grep 'direct scanout' | tail -1   # "allowed" = há janela cobrindo.
set -euo pipefail
N="${1:-5}"
PID="$(pgrep -f '^gjs -m .*mabel@pedroborraz.github.io/renderer/main.js' | head -1 || true)"
[ -n "$PID" ] || { echo "renderer-cpu: nenhum renderizador da Mabel rodando" >&2; exit 1; }
HZ="$(getconf CLK_TCK)"
ticks() { awk '{print $14+$15}' "/proc/$PID/stat"; }
a="$(ticks)"; gpu=0; n=0
for _ in $(seq "$N"); do
    sleep 1
    for f in /sys/class/drm/card*/device/gpu_busy_percent; do
        [ -r "$f" ] && { gpu=$((gpu + $(cat "$f"))); n=$((n + 1)); }
    done
done
b="$(ticks)"
echo "pid=$PID cpu=$(( (b - a) * 100 / HZ / N ))% gpu_media=$([ "$n" -gt 0 ] && echo $((gpu / n)) || echo n/d)%"
