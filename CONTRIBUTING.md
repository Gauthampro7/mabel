# Contributing to Mabel

Thanks for your interest. This guide covers the development setup, the checks every change must pass, and the
conventions of the project. Read [`docs/architecture.md`](docs/architecture.md) before changing how things fit
together, and the section of [`docs/pitfalls.md`](docs/pitfalls.md) for the area you are touching.

## Golden rule: never test on your real session

Mabel runs inside gnome-shell. A broken build can freeze your desktop or leave your wallpaper changed. Develop and
test in the **isolated nested Shell** (`tools/devkit.sh`, `tools/shell-test.sh`): its dconf, extensions and cache
live in `.sandbox/` and it runs under its own `dbus-run-session`. Setting `XDG_CONFIG_HOME` alone does **not**
isolate gsettings or `gnome-extensions` from your session.

## Setup

Build tools (Node, `tsc`, ESLint) live in a toolbox, not on the host. The extension itself runs on the host, in the
nested Shell, with the host's `gjs` and GStreamer.

```sh
toolbox create mabel-dev
toolbox run -c mabel-dev sudo dnf install -y nodejs npm libatomic glib2-devel zip
tools/dev.sh npm install
```

`tools/dev.sh <command…>` runs a command inside the toolbox, from the repository root.

Host packages for running the extension and the tests: `gjs`, `gstreamer1-plugin-gtk4`, and the GStreamer plugins
for your videos. The sound tests also need `x264enc` and `avdec_h264` (on Fedora, from RPM Fusion:
`gstreamer1-plugins-ugly` and `ffmpeg-libs`).

## Build and check

| Command | What it does |
|---|---|
| `tools/dev.sh npm run build` | Compiles to `build/mabel@pedroborraz.github.io/` (tsc + metadata + schemas) |
| `tools/dev.sh npm run lint` | ESLint, including the layer boundaries (only `compat/` may import Shell modules) |
| `tools/dev.sh npm run typecheck` | `tsc --noEmit` for the extension and the tests |
| `tools/test.sh [filter]` | Builds the unit tests and runs them with the host `gjs` |
| `tools/shell-test.sh` | Integration probe in a headless nested Shell (~60 s); passes only with `DONE pass=N fail=0` and no `JS ERROR` |
| `tools/dev.sh tools/pack.sh` | Builds the extension zip in `dist/`; `tests/pack/pack.test.sh` checks its contents |
| `tools/ci-local.sh` | Runs the CI (`tools/ci.sh`) in a clean `fedora:45` container with podman |

The CI on GitHub runs lint, typecheck, unit tests and the zip check. The nested Shell probe needs a host Shell and
runs only locally: run `tools/shell-test.sh` before opening a pull request that touches the extension.

## Trying it by hand

```sh
tools/devkit.sh /path/to/video.mp4      # opens a nested GNOME Shell window with Mabel enabled
tools/devkit-prefs.sh                   # opens Mabel's preferences inside that nested Shell
tools/measure.sh [seconds]              # CPU/GPU of the nested Shell and the renderer (behavior only)
```

Logs: `.sandbox/devkit/shell.log` and `.sandbox/shell-test/shell.log`, with the prefixes `[mabel]` (extension),
`[mabel-renderer]` and `[mabel-probe]`.

The nested Shell has no real vblank, so its CPU numbers are not valid for the performance criteria. Two tools
measure on the **real session** and should only be used when you mean to:

- `tools/renderer-cpu.sh [seconds]` only reads `/proc` and `/sys` of the running renderer.
- `tools/frame-probe.sh install <video> | run | clean` installs Mabel and a probe extension into your session,
  measures frame timing and restores your settings afterwards. `FRAME_PROBE_DRY_RUN=1` prints what it would do.
  Read the script header first.

## Conventions

- TypeScript compiled with plain `tsc` (ESM, no bundler, no minification): the published JS must stay readable.
- Identifiers and code comments in English. Comments explain **why**, not what.
- `core/` and the renderer logic are developed test-first. Shell behavior is covered by scenarios in
  `tests/shell/probe/`.
- Keep the [invariants](docs/architecture.md#invariants). In particular: nothing decodes media inside gnome-shell,
  and `disable()` cleans up everything.
- Small commits in the Conventional Commits style (`feat:`, `fix:`, `docs:`, `test:`…).
- License: GPL-2.0-or-later. By contributing you agree that your contribution is licensed under it.
