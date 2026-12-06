# Architecture

Mabel plays a video as the GNOME Shell desktop background. This document describes how it works today: the
processes, the layers of the code, the rules that keep it safe, and how its performance is judged.

Target: GNOME Shell 51 on Wayland (GJS 1.90, GTK 4, GStreamer 1.28).

## Overview

The video is **never decoded inside gnome-shell**. A decoder crash inside the compositor would take the whole
Wayland session down, and uploading frames on the compositor thread causes the stutter Mabel exists to avoid. So
Mabel is split in two:

```
┌──────────────────────── gnome-shell (compositor process) ────────────────────────┐
│  Mabel extension (TypeScript → JS)                                               │
│   ├─ core/           pure logic: per-monitor state, pause policy, restart policy │
│   ├─ compat/         the ONLY code that touches Shell/Mutter APIs (per GNOME)    │
│   ├─ renderer-host/  launches and supervises the renderer, private control link  │
│   ├─ wallpaper/      still frame as the GNOME wallpaper, restores the user's     │
│   ├─ power/          battery and power profile (UPower), Gio/GLib only           │
│   └─ media/          "another app is playing audio" (MPRIS), Gio/GLib only       │
└───────────────┬──────────────────────────────────────────────────────────────────┘
                │ Meta.WaylandClient subprocess + private peer-to-peer D-Bus
┌───────────────▼──────────────── renderer process (GJS + GTK 4) ──────────────────┐
│   ├─ sources/video   GStreamer playbin → gtk4paintablesink (VA-API, DMA-BUF)     │
│   └─ one undecorated window per active monitor, empty input region               │
└──────────────────────────────────────────────────────────────────────────────────┘
   renderer/snapshot.js: short-lived helper process that extracts the still frame
```

With VA-API the decoded frames stay on the GPU as DMA-BUF all the way to the compositor (no CPU copies).

## Components

- **`src/core/`**: logic with no Shell imports, unit-tested with plain GJS. It receives facts ("a maximized window
  covers monitor 0", "on battery", "overview open") and decides the state of each monitor (playing or paused),
  when to restart the renderer, how volume fades.
- **`src/compat/`**: thin adapters over Shell and Mutter, behind a stable interface (`shell-compat.ts`). Porting
  Mabel to another GNOME version means writing another `compat/gnomeNN/`; nothing else should change. It also owns
  the top-bar button.
- **`src/renderer-host/`**: launches the renderer with `Meta.WaylandClient.new_subprocess`, adopts the windows it
  owns (`owns_window`), and restarts it with backoff after a crash (at most 3 restarts in 60 s; after that it gives
  up and keeps the still wallpaper).
- **`src/wallpaper/`**: sets the GNOME wallpaper (`picture-uri`, `picture-uri-dark`, `picture-options`) to a still
  frame of the video and restores the user's values on disable.
- **`src/power/`** and **`src/media/`**: read UPower and MPRIS over D-Bus to feed the pause and sound rules.
- **`src/common/`**: pure code shared by the extension, the renderer and the preferences (control protocol,
  fit modes, decoder classification, status) and the translations: `i18n.ts` parses the `po/*.po` files, picks the
  language (the `language` setting, else the system languages, else English) and provides `_()`; `i18n-files.ts`
  lists and loads the files shipped in the extension's `po/` folder. The extension and the preferences each load the
  language in their own process and redraw their text when `language` changes.
- **`src/renderer/`**: the renderer process. Each source implements `load`, `play`, `pause`, `dispose` and exposes a
  `Gdk.Paintable`. Video is the only source today; the interface is meant to also host a shader source later.
- **`src/prefs.ts`**: the preferences window (libadwaita). It talks to the extension only through GSettings.
  The About page can copy Mabel's logs for a bug report: `common/bug-report-files.ts` reads the current boot with
  `journalctl --user -b -o json` (in the prefs process, never in the Shell), and `common/bug-report.ts` keeps the last
  500 Mabel entries and removes video paths, the home folder, the user and host names and the media player's name.
  The user reviews (and may edit) the text in a dialog before copying it.

### Control channel

The extension opens a `Gio.DBusServer` on `unix:dir=$XDG_RUNTIME_DIR/mabel` with
`AUTHENTICATION_REQUIRE_SAME_USER`. On `new-connection` it checks that the peer's PID is the renderer it has just
launched, accepts **exactly one** connection and stops listening. It is never the session bus, so no other process
can drive the renderer.

Extension → renderer: `SetOutputs(a(isx))` (monitor, URI, start position or -1; the renderer reloads only the
outputs whose URI changed), `SetPlaying(monitor, playing)`, `SeekStart(monitor)`,
`SetFitMode(fill | fit | stretch | original)`, `SetSound`, `SetMuted`, `SetOffload` (graphics offload on or off, live; the "Save CPU" preference, `graphics-offload`, on by default),
`SetAscii(enabled, cellPx, glow, darkCharacters)` (see ASCII mode), `Quit`. Renderer → extension: `Ready`,
`Failed`, `Decoder(monitor, factory, hardware)`, `Position(monitor, ns)`, `AudioTrack(monitor, present)`,
`OutputFailed(monitor, message)` (one monitor's file failed; the others keep playing), `EffectFailed(monitor, message)`
(the ASCII effect could not run on that monitor; it plays the plain video and the preferences say so). The interface is defined in `src/common/control-protocol.ts`.

### Window adoption

For each renderer window, `compat/` runs, in order: `set_type(DESKTOP)`, `hide_from_window_list()`, `stick()`,
`move_resize_frame` to the monitor geometry, `lower()`, and repeats it on `shown`. The renderer sets an empty input
region and `focusable = false`. If Mutter still gives it focus as a fallback (no other window to focus), the
extension clears the focus at once.

When the renderer window is the topmost window on the primary monitor, Mutter would show it by direct scanout and
stop drawing the top bar over it. While that is the case, `compat/` holds one `disable_unredirect()` and releases it
as soon as another window is above, so fullscreen games and videos keep direct scanout.

### Live overview

With `pause-in-overview` off, `compat/gnome51/live-overview.ts` puts a `Clutter.Clone` of the renderer window actor
on each workspace background of the overview (the Shell's `WorkspaceBackground`) and hides the native still frame
under it. Nothing is decoded in the Shell: the clone draws the renderer's own frames. With
`overview-rounded-corners` on (default), a `Clutter.ShaderEffect` clips the clone with the same rounded-rectangle
coverage as Mutter's `MetaBackgroundContent`, reading the Shell's animated radius every frame. The clones are rebuilt
when the overview shows, when the background actor is swapped (new wallpaper) and when a renderer window comes or
goes; `disable()` removes them. If the Shell lacks the structure this relies on, the overview keeps the still frame
and the video pauses there.

## Behavior

### Lifecycle

`enable()` starts the renderer and sets the still wallpaper. `disable()` stops the renderer, disconnects every
signal and timeout, and restores the user's wallpaper.

GNOME also calls `disable()` when the screen locks (and when it blanks on idle). In that case Mabel stops
everything but **keeps its still frame** as the wallpaper, so the lock screen shows it, and remembers the video
position, so unlocking continues from where it was. Only data survives the lock; nothing live does.

### Wallpaper

- The still frame is the **middle** frame of the video (videos often start with a black fade-in), sized to cover the
  primary monitor, cached as PNG in `$XDG_CACHE_HOME/mabel/`. When the monitors show different videos, the helper
  composes one image over the whole monitor layout and Mabel sets `picture-options` to `spanned`, so each monitor
  shows the frame of its own video (canvas = layout bounding box times the largest monitor scale, at most 8192 px a
  side).
- The helper's output is validated: only its last non-empty line counts and it must be a Mabel frame in the cache.
  Otherwise the user's wallpaper is restored.
- If the user picks another wallpaper while Mabel is on, that becomes the value to restore.
- After a Shell crash without `disable()`, Mabel recognizes its own frame and never saves it as the user's wallpaper.
- Restore is per key: a key is written back only if it still holds a Mabel frame.

### Pause rules

The video pauses (the renderer stops decoding, not just drawing) when:

- windows cover the monitor, per `pause-on-windows`: `never`, `fullscreen`, `maximized` (default) or `focused`;
- the overview is open (`pause-in-overview`, on by default). With it off, the overview shows the video live (see
  Live overview) and windows do not pause it while the overview is open;
- on battery (`pause-on-battery`, `battery-pause-mode` `always` or `below` a threshold, with 2 points of
  hysteresis);
- the power profile is Power Saver (`pause-on-power-saver`);
- the user paused it from the top-bar button (overrides every other rule; only the button undoes it);
- the screen is locked or blank (no setting: see Lifecycle).

The policy lives in the extension and is wired **before** the first video load, so a renderer that should start
paused never shows frame 0: it seeks to the middle frame and rests there. Resuming continues where it stopped, or
restarts from the beginning if `resume-mode = restart` and the pause lasted `restart-after-minutes` or more
(wall-clock time; suspend counts).

### Sound

Off by default (`sound-enabled`), primary monitor only. With `mute-with-other-audio` the sound fades out while
another app plays audio (MPRIS `PlaybackStatus = Playing`); with `mute-in-overview` it fades out while the
live overview is open (both reach the renderer as one `SetMuted`). Pauses fade the volume out and in. An audio sink error
swaps in a `fakesink` and the video plays on. Every `enable()` (login, unlock, manual enable) turns `sound-enabled`
off before any sound command reaches the renderer, unless `sound-at-session-start` is on, so the sound never starts
by surprise.

### Monitors

Every monitor plays, with one renderer window and one decoder each, and the set follows `monitors-changed`. The
primary always plays `video-uri`. `monitor-videos` (`a{ss}`) maps a physical monitor id to `none` or a file of its own
for the other monitors; the id is `vendor:product:serial` (the connector when there is no serial, plus `@connector`
for duplicates, `src/common/monitor-id.ts`), so a choice follows the monitor across ports and unplugging. With a single
monitor the choices are ignored. The preferences list monitors through Mutter's `org.gnome.Mutter.DisplayConfig`
(`GetCurrentState`, `MonitorsChanged`) and compute the same ids. Sound comes from the primary only. The live overview
clones each monitor's own window; on Shell 51 the secondary monitors' overview backgrounds live in
`Main.layoutManager.overviewGroup`, outside `Main.overview._overview`.

### ASCII mode

`ascii-mode` draws the video as glowing text characters (settings `ascii-cell-size`, the cell height in physical
pixels, 6–32; `ascii-glow`, 0–100; `ascii-dark-characters`). It runs entirely on the GPU inside the renderer, as a
GL chain wrapped around the real video sink (`src/renderer/ascii-effect.ts`):

```
glupload ! glcolorconvert ! (glcolorscale ! caps) x 4 ! glcolorscale ! caps(cell grid)
  ! glshader(bloom, ascii-bloom.frag) ! caps(2 x grid) ! glshader(ascii.frag) ! caps(on-screen size) ! gtk4paintablesink
```

- The halvings average the video down to one pixel per cell (bilinear 2x is a box filter). The bloom pass works on
  that small grid: it copies the grid into its left half and puts a wide soft halo of the bright cells into its right
  half. The main pass draws, for each screen pixel, the letter of its cell picked by brightness (with a per-cell
  dither between neighboring letters), tinted with the cell color, over the halo.
- The output is sized to the video's size **on screen** for the fit mode (`asciiScreenSize`, upscaling included),
  so the letters keep their pixel size whatever the video resolution. The sizes are fixed after the first preroll
  tells the video size, and again when a video of another size loads, the fit mode, cell size or monitor size
  changes. Glow and dark characters are uniforms and change live.
- Glyphs are real font letters (Go Mono, BSD license, text kept in the shader), rasterized at 6x10 and 12x20 and packed
  2 bits per pixel into floats, because GLSL 100 has no constant arrays. `tools/gen-ascii-glyphs.py` (Python +
  Pillow, manual, not part of the build) regenerates the block between `// BEGIN GLYPHS` and `// END GLYPHS`.
- The frames are GL textures, not DMA-BUFs, so graphics offload cannot engage: the "Save CPU" row is dimmed while
  ASCII mode is on, and the subtitle of the ASCII row warns that it uses more GPU.
- If the chain fails (missing GL element, shader error), the source swaps the plain sink back and sends `EffectFailed`.
- The still frame goes through the same chain in the frame helper (`--ascii cellPx,glow,0|1`, GL without a display:
  `GST_GL_WINDOW=surfaceless`). If GL fails, the helper writes the plain frame under its plain cache name.

## Invariants

1. No media decoding inside the gnome-shell process. Sound also plays only in the renderer.
2. No monkey-patching of Shell internals outside `compat/`.
3. The renderer window never gets focus, keyboard or clicks, and never shows in Alt+Tab, the overview or the
   window list.
4. If resources run short, the video drops frames, never the Shell.
5. `disable()` cleans up **everything** (signals, timeouts, processes, actors) and restores the user's wallpaper,
   except when the cause is the screen lock.
6. No JS is called from GStreamer threads (GJS blocks it): logic runs on the main thread, through the bus.
7. Published code must be readable JS, with no binaries.

The ESLint configuration enforces the layer boundaries (`no-restricted-imports`, `no-restricted-globals`): only
`compat/` may import Shell and Mutter modules.

## Performance criteria

Each performance milestone is judged against these criteria, with a 4K 60 fps H.264 video and VA-API:

1. **The Shell does not drop frames** beyond its baseline (without Mabel) during its own animations (overview,
   calendar, quick settings, extension menus) on an empty workspace: for each scenario, the share of late frames
   with Mabel ≤ without Mabel + 1 percentage point. Measured on the real session by a probe extension
   (`tests/frame-probe`, driven by `tools/frame-probe.sh`).
2. **The renderer uses ≤ 15 % of one CPU core** on average (`tools/renderer-cpu.sh`). Measure on the real session:
   the nested `--devkit` Shell has no real vblank and inflates the GTK cost 3 to 5 times.
3. **Super works on the first press, 20 out of 20 times**: automated in the nested Shell test.
4. **A person uses the desktop and judges the smoothness.** Numbers alone do not pass a milestone.

## Not in version 1

- Live video on the overview's workspace thumbnails (they keep the still frame).
- X11.
- Shader sources (planned as the second source type).
