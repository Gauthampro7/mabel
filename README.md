<p align="center">
  <img src="docs/images/mabel.webp" width="640" alt="Mabel playing a video wallpaper, with the panel menu and preferences window">
</p>

<p align="center">
  <b>Mabel Ain't Boring Everyday Look</b>: animated video wallpapers for GNOME Shell
</p>

# Mabel

Mabel plays a video in a loop as your desktop background. It is built to stay out of your way: the video is decoded
in a separate process (never inside gnome-shell), it pauses whenever you cannot see it or should not pay for it, and
a still frame of the video becomes your normal GNOME wallpaper for the overview and the lock screen (or, if you
choose, the overview shows the video live)

## Features

- Any video GStreamer can play (mp4, webm; H.264, H.265, VP9…) as a looping background, with hardware decoding
  (VA-API) when available
- Four fit modes: fill (crop), fit (black bars), stretch and original size
- Multiple monitors: every monitor plays the video; any monitor other than the primary can show a file of its own or
  no video (the choice follows the physical monitor). Sound comes from the primary monitor
- Automatic pause when:
  - windows cover the screen (never, fullscreen only, maximized — the default — or whenever a window has focus);
  - the overview is open (or keep the video live in the overview, with GNOME's rounded corners or square ones);
  - on battery (always, or below a battery level);
  - the power profile is Power Saver;
  - the screen is locked or blank. Unlocking continues from where the video was
- Optionally restarts the video from the beginning after a long pause
- Optional sound, off by default, with fades, muted automatically while another app plays audio and silent again
  after login or unlock (unless you choose otherwise)
- A top-bar button: pause/resume, restart the video, volume slider with a mute toggle and a typed value, and a
  shortcut to the preferences
- A still frame (the middle of the video) becomes your GNOME wallpaper; your own wallpaper comes back when you turn
  Mabel off
- If the video process crashes, Mabel restarts it; if it keeps crashing, it gives up and leaves the still wallpaper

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

The preferences have three pages: **Video** (file, fit mode, sound, top-bar button), **Pausing** (pause rules) and
**About** (language, version and status). The top-bar button gives quick access to pause, restart and volume

## Languages

Mabel follows the system language and falls back to English; the **About** page lets you pick another language just
for Mabel. Available today: English and Brazilian Portuguese. Translations are welcome: see
[Translating](CONTRIBUTING.md#translating).

## Known limitations

- The live overview shows the video only on the large workspace background; the workspace thumbnails keep the
  still frame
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
