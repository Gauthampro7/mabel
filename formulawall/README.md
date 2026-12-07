# FormulaWall

> **Ultra-optimized native C11 + OpenGL live educational wallpaper for GNOME Shell 51 (Wayland)** — showcasing a verified 400-entry Mathematics & Physics knowledge deck with GPU-animated mathematical visualizations and zero-CPU idle pausing.

FormulaWall is built in this fork of [**pedroborraz/mabel**](https://github.com/pedroborraz/mabel) by Pedro Borraz, adopting Mabel's battle-tested GNOME Shell 51 Wayland architectural invariants (`Meta.WaylandClient.new_subprocess`, immediate `launcher.close()`, ordered `DESKTOP` window adoption, focus safeguard, balanced `disable_unredirect()`, per-monitor pause policy, and zero-leak `disable()`).

---

## Highlights

- **400 Verified Math & Physics Entries (`data/formulas.tsv`)**: 200 Mathematics (Logic, Set Theory, Number Theory, Real/Multivariable/Complex Analysis, Linear & Abstract Algebra, Geometry, Topology, Probability) + 200 Physics (Classical Mechanics, Fluids, Waves/Optics, Thermodynamics, E&M, Relativity, Quantum, Atomic/Nuclear/Condensed Matter) — covering both core equations and sharp formal definitions.
- **Native C11 GTK4 + OpenGL Renderer (`renderer.c`)**: Single compiled binary (~65 KB, `-O3 -march=native -flto`), zero GJS/WebKit/GStreamer overhead, up to `MAX_FORMULAS = 2048`.
- **6 Domain-Matched GPU Visualizers**: Executed 100% on the GPU in a single fullscreen-triangle fragment shader pass (1 draw call, 0 VBOs, 0 CPU geometry loops):
  - `0`: Euler unit circle + harmonic sine projection
  - `1`: Dual-source 2D wave interference
  - `2`: Dipole vector field streamlines & equipotential contours
  - `3`: Asymptotic growth / scaling curves with sweeping cursor
  - `4`: Prior/posterior Gaussian probability distribution evolution
  - `5`: Lissajous / orbital harmonic phase portrait
- **One-Shot HiDPI PangoCairo Typography Cards**: Rasterized once per formula/resize into a tight bounding-box texture and uploaded to GL (`texture(...).bgra` swizzle in GLSL — zero CPU byte-swap). Dynamic visible-character font sizing + layout measurement handles both compact equations (`e^{iπ} + 1 = 0`) and ~110-char formal definitions with zero clipping or horizontal overflow across 1080p, 1440p, and fractional-scaled HiDPI displays.
- **Zero-Wakeup Pause Engine**: Automatically removes the GTK frame-clock tick callback per monitor whenever covered by maximized/fullscreen windows, in GNOME Overview, on battery, or in Power Saver mode.

---

## Benchmarks (Fedora / GNOME Shell 51 Wayland, Dual Monitor)

Measured on dual monitors (`1920×1080 @ 1×` + `1536×960 @ 1.25×` fractional scale / `3072×1920` FBO):

| State | CPU Usage | Wakeups / sec | Binary Size |
|---|---|---|---|
| **Active Live (30 FPS, dual monitor)** | **1.7% – 2.0%** | 30 Hz synced to frame clock | ~65 KB |
| **Paused / Covered / Overview / Battery / Power Saver** | **0.00%** | **0** (tick callback removed) | ~65 KB |
| **Static Mode (`fps = 0`)** | **0.00%** | **0** | ~65 KB |

Additional memory optimization: `GSK_RENDERER=gl` is set before `gtk_init()` so GTK4 shares a single Mesa OpenGL driver context with `GtkGLArea` instead of loading both Vulkan and OpenGL simultaneously.

---

## Dual-Monitor Fractional-Scale FBO Fix

On Wayland with fractional scaling enabled (e.g., a `1536×960` logical monitor at `1.25×` scale alongside a `1920×1080` monitor at `1×`), `gtk_widget_get_width() * gtk_widget_get_scale_factor()` can disagree with the actual OpenGL framebuffer backing size (e.g., `3072×1920` 2× oversampled FBO).

`renderer.c` solves this cleanly by:
1. Capturing the exact physical framebuffer dimensions delivered by `GtkGLArea::resize(width, height)` (`mv->fbo_w`, `mv->fbo_h`), with fallback to `glGetIntegerv(GL_VIEWPORT, vp)`.
2. Passing those exact FBO dimensions to both `glViewport()`, `u_res`, and `upload_card_texture()` so the shader coordinate system and HiDPI PangoCairo card scale identically across mixed-DPI monitors with zero cropping or stretch.

---

## Architecture

```text
GNOME Shell 51 (extension.js)
  ├─ Meta.WaylandClient.new_subprocess() ──▶ formulawall-renderer (C11, GTK4 + GL)
  │    ├─ stdin pipe  : MONITORS, PLAY/PAUSE <m>, NEXT, PREV, SELECT, TOPIC, FPS, ROTATE, PIN, RELOAD, QUIT
  │    └─ stdout pipe : READY, CURRENT <pos> <total> <topic> <title> <pinned>
  ├─ Window adoption  : Meta.WindowType.DESKTOP → hide_from_window_list → stick → move_resize → lower
  ├─ Safety guards    : immediate launcher.close(), focus restoration, balanced disable_unredirect()
  ├─ Pause watchers   : maximized/fullscreen windows, Overview, UPower OnBattery, PowerProfiles
  └─ Top-bar ∑ menu   : Next/Prev, Pin, Pause, Topic (All / Math / Physics), FPS, Auto-Rotate, Reload
```

---

## Requirements (Fedora)

```bash
sudo dnf install gcc pkg-config gtk4-devel libepoxy-devel pango-devel cairo-devel glib2-devel
```

Recommended monospace font for crisp mathematical rendering: `jetbrains-mono-fonts`.

---

## Installation

```bash
cd formulawall
./install.sh --hotkeys
```

Or using Make:

```bash
cd formulawall
make check
make install
```

Then (log out and back in if installing the GNOME extension for the first time) enable it:

```bash
gnome-extensions enable formulawall@gautham.local
formulawall status
```

---

## Global Hotkeys

Registered automatically with `./install.sh --hotkeys`:

| Shortcut | Action |
|---|---|
| `Ctrl + Super + Right` | Next formula |
| `Ctrl + Super + Left` | Previous formula |
| `Ctrl + Super + P` | Pin / unpin current formula |
| `Ctrl + Super + Space` | Pause / resume live GPU animation |

---

## CLI Usage (`formulawall`)

```bash
formulawall status                    # Current formula, topic, FPS, rotation, pin/pause state
formulawall next | prev               # Step through active deck
formulawall select <index>            # Jump to 0-based index
formulawall pin [on|off]              # Toggle or set pin
formulawall pause | resume | toggle-pause
formulawall topic <all|math|physics>  # Filter deck (also supports any custom topic in TSV)
formulawall fps <0|20|30|60>          # Target FPS (0 = static 0% GPU)
formulawall rotate <seconds>          # Auto-rotation interval (0 = manual)
formulawall reload                    # Live-reload ~/.config/formulawall/formulas.tsv
formulawall preview [--fps N]         # Launch standalone interactive preview window
formulawall set-bg [idx] [topic]      # Render HiDPI PNG snapshot & sync static + live wallpaper
formulawall rebuild                   # Recompile native renderer (-O3 -march=native -flto)
```

---

## Deck Format (`~/.config/formulawall/formulas.tsv`)

Plain 7-column tab-separated UTF-8 file (`#` comments ignored, up to `2048` entries):

```text
topic<TAB>mode<TAB>accent<TAB>title<TAB>formula_pango<TAB>variables_pango<TAB>intuition_pango
```

- `topic`: `math`, `physics`, or any custom lowercase identifier
- `mode`: `0..5` selecting the matching GPU shader visualizer
- `accent`: `#RRGGBB` hex accent color (`#7aa2f7` Math, `#bb9af7` Physics)
- `formula_pango`, `variables_pango`, `intuition_pango`: valid Pango XML markup (`<sup>`, `<sub>`, `<i>`, `<b>`, `&lt;`, `&gt;`, `&amp;`)

---

## Credits & License

- **Upstream Inspiration & GNOME Shell 51 Architecture**: [**pedroborraz/mabel**](https://github.com/pedroborraz/mabel) by Pedro Borraz — all GNOME Shell 51 Wayland subprocess adoption, focus safeguarding, unredirect balancing, and per-monitor pause invariants are modeled directly on Mabel.
- **License**: GPL-2.0-or-later (same as upstream Mabel; see [`../LICENSE`](../LICENSE)).
