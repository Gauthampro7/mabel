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
| `tools/update-po.sh` | Regenerates `po/mabel.pot` from the `_('…')` calls and merges it into each `po/*.po` |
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

## Translating

Translations are standard gettext `.po` files in `po/`; Mabel reads them itself (see
[pitfalls](docs/pitfalls.md#translations)). The extension follows the system language, falls back to English, and
the **About** page has a language selector. No build tools are needed to translate.

**A new language:**

1. Copy `po/mabel.pot` to `po/<code>.po`, where `<code>` is your language code as the system names it (`de`, `fr`,
   `pt_BR`…). `msginit -l <code> -i po/mabel.pot -o po/<code>.po` does the same and fills the header.
2. Fill every `msgstr` (Poedit or any text editor). The first entry, `msgctxt "language-name"`, is the name of your
   language in your language (e.g. `Deutsch`): it is what the language selector shows.
3. Keep the `{placeholders}` (e.g. `{decoder}`) exactly as they are; they are replaced at run time. Do not use `&`
   or `<` (some labels are read as markup, others are not): write "and" instead.
4. Check it: `tools/test.sh pot` (every `.po` must parse and keep its placeholders). To see it, build the extension,
   open the devkit (`tools/devkit.sh <video>`) and pick your language in the preferences.
5. Open a pull request with the new `po/<code>.po`.

**Updating a translation:** run `tools/update-po.sh` (needs `msgmerge` from the `gettext` package) and fill the new
empty `msgstr` entries. Empty and `#, fuzzy` entries show the English text.

**Adding a string to the code:** wrap it in `_('…')` (from `src/common/i18n.ts`) with a single-quoted literal, and
`{name}` plus `format()` for variable parts. Then run `tools/update-po.sh`: the unit tests fail while `po/mabel.pot`
is stale. Strings in tables that are built when a module loads must be built inside a function, so `_()` runs after
the language is chosen.

## Conventions

- TypeScript compiled with plain `tsc` (ESM, no bundler, no minification): the published JS must stay readable.
- Identifiers and code comments in English. Comments explain **why**, not what.
- `core/` and the renderer logic are developed test-first. Shell behavior is covered by scenarios in
  `tests/shell/probe/`.
- Keep the [invariants](docs/architecture.md#invariants). In particular: nothing decodes media inside gnome-shell,
  and `disable()` cleans up everything.
- Small commits in the Conventional Commits style (`feat:`, `fix:`, `docs:`, `test:`…).
- License: GPL-2.0-or-later. By contributing you agree that your contribution is licensed under it.
