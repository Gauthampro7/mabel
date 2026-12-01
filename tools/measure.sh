#!/usr/bin/env bash
# Mede CPU (renderizador da Mabel e gnome-shell aninhado), CPU por thread do renderizador,
# decodificador em uso, uso médio da GPU e o veredito do critério 2 (docs/architecture.md).
# Uso: tools/measure.sh [segundos=30]   (com tools/devkit.sh rodando)
#
# Gancho de teste: MEASURE_SELFTEST_PID=<pid> tools/measure.sh 2 pula a busca do shell/renderizador
# e mede esse PID diretamente (só para validar o parsing de /proc com um processo qualquer).
set -euo pipefail
cd "$(dirname "$0")/.."
SECS="${1:-30}"
[[ "$SECS" =~ ^[1-9][0-9]*$ ]] || { echo "uso: tools/measure.sh [segundos]" >&2; exit 2; }

# utime+stime: fields 14 and 15 of a stat file, i.e. 12 and 13 after the last ')' (comm may
# contain spaces and parentheses). Argument: path to a stat file.
stat_ticks() {
    local s
    s="$(cat "$1" 2>/dev/null)" || { echo 0; return; }
    s="${s##*) }"
    set -- $s
    echo $(( ${12} + ${13} ))
}
ticks() { stat_ticks "/proc/$1/stat"; }
# Process start time (field 22 of stat, i.e. 20 after the last ')'); detects PID reuse.
starttime() {
    local s
    s="$(cat "/proc/$1/stat" 2>/dev/null)" || { echo gone; return; }
    s="${s##*) }"
    set -- $s
    echo "${20}"
}

# One line per thread: "<tid>\t<ticks>\t<comm>".
thread_snapshot() {
    local d tid comm
    for d in /proc/"$1"/task/*; do
        tid="${d##*/}"
        comm="$(cat "$d/comm" 2>/dev/null)" || continue
        [ -r "$d/stat" ] || continue
        printf '%s\t%s\t%s\n' "$tid" "$(stat_ticks "$d/stat")" "$comm"
    done
}

# Args: start-snapshot end-snapshot hz seconds. Prints the top 8 threads present at both ends.
thread_report() {
    awk -F'\t' -v hz="$3" -v t="$4" '
        NR == FNR { t0[$1] = $2; next }
        ($1 in t0) { printf "%.1f\t%s\n", 100 * ($2 - t0[$1]) / hz / t, $3 }
    ' "$1" "$2" | sort -t$'\t' -k1,1 -rn | head -8 | awk -F'\t' '{ printf "  %5.1f%%  %s\n", $1, $2 }'
}

# Argument: PID. Heuristic (mapped libraries). Prints the decoder line and the render-node fd count.
decoder_check() {
    local maps hw=0 sw=0 fds=0 f
    maps="$(cat "/proc/$1/maps" 2>/dev/null || true)"
    grep -qE 'libgstva|libva\.so' <<<"$maps" && hw=1
    grep -qE 'gstlibav|avdec|openh264' <<<"$maps" && sw=1
    if [ "$hw" = 1 ]; then echo "Decodificação: hardware (VA-API)"
    elif [ "$sw" = 1 ]; then echo "Decodificação: software"
    else echo "Decodificação: desconhecida"; fi
    for f in /proc/"$1"/fd/*; do
        case "$(readlink "$f" 2>/dev/null || true)" in /dev/dri/renderD*) fds=$((fds + 1));; esac
    done
    echo "Descritores de /dev/dri/renderD*: $fds"
}

SHELL_PID=""
if [ -n "${MEASURE_SELFTEST_PID:-}" ]; then
    [[ "$MEASURE_SELFTEST_PID" =~ ^[0-9]+$ ]] || { echo "measure: MEASURE_SELFTEST_PID inválido" >&2; exit 2; }
    REN="$MEASURE_SELFTEST_PID"
    [ -d "/proc/$REN" ] || { echo "measure: PID de teste $REN não existe" >&2; exit 1; }
else
    SHELL_PID="$(pgrep -f '^gnome-shell --devkit' | head -1 || true)"
    if [ -z "$SHELL_PID" ]; then
        echo "measure: o gnome-shell --devkit não está rodando (inicie tools/devkit.sh antes)" >&2
        exit 1
    fi
    # Only the renderer that is a child of the nested shell counts.
    REN="$(pgrep -P "$SHELL_PID" -f '^gjs .*renderer/main\.js --control ' | head -1 || true)"
    if [ -z "$REN" ]; then
        echo "measure: o renderizador não está rodando dentro do devkit (PID $SHELL_PID)" >&2
        exit 1
    fi
fi
GPU="$(ls /sys/class/drm/card*/device/gpu_busy_percent 2>/dev/null | head -1 || true)"
echo "renderizador=$REN  shell-aninhado=${SHELL_PID:-n/d}  gpu=${GPU:-n/d}  amostras=${SECS}s"

HZ="$(getconf CLK_TCK)"
T0="$(mktemp)"; T1="$(mktemp)"
trap 'rm -f "$T0" "$T1"' EXIT
# Thread snapshots sit right next to the totals. Per-thread numbers only cover threads alive at
# both ends (threads that exited mid-window are excluded), so they may not add up to the total.
thread_snapshot "$REN" > "$T0"
r0="$(ticks "$REN")"; st0="$(starttime "$REN")"; s0=0; [ -n "$SHELL_PID" ] && s0="$(ticks "$SHELL_PID")"; gsum=0
for _ in $(seq "$SECS"); do
    if [ -n "$GPU" ]; then gsum=$((gsum + $(cat "$GPU" 2>/dev/null || echo 0))); fi
    sleep 1
done
r1="$(ticks "$REN")"; st1="$(starttime "$REN")"; s1=0; [ -n "$SHELL_PID" ] && s1="$(ticks "$SHELL_PID")"
thread_snapshot "$REN" > "$T1"
# The supervisor restarts a dead renderer: a vanished PID, a reused PID or a counter that went
# backwards means the window is not comparable, so no verdict is printed.
if [ ! -d "/proc/$REN" ] || [ "$st0" != "$st1" ] || [ "$r1" -lt "$r0" ]; then
    echo "measure: o renderizador terminou durante a medição; medição inválida" >&2
    exit 1
fi
# Heuristic from mapped libraries; it does not prove what actually decodes. Taken after sampling
# so the pipeline is surely PLAYING.
decoder_check "$REN"
awk -v r=$((r1-r0)) -v s=$((s1-s0)) -v hz="$HZ" -v t="$SECS" -v g="$gsum" -v sh="${SHELL_PID:+1}" 'BEGIN {
    printf "CPU renderizador  : %5.1f%% (de um núcleo)\n", 100*r/hz/t
    if (sh) printf "CPU shell aninhado: %5.1f%% (de um núcleo)\n", 100*s/hz/t
    printf "GPU ocupada (média): %5.1f%%\n", g/t
}'
echo "Threads do renderizador:"
thread_report "$T0" "$T1" "$HZ" "$SECS"
awk -v r=$((r1-r0)) -v hz="$HZ" -v t="$SECS" 'BEGIN {
    p = 100*r/hz/t
    if (p <= 15) print "Critério 2 (≤ 15% de um núcleo): OK"
    else printf "Critério 2 (≤ 15%% de um núcleo): FALHOU (%.2f%%)\n", p
}'
if [ -n "$SHELL_PID" ]; then echo "devkit: não vale como critério (o Shell aninhado não usa o KMS real)"; fi
