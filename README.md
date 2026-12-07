> **FormulaWall Fork**: This fork of [**pedroborraz/mabel**](https://github.com/pedroborraz/mabel) adds [**FormulaWall**](formulawall/README.md) — an ultra-optimized native C11 GTK4/OpenGL live educational wallpaper for GNOME Shell 51 (Wayland) featuring a 400-entry verified Mathematics & Physics knowledge deck, 6 single-pass GPU mathematical visualizers, 1.7–2.0% CPU at 30 FPS (0.00% CPU paused), a dual-monitor fractional-scale FBO fix, and global hotkeys (`Ctrl+Super+Left/Right/P/Space`). All upstream Mabel history and code remain intact below; huge credit to [@pedroborraz](https://github.com/pedroborraz) for Mabel's rock-solid GNOME Shell 51 Wayland architecture.
>
> See [**`formulawall/README.md`**](formulawall/README.md) for FormulaWall architecture, benchmarks, installation, and CLI/hotkey docs.

---

<p align="center">
  <img src="docs/images/mabel_ascii.webp" width="640" alt="Mabel drawing a video wallpaper as glowing ASCII characters">
</p>

<p align="center">
  <b>Mabel Ain't Boring Everyday Look</b>: animated video wallpapers for GNOME Shell
</p>

# Mabel

Mabel plays a video in a loop as your desktop background. The video is decoded in a separate process, it pauses whenever you cannot see it!

Mabel can also turn any video into **ASCII art**: the picture is redrawn as glowing text characters, live, on your
desktop (see [ASCII mode](#ascii-mode))

## Features

- **ASCII mode**: draws the video as glowing text characters. You can adjust the character size and the glow, and
  optionally show faint characters in dark areas. It runs entirely on the GPU, and the still wallpaper gets the same
  look (details [below](#ascii-mode))
- Any video GStreamer can play (mp4, webm, H.264, H.265, VP9…) loops as your background, with hardware decoding
  (VA-API) when available
- Four fit modes: fill (crop), fit (black bars), stretch and original size
- Multiple monitors: every monitor plays the video, and any monitor other than the primary can show its own file or
  no video (the choice follows the physical monitor). Sound comes from the primary monitor
- Automatic pause when:
  - windows cover the screen (maximized by default, or choose never, fullscreen only or whenever a window has focus)
  - the overview is open (or keep the video live in the overview, with GNOME's rounded corners or square ones)
  - running on battery (always, or below a chosen battery level)
  - the power profile is Power Saver
  - the screen is locked or blank. Unlocking picks up where the video left off
- Optionally restarts the video from the beginning after a long pause
- Optional sound, off by default, with fades. It mutes itself while another app plays audio and goes silent again
  after login or unlock (unless you choose otherwise)
- A top-bar button to pause/resume, restart the video, set the volume (a slider with a mute toggle and a typed value)
  and open the preferences
- A still frame from the middle of the video becomes your GNOME wallpaper, and your own wallpaper comes back when you
  turn Mabel off
- If the video process crashes, Mabel restarts it. If it keeps crashing, Mabel gives up and leaves the still wallpaper

## ASCII mode

Turn on **ASCII mode** in the **Video** page of the preferences and the video is drawn with real font letters
(Go Mono) instead of pixels: each character is picked by the brightness of its patch of the picture, tinted with that
patch's color, and surrounded by a soft glow. It follows the video live, in every fit mode and on every monitor, and
the still frame that becomes your GNOME wallpaper gets the same treatment.

| Setting | What it does |
|---|---|
| Character size | From fine (small letters, closer to the original picture) to large (bold, readable text) |
| Glow | The halo around bright areas, from none to strong |
| Characters in dark areas | Off (default): dark areas stay black. On: faint characters fill them |

All three change live, while the video plays. The letters keep the same size on screen whatever the video resolution.

Things to know:

- It costs more than the plain video, mostly GPU work. The preferences say "Uses more GPU" on the row
- It turns off the *Save CPU* option (graphics offload) while it is on, because the effect needs the frames in GPU
  memory rather than handed straight to the screen
- It needs no extra package (the OpenGL elements come with GStreamer's base plugins). If the effect cannot start
  anyway, for example because OpenGL is unavailable, Mabel plays the plain video and the preferences say so

## Requirements

- GNOME Shell **51**, on **Wayland**
- The GTK 4 GStreamer sink. On Fedora:

  ```sh
  sudo dnf install gstreamer1-plugin-gtk4
  ```

  Without it Mabel cannot play video: it leaves your wallpaper untouched and says so in its preferences
- Recommended: VA-API hardware decoding for your video's codec. Without it the video is decoded by the CPU, which
  costs much more; the preferences show a warning when that happens

## Installation

Mabel is not on extensions.gnome.org yet. Install it from a release:

1. Download `mabel@pedroborraz.github.io.shell-extension.zip` from the
   [latest release](https://github.com/pedroborraz/mabel/releases/latest)
2. Install it:

   ```sh
   gnome-extensions install --force mabel@pedroborraz.github.io.shell-extension.zip
   ```

3. Log out and log back in (on Wayland, GNOME Shell only loads new extensions at login)
4. Enable it, then pick a video in its preferences:

   ```sh
   gnome-extensions enable mabel@pedroborraz.github.io
   gnome-extensions prefs mabel@pedroborraz.github.io
   ```

### Development builds

Every push to `main` builds a zip with the version `1.0 dev <commit>`. To try the latest changes before a release,
download it from
[nightly.link](https://nightly.link/pedroborraz/mabel/workflows/ci/main/extension-zip.zip) (no GitHub login needed).
The download is a zip that contains the extension zip, so unzip it once and install the inner file as above. These
builds are unstable, so use a release unless you want to test new changes.

To build from source, see [CONTRIBUTING.md](CONTRIBUTING.md)

## Usage

The preferences have three pages: **Video** (file, fit mode, ASCII mode, sound, top-bar button), **Pausing** (pause rules) and
**About** (language, version and status). The top-bar button gives quick access to pause, restart and volume

## Languages

Mabel follows the system language and falls back to English; the **About** page lets you pick another language just
for Mabel. Available today: English and Brazilian Portuguese. Translations are welcome: see
[Translating](CONTRIBUTING.md#translating).

## Known limitations

- ASCII mode uses more GPU than the plain video
- No X11 support
- Only GNOME Shell 51 is supported

## Privacy

Mabel sends nothing over the network. Besides your video file, it only reads the battery and power profile
(UPower) and whether another app is playing audio (MPRIS), all locally over D-Bus. The extension and its renderer
talk over a private, same-user connection, never the session bus

## How Mabel was built

Mabel started as a study of how to drive an AI coding agent (Claude Code) through a real project, from design to
tests and review, as groundwork for a training course. The story is told, in Portuguese, in
[docs/sobre-o-projeto.md](docs/sobre-o-projeto.md). Technical documentation:
[docs/architecture.md](docs/architecture.md) and [docs/pitfalls.md](docs/pitfalls.md)

## Credits

Mabel was inspired by [Hanabi](https://github.com/jeffshee/gnome-ext-hanabi), which gave me the original idea
and the starting point for its architecture

## License

[GPL-2.0-or-later](LICENSE)
