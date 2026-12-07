/*
 * FormulaWall GNOME Shell 51 Extension (Wayland)
 *
 * Architecture modeled on pedroborraz/mabel's GNOME 51 safety invariants:
 *  - Out-of-process native C GTK4/GLSL renderer via Meta.WaylandClient.new_subprocess()
 *  - Zero rendering inside gnome-shell; immediate launcher.close() to prevent lingering windows
 *  - Ordered window adoption (DESKTOP -> hide_from_window_list -> stick -> move_resize -> lower)
 *  - Focus safeguard & balanced disable_unredirect() only while topmost on primary monitor
 *  - Per-monitor pause policy (maximized/fullscreen windows, overview, battery, Power Saver)
 *  - Zero-leak disable() disconnecting all signals, timers, proxies, and subprocesses
 */

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

const TITLE_RE = /^formulawall-monitor-(\d+)$/;
const MAX_RESTARTS = 3;
const RESTART_WINDOW_MS = 60_000;

export default class FormulaWallExtension extends Extension {
    enable() {
        this._destroyed = false;
        this._settings = this.getSettings();
        this._handlers = [];
        this._clients = new Set();
        this._windows = new Map();       // Meta.Window -> {monitor: number|null}
        this._factWindows = new Set();   // Non-renderer Meta.Windows watched for maximize/fullscreen
        this._lastFocus = global.display.focus_window ?? null;
        this._focusOwner = {};
        this._unredirectInhibited = false;

        this._proc = null;
        this._stdin = null;
        this._stdout = null;
        this._rendererReady = false;
        this._restartTimes = [];
        this._restartTimer = 0;

        this._overviewOpen = Main.overview.visible;
        this._onBattery = false;
        this._powerSaver = false;
        this._playingState = new Map();  // monitor -> boolean
        this._currentInfo = {pos: 1, total: 400, topic: 'math', title: 'Loading…', pinned: false};

        this._upowerProxy = null;
        this._powerProfileProxy = null;

        this._buildPanelButton();
        this._connectShellSignals();
        this._connectPowerWatches();
        this._connectSettings();
        this._spawnRenderer();
    }

    disable() {
        this._destroyed = true;

        if (this._restartTimer) {
            GLib.source_remove(this._restartTimer);
            this._restartTimer = 0;
        }

        this._stopRenderer();
        this._setUnredirectInhibited(false);

        for (const h of this._handlers) {
            try {
                h.obj.disconnect(h.id);
            } catch {
                // already finalized
            }
        }
        this._handlers = [];
        this._windows.clear();
        this._factWindows.clear();
        this._clients.clear();
        this._playingState.clear();
        this._lastFocus = null;
        this._upowerProxy = null;
        this._powerProfileProxy = null;

        if (this._panelButton) {
            this._panelButton.destroy();
            this._panelButton = null;
        }
        this._settings = null;
    }

    // =========================================================================
    // Signal Tracking Helpers (zero-leak guarantee)
    // =========================================================================

    _connect(obj, signal, cb, owner = null) {
        const id = obj.connect(signal, cb);
        this._handlers.push({obj, id, owner});
        return id;
    }

    _disconnectOne(id) {
        const idx = this._handlers.findIndex(h => h.id === id);
        if (idx === -1) return;
        const [h] = this._handlers.splice(idx, 1);
        try {
            h.obj.disconnect(h.id);
        } catch {
            // already gone
        }
    }

    _disconnectOwner(owner) {
        this._handlers = this._handlers.filter(h => {
            if (h.owner !== owner) return true;
            try {
                h.obj.disconnect(h.id);
            } catch {
                // already gone
            }
            return false;
        });
    }

    // =========================================================================
    // Renderer Subprocess Lifecycle & Pipe IPC
    // =========================================================================

    _rendererPath() {
        return GLib.build_filenamev([this.path, 'bin', 'formulawall-renderer']);
    }

    _spawnRenderer() {
        if (this._destroyed || this._proc) return;
        const bin = this._rendererPath();
        if (!GLib.file_test(bin, GLib.FileTest.IS_EXECUTABLE)) {
            console.error(`[formulawall] renderer binary missing or not executable: ${bin}`);
            return;
        }

        const launcher = new Gio.SubprocessLauncher({
            flags: Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE,
        });
        let client;
        try {
            client = Meta.WaylandClient.new_subprocess(global.context, launcher, [bin]);
        } catch (e) {
            console.error(`[formulawall] failed to spawn renderer: ${e}`);
            return;
        } finally {
            // Critical Mabel pitfall fix: close parent's copy of client Wayland fd immediately.
            launcher.close();
        }

        const proc = client.get_subprocess();
        this._clients.add(client);
        this._proc = proc;
        this._stdin = proc.get_stdin_pipe();
        this._stdout = new Gio.DataInputStream({base_stream: proc.get_stdout_pipe()});
        this._rendererReady = false;
        this._playingState.clear();

        this._readNextStdoutLine();

        proc.wait_async(null, (p, res) => {
            try {
                p.wait_finish(res);
            } catch {
                // ignore
            }
            this._clients.delete(client);
            if (this._proc === p) {
                this._proc = null;
                this._stdin = null;
                this._stdout = null;
                this._rendererReady = false;
                this._playingState.clear();
                if (!this._destroyed)
                    this._scheduleRestart();
            }
        });
    }

    _stopRenderer() {
        const proc = this._proc;
        this._proc = null;
        this._rendererReady = false;
        if (this._stdin) {
            try {
                this._writeLineRaw(this._stdin, 'QUIT');
                this._stdin.close(null);
            } catch {
                // ignore
            }
            this._stdin = null;
        }
        if (this._stdout) {
            try {
                this._stdout.close(null);
            } catch {
                // ignore
            }
            this._stdout = null;
        }
        if (proc) {
            try {
                proc.force_exit();
            } catch {
                // ignore
            }
        }
    }

    _scheduleRestart() {
        const now = Date.now();
        this._restartTimes = this._restartTimes.filter(t => now - t < RESTART_WINDOW_MS);
        if (this._restartTimes.length >= MAX_RESTARTS) {
            console.error('[formulawall] renderer crashed too frequently; giving up');
            return;
        }
        this._restartTimes.push(now);
        const delayMs = 600 * this._restartTimes.length;
        this._restartTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._restartTimer = 0;
            if (!this._destroyed)
                this._spawnRenderer();
            return GLib.SOURCE_REMOVE;
        });
    }

    _writeLineRaw(stream, line) {
        if (!stream) return;
        const bytes = new TextEncoder().encode(`${line}\n`);
        stream.write_all(bytes, null);
    }

    _send(line) {
        if (!this._stdin || this._destroyed) return;
        try {
            this._writeLineRaw(this._stdin, line);
        } catch (e) {
            console.warn(`[formulawall] IPC write failed (${line}): ${e}`);
        }
    }

    _readNextStdoutLine() {
        const stdout = this._stdout;
        if (!stdout || this._destroyed) return;
        stdout.read_line_async(GLib.PRIORITY_DEFAULT, null, (stream, res) => {
            let line;
            try {
                const [bytes] = stream.read_line_finish_utf8(res);
                line = bytes;
            } catch {
                return;
            }
            if (line === null || this._destroyed || this._stdout !== stdout)
                return;
            this._handleRendererMessage(line.trim());
            this._readNextStdoutLine();
        });
    }

    _handleRendererMessage(line) {
        if (line === 'READY') {
            this._rendererReady = true;
            this._syncAllToRenderer();
            return;
        }
        if (line.startsWith('CURRENT\t')) {
            const parts = line.split('\t');
            if (parts.length >= 6) {
                this._currentInfo = {
                    pos: Number(parts[1]),
                    total: Number(parts[2]),
                    topic: parts[3],
                    title: parts[4],
                    pinned: parts[5] === '1',
                };
                this._updatePanelHeader();
                try {
                    this._settings.set_string(
                        'status',
                        `${this._currentInfo.pos}/${this._currentInfo.total} · ${this._currentInfo.topic} · ${this._currentInfo.title}`
                    );
                } catch {
                    // ignore
                }
            }
        }
    }

    _syncAllToRenderer() {
        if (!this._rendererReady) return;
        const nMon = Math.max(1, global.display.get_n_monitors());
        this._send(`TOPIC ${this._settings.get_string('topic')}`);
        this._send(`FPS ${this._settings.get_int('fps')}`);
        this._send(`ROTATE ${this._settings.get_int('rotate-seconds')}`);
        this._send(`PIN ${this._settings.get_boolean('pinned') ? 1 : 0}`);
        this._send(`MONITORS ${nMon}`);
        this._playingState.clear();
        this._recomputePausePolicy();
    }

    // =========================================================================
    // GNOME Shell 51 Window Adoption, Focus Safeguard & Direct Scanout Balance
    // =========================================================================

    _connectShellSignals() {
        const display = global.display;
        this._setLastFocus(display.focus_window ?? null);

        this._connect(display, 'window-created', (_d, win) => {
            this._onWindowCreated(win);
            this._watchWindowFacts(win);
            this._recomputePausePolicy();
        });
        this._connect(display, 'notify::focus-window', () => {
            this._onFocusChanged();
            this._recomputePausePolicy();
        });
        this._connect(display, 'restacked', () => {
            this._updateUnredirect();
            this._recomputePausePolicy();
        });
        for (const sig of ['window-entered-monitor', 'window-left-monitor', 'in-fullscreen-changed']) {
            this._connect(display, sig, () => this._recomputePausePolicy());
        }
        this._connect(global.workspace_manager, 'active-workspace-changed', () => {
            this._updateUnredirect();
            this._recomputePausePolicy();
        });
        this._connect(global.backend.get_monitor_manager(), 'monitors-changed', () => {
            this._onMonitorsChanged();
        });

        this._connect(Main.overview, 'showing', () => {
            this._overviewOpen = true;
            this._recomputePausePolicy();
        });
        this._connect(Main.overview, 'hidden', () => {
            this._overviewOpen = false;
            this._recomputePausePolicy();
        });

        for (const win of display.list_all_windows())
            this._watchWindowFacts(win);
    }

    _isOwned(win) {
        for (const c of this._clients) {
            if (c.owns_window(win)) return true;
        }
        return false;
    }

    _onWindowCreated(win) {
        if (this._windows.has(win) || !this._isOwned(win)) return;
        const state = {monitor: null};
        this._windows.set(win, state);
        this._connect(win, 'unmanaged', () => this._forgetWindow(win), win);

        if (!this._tryAdopt(win, state)) {
            const id = this._connect(win, 'notify::title', () => {
                if (this._tryAdopt(win, state))
                    this._disconnectOne(id);
            }, win);
        }
    }

    _tryAdopt(win, state) {
        const m = TITLE_RE.exec(win.get_title() ?? '');
        if (!m) return false;
        state.monitor = Number(m[1]);
        this._adoptWindow(win, state.monitor);
        this._updateUnredirect();

        const shownId = this._connect(win, 'shown', () => {
            this._disconnectOne(shownId);
            this._adoptWindow(win, state.monitor);
            this._updateUnredirect();
        }, win);
        return true;
    }

    _adoptWindow(win, monitorIdx) {
        win.set_type(Meta.WindowType.DESKTOP);
        win.hide_from_window_list();
        win.stick();
        this._fitWindow(win, monitorIdx);
    }

    _fitWindow(win, monitorIdx) {
        if (monitorIdx === null || monitorIdx < 0 || monitorIdx >= global.display.get_n_monitors())
            return;
        const geo = global.display.get_monitor_geometry(monitorIdx);
        win.move_resize_frame(false, geo.x, geo.y, geo.width, geo.height);
        win.lower();
    }

    _forgetWindow(win) {
        this._disconnectOwner(win);
        this._windows.delete(win);
        this._updateUnredirect();
    }

    _onMonitorsChanged() {
        for (const [win, state] of this._windows) {
            if (state.monitor !== null)
                this._fitWindow(win, state.monitor);
        }
        this._updateUnredirect();
        if (this._rendererReady) {
            this._send(`MONITORS ${Math.max(1, global.display.get_n_monitors())}`);
            this._playingState.clear();
            this._recomputePausePolicy();
        }
    }

    _updateUnredirect() {
        if (this._destroyed) return;
        let want = false;
        if (this._windows.size > 0) {
            const active = global.workspace_manager.get_active_workspace();
            const primary = global.display.get_primary_monitor();
            const stack = global.display.sort_windows_by_stacking(global.display.list_all_windows());
            for (let i = stack.length - 1; i >= 0; i--) {
                const w = stack[i];
                if (w.is_override_redirect() || w.get_monitor() !== primary ||
                    !w.located_on_workspace(active) || !w.showing_on_its_workspace())
                    continue;
                want = this._windows.get(w)?.monitor != null;
                break;
            }
        }
        this._setUnredirectInhibited(want);
    }

    _setUnredirectInhibited(want) {
        if (want === this._unredirectInhibited) return;
        this._unredirectInhibited = want;
        if (want)
            global.compositor.disable_unredirect();
        else
            global.compositor.enable_unredirect();
    }

    _onFocusChanged() {
        const focused = global.display.focus_window;
        if (focused && this._windows.get(focused)?.monitor != null) {
            const time = global.get_current_time();
            const last = this._lastFocus;
            if (last && last.located_on_workspace(global.workspace_manager.get_active_workspace()) &&
                last.showing_on_its_workspace()) {
                last.activate(time);
            }
            if (global.display.focus_window === focused)
                global.display.unset_input_focus(time);
            return;
        }
        this._setLastFocus(focused ?? null);
    }

    _setLastFocus(win) {
        this._disconnectOwner(this._focusOwner);
        this._lastFocus = win;
        if (win && !this._windows.has(win)) {
            this._connect(win, 'unmanaging', () => {
                this._lastFocus = null;
            }, this._focusOwner);
        }
    }

    // =========================================================================
    // Pause Policy Engine (Per-Monitor, Zero-Wakeup When Covered)
    // =========================================================================

    _watchWindowFacts(win) {
        if (this._factWindows.has(win) || this._isOwned(win)) return;
        this._factWindows.add(win);
        for (const sig of [
            'notify::maximized-horizontally',
            'notify::maximized-vertically',
            'notify::fullscreen',
            'notify::minimized',
            'workspace-changed',
        ]) {
            this._connect(win, sig, () => this._recomputePausePolicy(), win);
        }
        this._connect(win, 'unmanaged', () => {
            this._disconnectOwner(win);
            this._factWindows.delete(win);
            this._recomputePausePolicy();
        }, win);
    }

    _connectPowerWatches() {
        // UPower OnBattery
        Gio.DBusProxy.new_for_bus(
            Gio.BusType.SYSTEM,
            Gio.DBusProxyFlags.NONE,
            null,
            'org.freedesktop.UPower',
            '/org/freedesktop/UPower',
            'org.freedesktop.UPower',
            null,
            (_src, res) => {
                if (this._destroyed) return;
                try {
                    const proxy = Gio.DBusProxy.new_for_bus_finish(res);
                    this._upowerProxy = proxy;
                    const readBatt = () => {
                        const v = proxy.get_cached_property('OnBattery');
                        this._onBattery = v ? v.get_boolean() : false;
                        this._recomputePausePolicy();
                    };
                    this._connect(proxy, 'g-properties-changed', readBatt);
                    readBatt();
                } catch {
                    // UPower unavailable
                }
            }
        );

        // power-profiles-daemon ActiveProfile
        Gio.DBusProxy.new_for_bus(
            Gio.BusType.SYSTEM,
            Gio.DBusProxyFlags.NONE,
            null,
            'org.freedesktop.UPower.PowerProfiles',
            '/org/freedesktop/UPower/PowerProfiles',
            'org.freedesktop.UPower.PowerProfiles',
            null,
            (_src, res) => {
                if (this._destroyed) return;
                try {
                    const proxy = Gio.DBusProxy.new_for_bus_finish(res);
                    this._powerProfileProxy = proxy;
                    const readProf = () => {
                        const v = proxy.get_cached_property('ActiveProfile');
                        this._powerSaver = v ? v.get_string()[0] === 'power-saver' : false;
                        this._recomputePausePolicy();
                    };
                    this._connect(proxy, 'g-properties-changed', readProf);
                    readProf();
                } catch {
                    // PowerProfiles unavailable
                }
            }
        );
    }

    _recomputePausePolicy() {
        if (!this._rendererReady || this._destroyed) return;

        const manualPaused = this._settings.get_boolean('manual-paused');
        const pauseOverview = this._settings.get_boolean('pause-in-overview') && this._overviewOpen;
        const pauseBattery = this._settings.get_boolean('pause-on-battery') && this._onBattery;
        const pauseSaver = this._settings.get_boolean('pause-on-power-saver') && this._powerSaver;
        const globalPause = manualPaused || pauseOverview || pauseBattery || pauseSaver;

        const mode = this._settings.get_string('pause-on-windows');
        const activeWs = global.workspace_manager.get_active_workspace();
        const focusWin = global.display.focus_window;
        const nMon = Math.max(1, global.display.get_n_monitors());

        const covered = new Set();
        if (!globalPause && mode !== 'never') {
            for (const w of global.display.list_all_windows()) {
                if (this._isOwned(w) || w.get_window_type() === Meta.WindowType.DESKTOP)
                    continue;
                if (w.is_override_redirect() || !w.located_on_workspace(activeWs) || !w.showing_on_its_workspace())
                    continue;
                const hit =
                    (mode === 'fullscreen' && w.is_fullscreen()) ||
                    (mode === 'maximized' && (w.is_fullscreen() || w.is_maximized())) ||
                    (mode === 'focused' && w === focusWin);
                if (hit)
                    covered.add(w.get_monitor());
            }
        }

        for (let m = 0; m < nMon; m++) {
            const shouldPlay = !globalPause && !covered.has(m);
            if (this._playingState.get(m) !== shouldPlay) {
                this._playingState.set(m, shouldPlay);
                this._send(`${shouldPlay ? 'PLAY' : 'PAUSE'} ${m}`);
            }
        }
    }

    // =========================================================================
    // Settings & CLI Command Channel
    // =========================================================================

    _connectSettings() {
        this._connect(this._settings, 'changed::topic', () => {
            this._send(`TOPIC ${this._settings.get_string('topic')}`);
            this._refreshMenuCheckmarks();
        });
        this._connect(this._settings, 'changed::fps', () => {
            this._send(`FPS ${this._settings.get_int('fps')}`);
            this._refreshMenuCheckmarks();
        });
        this._connect(this._settings, 'changed::rotate-seconds', () => {
            this._send(`ROTATE ${this._settings.get_int('rotate-seconds')}`);
            this._refreshMenuCheckmarks();
        });
        this._connect(this._settings, 'changed::pinned', () => {
            const p = this._settings.get_boolean('pinned');
            this._send(`PIN ${p ? 1 : 0}`);
            if (this._pinSwitch) this._pinSwitch.setToggleState(p);
        });
        for (const key of ['manual-paused', 'pause-on-windows', 'pause-in-overview',
            'pause-on-battery', 'pause-on-power-saver']) {
            this._connect(this._settings, `changed::${key}`, () => {
                if (this._pauseSwitch)
                    this._pauseSwitch.setToggleState(this._settings.get_boolean('manual-paused'));
                this._recomputePausePolicy();
            });
        }
        this._connect(this._settings, 'changed::command', () => {
            const raw = this._settings.get_string('command');
            const sep = raw.indexOf(':');
            if (sep === -1) return;
            const cmd = raw.slice(sep + 1).trim();
            if (cmd) this._send(cmd);
        });
    }

    // =========================================================================
    // Top-Bar Quick Control Menu
    // =========================================================================

    _buildPanelButton() {
        const button = new PanelMenu.Button(0.5, 'FormulaWall', false);
        const label = new St.Label({
            text: '∑',
            y_align: Clutter.ActorAlign.CENTER,
            style: 'font-weight: 700; font-size: 14px; padding: 0 4px;',
        });
        button.add_child(label);

        const menu = button.menu;

        this._headerItem = new PopupMenu.PopupMenuItem('FormulaWall', {reactive: false});
        this._headerItem.label.style = 'font-weight: 600;';
        menu.addMenuItem(this._headerItem);
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const nextItem = new PopupMenu.PopupMenuItem('Next Formula');
        nextItem.connect('activate', () => this._send('NEXT'));
        menu.addMenuItem(nextItem);

        const prevItem = new PopupMenu.PopupMenuItem('Previous Formula');
        prevItem.connect('activate', () => this._send('PREV'));
        menu.addMenuItem(prevItem);

        this._pinSwitch = new PopupMenu.PopupSwitchMenuItem(
            'Pin Current Formula',
            this._settings.get_boolean('pinned')
        );
        this._pinSwitch.connect('toggled', (_item, state) => {
            this._settings.set_boolean('pinned', state);
        });
        menu.addMenuItem(this._pinSwitch);

        this._pauseSwitch = new PopupMenu.PopupSwitchMenuItem(
            'Pause Animation',
            this._settings.get_boolean('manual-paused')
        );
        this._pauseSwitch.connect('toggled', (_item, state) => {
            this._settings.set_boolean('manual-paused', state);
        });
        menu.addMenuItem(this._pauseSwitch);

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // Topic submenu
        this._topicItems = new Map();
        const topicSub = new PopupMenu.PopupSubMenuMenuItem('Topic');
        for (const [val, name] of [
            ['all', 'All (Math & Physics)'],
            ['math', 'Mathematics'],
            ['physics', 'Physics'],
        ]) {
            const item = new PopupMenu.PopupMenuItem(name);
            item.connect('activate', () => this._settings.set_string('topic', val));
            topicSub.menu.addMenuItem(item);
            this._topicItems.set(val, item);
        }
        menu.addMenuItem(topicSub);

        // FPS submenu
        this._fpsItems = new Map();
        const fpsSub = new PopupMenu.PopupSubMenuMenuItem('Animation FPS');
        for (const [val, name] of [
            [0, 'Static (0 FPS — 0% GPU)'],
            [20, 'Eco (20 FPS)'],
            [30, 'Smooth (30 FPS)'],
            [60, 'Fluid (60 FPS)'],
        ]) {
            const item = new PopupMenu.PopupMenuItem(name);
            item.connect('activate', () => this._settings.set_int('fps', val));
            fpsSub.menu.addMenuItem(item);
            this._fpsItems.set(val, item);
        }
        menu.addMenuItem(fpsSub);

        // Rotation submenu
        this._rotItems = new Map();
        const rotSub = new PopupMenu.PopupSubMenuMenuItem('Auto-Rotate');
        for (const [val, name] of [
            [300, 'Every 5 minutes'],
            [900, 'Every 15 minutes'],
            [1800, 'Every 30 minutes'],
            [3600, 'Every 60 minutes'],
            [0, 'Manual only'],
        ]) {
            const item = new PopupMenu.PopupMenuItem(name);
            item.connect('activate', () => this._settings.set_int('rotate-seconds', val));
            rotSub.menu.addMenuItem(item);
            this._rotItems.set(val, item);
        }
        menu.addMenuItem(rotSub);

        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const reloadItem = new PopupMenu.PopupMenuItem('Reload formulas.tsv');
        reloadItem.connect('activate', () => this._send('RELOAD'));
        menu.addMenuItem(reloadItem);

        this._panelButton = button;
        Main.panel.addToStatusArea('formulawall', button, -1, 'right');
        this._refreshMenuCheckmarks();
    }

    _updatePanelHeader() {
        if (!this._headerItem) return;
        const c = this._currentInfo;
        const pin = c.pinned ? ' [Pinned]' : '';
        this._headerItem.label.text = `${c.title} (${c.pos}/${c.total})${pin}`;
    }

    _refreshMenuCheckmarks() {
        const curTopic = this._settings.get_string('topic');
        for (const [val, item] of this._topicItems)
            item.setOrnament(val === curTopic ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);

        const curFps = this._settings.get_int('fps');
        for (const [val, item] of this._fpsItems)
            item.setOrnament(val === curFps ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);

        const curRot = this._settings.get_int('rotate-seconds');
        for (const [val, item] of this._rotItems)
            item.setOrnament(val === curRot ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
    }
}
