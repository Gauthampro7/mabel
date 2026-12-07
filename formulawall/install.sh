#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXT_UUID="formulawall@gautham.local"
EXT_DIR="$HOME/.local/share/gnome-shell/extensions/$EXT_UUID"
SRC_DIR="$HOME/.local/share/formulawall"
BIN_DIR="$HOME/.local/bin"
CFG_DIR="$HOME/.config/formulawall"

FORCE_DECK=0
INSTALL_HOTKEYS=0

for arg in "$@"; do
    case "$arg" in
        --force-deck) FORCE_DECK=1 ;;
        --hotkeys)    INSTALL_HOTKEYS=1 ;;
        -h|--help)
            cat <<EOF
Usage: ./install.sh [--force-deck] [--hotkeys]

Options:
  --force-deck   Overwrite ~/.config/formulawall/formulas.tsv with the repository deck
  --hotkeys      Register GNOME custom shortcuts (Ctrl+Super+Left/Right/P/Space)
EOF
            exit 0
            ;;
        *)
            echo "Unknown option: $arg" >&2
            exit 1
            ;;
    esac
done

echo "[formulawall] Installing extension, native renderer, CLI, and deck..."
mkdir -p "$EXT_DIR/bin" "$EXT_DIR/schemas" "$SRC_DIR" "$BIN_DIR" "$CFG_DIR"

cp "$SCRIPT_DIR/renderer.c" "$SRC_DIR/renderer.c"
cp "$SCRIPT_DIR/extension.js" "$EXT_DIR/extension.js"
cp "$SCRIPT_DIR/metadata.json" "$EXT_DIR/metadata.json"
cp "$SCRIPT_DIR/schemas/org.gnome.shell.extensions.formulawall.gschema.xml" "$EXT_DIR/schemas/"
cp "$SCRIPT_DIR/cli/formulawall" "$BIN_DIR/formulawall"
chmod +x "$BIN_DIR/formulawall"

echo "[formulawall] Compiling native C11 GTK4/OpenGL renderer..."
gcc -std=c11 -O3 -march=native -flto -Wall -Wextra \
    "$SRC_DIR/renderer.c" \
    -o "$EXT_DIR/bin/formulawall-renderer" \
    $(pkg-config --cflags --libs gtk4 epoxy pangocairo) -lm

echo "[formulawall] Compiling GSettings schema..."
glib-compile-schemas --strict "$EXT_DIR/schemas"

if [ "$FORCE_DECK" -eq 1 ] || [ ! -f "$CFG_DIR/formulas.tsv" ]; then
    cp "$SCRIPT_DIR/data/formulas.tsv" "$CFG_DIR/formulas.tsv"
    echo "[formulawall] Installed deck -> $CFG_DIR/formulas.tsv"
else
    echo "[formulawall] Preserved existing deck at $CFG_DIR/formulas.tsv (use --force-deck to overwrite)"
fi

if [ "$INSTALL_HOTKEYS" -eq 1 ]; then
    echo "[formulawall] Registering GNOME Shell global hotkeys..."
    SCHEMA="org.gnome.settings-daemon.plugins.media-keys"
    BASE="/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings"
    NEW_PATHS=(
        "$BASE/formulawall-next/"
        "$BASE/formulawall-prev/"
        "$BASE/formulawall-pin/"
        "$BASE/formulawall-pause/"
    )

    CUR="$(gsettings get "$SCHEMA" custom-keybindings)"
    MERGED="$(python3 - "$CUR" "${NEW_PATHS[@]}" <<'PY'
import ast, sys
cur = ast.literal_eval(sys.argv[1]) if sys.argv[1] != "@as []" else []
for p in sys.argv[2:]:
    if p not in cur:
        cur.append(p)
print("[" + ", ".join(repr(x) for x in cur) + "]")
PY
)"
    gsettings set "$SCHEMA" custom-keybindings "$MERGED"

    set_kb() {
        local path="$1" name="$2" cmd="$3" bind="$4"
        local s="org.gnome.settings-daemon.plugins.media-keys.custom-keybinding:$path"
        gsettings set "$s" name "$name"
        gsettings set "$s" command "$cmd"
        gsettings set "$s" binding "$bind"
    }

    set_kb "$BASE/formulawall-next/"  "FormulaWall: Next Formula"          "$BIN_DIR/formulawall next"         "<Super><Control>Right"
    set_kb "$BASE/formulawall-prev/"  "FormulaWall: Previous Formula"      "$BIN_DIR/formulawall prev"         "<Super><Control>Left"
    set_kb "$BASE/formulawall-pin/"   "FormulaWall: Pin/Unpin Formula"     "$BIN_DIR/formulawall pin"          "<Super><Control>p"
    set_kb "$BASE/formulawall-pause/" "FormulaWall: Pause/Resume Animation" "$BIN_DIR/formulawall toggle-pause" "<Super><Control>space"
fi

echo "[formulawall] Done! Log out/in if installing for the first time, then run:"
echo "  gnome-extensions enable $EXT_UUID"
echo "  formulawall status"
