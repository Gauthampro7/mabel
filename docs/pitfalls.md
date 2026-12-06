# Pitfalls

Technical traps found while building Mabel. Several cost hours. Read the ones for the area you are about to touch;
add a new one in the same commit that works around it.

## GJS and GObject

- `Gio.DBusAuthObserver` does not work in GJS: its signals run on a GDBus worker thread and GJS blocks them. Check the
  peer's PID in `new-connection` instead.
- GObject signal callbacks get the emitter first: `window-created` passes `(display, window)`.
- GDBus answers calls that arrive before `export()` with `UnknownMethod`, and they are lost. The renderer connects
  with `DELAY_MESSAGE_PROCESSING` and calls `start_message_processing()` only after exporting
  (`src/renderer/control-service.ts`).
- GI enums have no reverse mapping in GJS: `Gtk.GraphicsOffloadEnabled[0]` is `undefined`. Compare with the member.
- In bash scripts, `set -e` does not apply inside `$(…)` or an `echo` argument: check the status explicitly
  (`v="$(cmd)" || exit 1`). A silently failing `dconf read` almost turned into a `reset` of the user's settings.

## Wayland and Mutter

- `Meta.WaylandClient` hands the Wayland connection to the child as fd 3 + `WAYLAND_SOCKET=3`. When it connects,
  libwayland marks the fd `FD_CLOEXEC` and unsets the variable; before that, any child (for example
  `gst-plugin-scanner`, which `Gst.init` runs on a cold GStreamer registry) inherits both and steals the connection,
  freezing the renderer. That is why the renderer connects (`Gtk.init()`) before `Gst.init`
  (`src/renderer/init-display.ts`, the first import of `main.ts`). **No child process may start before `Gtk.init()`.**
- `Meta.WaylandClient.new_subprocess` keeps the parent's copy of the client socket until GC. Call
  `launcher.close()` right away, or the window of a dead renderer stays managed for seconds.
- Mutter warns `is_ready` if `move_resize_frame` comes before the window is ready, so adoption is reapplied on `shown`.
- Mutter sends the **work area** as `configure_bounds`, and GtkWindow clamps every client-initiated relayout to it:
  the renderer window shrinks by the height of the top bar. The fix is a minimum size equal to the monitor
  (`src/renderer/monitor-window.ts`). `Gdk.Toplevel::compute-size` does not work in GJS (`ToplevelSize` is not
  copyable).
- With no other focusable window (the user closed the last one), Mutter focuses a DESKTOP window as a fallback and
  there is no public API to make a Wayland window unfocusable. `compat/` clears that focus at once
  (`unset_input_focus`).
- `activate()` on a window from another workspace switches workspace. The focus safeguard only re-activates the
  previous window if it is visible on the active workspace; otherwise the user could never reach an empty workspace.
- Direct scanout of a topmost, opaque, monitor-sized window makes Mutter skip compositing the top bar over it. The
  Mutter counter is global, so `compat/` holds `disable_unredirect()` only while the renderer is the topmost window on
  the primary monitor. Headless Shells have no KMS and cannot show this; check it on a real session.
- The Shell starts in the overview, which hides the window group: a renderer window not adopted yet gets no
  `wl_surface.enter` until it closes. Once adopted and playing, it keeps committing frames with the overview open.
  With the overview open, a newly launched window also gets no focus.
- To debug the protocol, `launcher.setenv('WAYLAND_DEBUG', 'client', true)` in `compat/` logs the renderer's
  configure/commit in the nested Shell log.
- `wl-copy`/`wl-paste` create a short-lived Wayland window that takes focus for ~10 ms. It counts as
  `window-created` and as a focus change.

## GNOME Shell 51

- `Clutter.get_default_backend()` is gone; use `global.stage.context.get_backend().get_default_seat()`.
- Blanking the screen on idle also disables extensions: `screenShield.activate()` pushes `unlock-dialog` even with
  locking off, and `isLocked` becomes true. Every unlock is a new `enable()` (a new renderer).
- `global.stage.connect('presented', …)` does not work in GJS: the `ClutterFrameInfo` argument does not convert and
  each emission logs `JS ERROR: Can't convert non-null pointer to JS value`. The frame probe uses `after-update`.
- `extensionManager.disableExtension(uuid)` disables and re-enables every extension enabled after it. Both
  `enableExtension` and `disableExtension` rewrite `enabled-extensions`/`disabled-extensions`.
- `Main` only gets types with `"@girs/gnome-shell/ui/main/ambient"` in `tsconfig.json`; `sessionMode.isLocked` is not
  in the types (cast in `compat/`). The same goes for `panelMenu` and `popupMenu` (`…/ui/panelMenu/ambient`,
  `…/ui/popupMenu/ambient`).
- `PanelMenu.Button.menu` is typed `PopupMenu | PopupDummyMenu`; with `dontCreateMenu = false` it is a `PopupMenu`, so
  cast before `addMenuItem`.
- `PopupBaseMenuItem` turns on `track_hover` whenever `reactive: true`, even with `hover: false`; set
  `track_hover = false` after creating the item to avoid the hover highlight. It also has its own first child (the
  ornament icon) before the ones you add.
- An `St.Entry` inside a **closed** menu loses focus right after `grab_key_focus()`. The theme's `St.Entry` has more
  padding and minimum height than a label: give the entry and the label it replaces the same fixed size, or the row
  grows when it switches.
- Prefixing `XDG_CONFIG_HOME`/`XDG_DATA_HOME` does **not** isolate gsettings, dconf or `gnome-extensions` outside a
  new `dbus-run-session`: they talk to the real session bus. Isolation only exists inside `tools/devkit.sh` and
  `tools/shell-test.sh`.
- Live overview (`compat/gnome51/live-overview.ts`): a `Clutter.Clone` in the `_backgroundGroup` of each
  `WorkspaceBackground` must have no say in the layout (`set_size(1, 1)` plus a `BindConstraint` `ALL` on the
  `backgroundActor`), or it stretches the background. Hide the native background (`opacity = 0`) under the clone, or it bleeds through the
  antialiased edge. The Shell destroys the `backgroundActor` when the overview closes (before the clone) and swaps it
  on the `BackgroundManager` `changed` signal. Compute the coverage like Mutter, in monitor pixels with the native bounds
  and radius: the `ShaderEffect` texture is the allocation plus 3 px, starting 2 px before the actor, and its texture
  coordinates span all of it. Measured against the native overview: at most 2/255 difference at 1920×1080 and 1280×800. The open overview also rebuilds its backgrounds without `showing` (touchpad swipe, a
  new dynamic workspace, the startup animation): Mabel wraps `WorkspaceBackground._init` to catch every new one.
  Attach the clone inside that wrapper, not on an idle: the background paints on the next frame, and an idle ran
  12–131 ms later on real hardware, so the still frame showed for a few frames (a flash at the start of every swipe).
- Shell 51 puts the overview view of each **secondary** monitor (with its `WorkspaceBackground`) in
  `Main.layoutManager.overviewGroup`, not under `Main.overview._overview`: walk both to find every background.
- In the probe, `Main.extensionManager.disableExtension()` does not run `disable()` inside the call (it goes through
  the `enabled-extensions` change): wait for its effects instead of checking right after.
- Mutter's `spanned` picture option maps the image onto the logical layout from (0,0) to the far edges of the
  monitors; a composed still frame must use that box (times one scale for every monitor), not each monitor's
  physical pixels.
- The probe has several scenarios that kill the renderer, and the supervisor restarts it only 3 times a minute: put a
  new crash scenario after a disable/enable, which resets the count.
- On a real session, new extension code only loads after a new login (Wayland, cached ES modules); disabling and
  enabling does not reload it.

## GStreamer and the frame helper

- No JS from GStreamer threads: `uridecodebin`'s `pad-added` or `element-setup` would run a JS callback on a
  streaming thread. Use the bus on the main thread.
- `playbin` only reads a new `uri` when it goes through READY/NULL. `VideoSource.load()` goes to READY before
  changing it.
- The PLAYING→PAUSED transition also posts `async-done`. Logic that reacts to "the first preroll" needs a per-load
  flag, or pausing jumps position.
- The control channel delivers in FIFO order. State the renderer needs **before** loading (such as "paused") must be
  in the host before `spawn()`.
- The frame helper (`src/renderer/snapshot.ts`) inherits gnome-shell's environment. With `G_MESSAGES_DEBUG=all`,
  GLib writes debug lines to stdout **before** the path, with exit 0. Only the last non-empty line counts, validated
  with `isOwnFrame`. Never pass another process's output straight into the user's settings.
- The helper builds its pipeline from a **fixed** `parse_launch` string and sets the `uri` with `set_property`,
  never interpolated. `sink.emit('pull-preroll')` works without importing GstApp.
- `GdkPixbuf.copy_area` from RGBA into a pixbuf without alpha fails with a `GdkPixbuf-CRITICAL` and copies nothing.
  Use `composite()` onto an opaque RGB canvas (`src/renderer/frame-canvas.ts`).
- The decoder name comes from the factory `klass`. Compare exact `/`-separated segments (`Decoder/Video`,
  `Hardware`), never substrings (`src/common/decoder.ts`).
- `playbin` flags change **live** (`0x2` turns audio on). On an audio sink error, keeping the bad sink fails again:
  swap in a `fakesink`, clear the flag and report it. If the replacement also fails, let the error take the normal path.
- **Never take the audio flag off a live `playbin`.** `pulsesink` provides the pipeline clock; without it the bin posts
  `CLOCK_LOST` and the pipeline stays in PLAYING with a frozen position. Restarting it from the `clock-lost` handler
  deadlocks the real renderer. Turning the sound off is a fade to volume 0; the flag goes off at the next `load()`.
- **Turning the audio on in a live `playbin` needs a flushing seek.** With audio off, `qtdemux` (mp4) reads ahead and
  its audio EOS is discarded long before the video ends. Linking audio after that leaves the new sink waiting
  forever: the pipeline sticks in PAUSED pending PLAYING. `VideoSource.setAudio(true)` seeks `FLUSH|ACCURATE` to the
  position read **before** changing the flag. WebM does not reproduce it; test with an mp4 whose audio is shorter
  than its video.
- Some GPUs decode H.264, H.265 and VP9 in hardware but not AV1; a 4K AV1 file then falls back to `dav1d` at ~150 % of
  one core. Use H.264/H.265/VP9 for performance tests.
- `Gtk.GraphicsOffload` set to `ENABLED` does not prove offload happens. `GDK_DEBUG=offload` (not `GTK_DEBUG`) says
  why GTK refused, frame by frame. GTK 4.24 refuses BT.709 NV12 textures without color management.
- Mutter 51 advertises `wp_color_manager_v1`, but GTK 4.24 binds it only with `GDK_DEBUG=color-mgmt` (`GDK_DEBUG=help`
  lists the flags). The renderer adds that flag before `Gtk.init()` (`renderer/init-display.ts`), keeping any flags
  already set; with it, offload engages, `COVER` included (the crop goes to the subsurface viewport). GDK reads the
  variable at `Gtk.init()`, so setting it after the typelib is loaded but before init still works.
- **GL caps do not renegotiate live in `playbin`.** Changing the capsfilters of the ASCII chain while the pipeline
  plays makes the next buffer fail with `not-negotiated` (`glupload` refuses a size change). Go to READY, change the
  caps, then prepare again (`VideoSource.applyGeometry`). Opening the caps again for a new clip is also READY-only.
- **Sizes fixed for one clip squash the next.** `glcolorscale` happily scales any input into fixed caps, so a chain
  sized for a 16:9 video stretches a 2:1 one with no error. `load()` reopens the sizes to learn the new video.
- **READY clears the current caps.** A second size change that arrives before the restarted pipeline prerolls finds no
  caps on the chain's pad; keep the video size seen earlier (`ascii.videoSize`) instead of reading the caps again.
- **GLSL 100 (what `glshader` compiles):** no initialized constant arrays (pack data into floats returned by an
  if-chain; a highp float holds 24 exact bits); floats in `#define` and arithmetic must be written `10.0`, not `10`;
  `half` is a reserved word. Snap pixel coordinates to the pixel center, `floor(v_texcoord * res) + 0.5`.
- **The GPU divides by a uniform through an approximate reciprocal:** `floor(1920.0 / cellw)` with `cellw = 6.0`
  gives 319 on some drivers. Add a small bias, `floor(res / cs + 0.001)`.
- **`glshader` uniforms in GJS:** `Gst.Structure.from_string` returns `[structure, end]` despite the typings. Uniform
  values are floats: `cellw=(float)6`.
- **GL without a display:** the frame helper has no window; `GST_GL_WINDOW=surfaceless` makes GstGL work without a
  compositor. `GST_GL_PLATFORM=none` makes it fail, which the tests use for the fallback.
- **An `appsrc` → `appsink` pipeline may never post EOS on the bus** after `end-of-stream`. Wait on the appsink
  (`try-pull-sample` in short steps) and check the bus for errors in between (`asciiSample` in `snapshot.ts`).

## Tests

- `waitFor` in the test harness spins the main context synchronously; Promise jobs only run after it returns. For
  tests that depend on a Promise (process exit, restart), use a loop that awaits a `GLib.timeout_add`
  (`pollUntil` in `tests/unit/renderer-host.test.ts`).
- The fake renderer's lines arrive over its stdout a few at a time, and Ready arrives over D-Bus on another path: wait
  for the **line you assert on** (`lines.some(l => l[0] === 'loadVideo')`), never a line count or the `running` state.
- `Gio.TestDBus.down()` hangs. Start a `dbus-daemon --session --nofork --print-address=1` with `Gio.Subprocess`
  (`tests/fixtures/private-bus.ts`) and stop it with `force_exit()` + `wait()`. A **synchronous** call from one
  connection to a name exported by another connection of the same process hangs: use async calls.
- A "starts at X" test must use a position far from the middle of the clip, or it cannot tell "starts at X" from
  "starts at the middle frame". In TS, `1 * Gst.SECOND` does not compile: write the value in ns.
- Do not measure CPU/GPU in the `--devkit` Shell: the nested Mutter has no real vblank. Use it for behavior.
- In the nested Shell probe, identify processes by argv and parent, not by a cmdline substring (the `bash -c` that
  runs the test may contain `renderer/main.js`). Never `pkill -f 'gnome-shell --headless'` (it matches the caller);
  kill by session (`setsid` + `pkill -s`).
- The probe simulates the lock screen with `Main.sessionMode.pushMode('unlock-dialog')`; to survive it, the probe
  extension declares `"session-modes": ["user", "unlock-dialog"]`. Mabel itself declares none and is disabled, which
  is exactly the path under test.
- A probe scenario that kills the renderer invalidates the window captured earlier; scenarios that crash it run last
  and wait for the new window to be adopted. They also count towards the 3-restarts-in-60-s limit.
- To fake an MPRIS player inside the Shell, use `Gio.DBusExportedObject.wrapJSObject` +
  `Gio.bus_own_name_on_connection` (async) and `emit_property_changed('PlaybackStatus', …)`.
- In a container, GdkPixbuf's PNG loader (glycin) sandboxes its decoders with `bwrap`, which needs namespaces: run
  the container with `--privileged` (see `.github/workflows/ci.yml`).
- In GStreamer tests, wait with `waitFor`, not `setTimeout`: code that runs inside a timer's dispatch delays the next
  pipeline's bus watch until the test gives up (`wait()` in `tests/unit/video-source-ascii.test.ts`).
- `openh264dec` only decodes the baseline profile; mp4 test clips made by `x264enc` need `avdec_h264`.

## Preferences (libadwaita)

- The Shell 51 preferences dialog throws `Extension did not provide any UI` unless `visible_page` is set after
  `fillPreferencesWindow`. Use `window.add(page)` for each `Adw.PreferencesPage`, never `window.set_content(…)`.
- Banners go in `page.set_banner(new Adw.Banner())`, one per page (widgets cannot be shared).
- The `no-restricted-imports` globs and regexes ignore case: `resource:///org/gnome/shell/*` also blocks
  `resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js`. Use a `regex` with `caseSensitive: true`.
- Headless GTK window tests: `gtk4-broadwayd :7` + `GDK_BACKEND=broadway BROADWAY_DISPLAY=:7` +
  `GSETTINGS_BACKEND=memory`, with a stub of the prefs module, and the same `visible_page` check the Shell does
  (broadway accepts a `set_content` that the real Shell refuses). Broadway does not replace a visual check.
- `Adw.ActionRow` cannot move its control below the title. Rows with wide controls are `Adw.PreferencesRow` with a
  `Gtk.Box`, and an `Adw.Breakpoint` (`max-width: 560sp`) switches orientation. `Adw.ComboRow` truncates its value
  next to a long subtitle: use `Gtk.DropDown`.
- To open the preferences of the `--devkit` Shell without touching the real session, `gnome-extensions prefs` needs
  the devkit's `DBUS_SESSION_BUS_ADDRESS` and `XDG_*` (`tools/devkit-prefs.sh` reads them from the devkit process).

## Translations

- GJS's `gettext` follows the locale of the whole process, with no per-domain language. The extension runs inside
  gnome-shell and the preferences share a process with other extensions, so never call `setlocale` or change
  `LANGUAGE` there: it would change the Shell or other extensions. That is why Mabel parses its `.po` files itself.
- `_()` must run after the language is applied: label tables built at module load would keep the first language.
- Redrawing the preferences pages: remove the old pages **before** `set_visible_page(new)`. `set_visible_page`
  starts a crossfade from the old page; removing it mid-transition makes libadwaita touch the freed widget
  (`transition_done_cb` → `gtk_widget_set_child_visible`, segfault). Reproduced and checked headless with broadway.
- The nested Shell probe pins `language=en` (`tools/shell-test.sh`): with `''` the host locale would decide the
  labels it checks.

## Open question

- The "Original size" fit uses `Gtk.ContentFit.SCALE_DOWN` (logical pixels) while the still frame uses one video pixel
  per physical pixel. With HiDPI scaling the live video and the still wallpaper may differ in size. Not measured.
