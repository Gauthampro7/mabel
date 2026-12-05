import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';
import type {Logger} from '../../common/log.js';
import type {MonitorInfo} from '../../core/monitors.js';
import {monitorIds} from '../../common/monitor-id.js';
import type {Spawned} from '../../core/supervisor.js';
import type {WindowFacts} from '../../core/pause-policy.js';
import {clampVolume, parseVolumeInput} from '../../core/volume.js';
import type {PanelActions, PanelButton, PanelPlacement, ShellCompat} from '../shell-compat.js';
import {_} from '../../common/i18n.js';
import {LiveOverview, liveOverviewSupported} from './live-overview.js';

const TITLE_RE = /^mabel-monitor-(\d+)$/;

interface Emitter {
    connect(signal: string, cb: (...args: never[]) => void): number;
    disconnect(id: number): void;
}

interface TrackedWindow {
    monitor: number | null; // null until the title matches
    warnedTitle: boolean;
}

export class Gnome51Compat implements ShellCompat {
    private readonly log: Logger;
    private readonly clients = new Set<Meta.WaylandClient>();
    private readonly windows = new Map<Meta.Window, TrackedWindow>();
    // Every connected handler lives here, so destroy() cannot miss one.
    private handlers: Array<{obj: Emitter; id: number; owner: object | null}> = [];
    private lastFocus: Meta.Window | null = null;
    private readonly focusOwner = {};
    private monitorsCbs: Array<() => void> = [];
    private windowsCbs: Array<(windows: WindowFacts[]) => void> = [];
    // Windows that already carry the per-window fact signals (never the renderer's own windows).
    private readonly factWindows = new Set<Meta.Window>();
    private factsStarted = false;
    // True while this compat holds one global.compositor.disable_unredirect() (a counter in Mutter).
    private unredirectInhibited = false;
    private started = false;
    private destroyed = false;
    private readonly panelButtons = new Set<PanelButton>();
    private liveOverview: LiveOverview | null = null;

    constructor(log: Logger) {
        this.log = log;
    }

    missingApis(): string[] {
        const missing: string[] = [];
        const wc = Meta.WaylandClient as unknown as {
            new_subprocess?: unknown; prototype?: {owns_window?: unknown};
        };
        const win = Meta.Window as unknown as {
            prototype?: {set_type?: unknown; hide_from_window_list?: unknown};
        };
        if (typeof wc.new_subprocess !== 'function')
            missing.push('Meta.WaylandClient.new_subprocess');
        if (typeof wc.prototype?.owns_window !== 'function')
            missing.push('Meta.WaylandClient.prototype.owns_window');
        if (typeof win.prototype?.set_type !== 'function')
            missing.push('Meta.Window.prototype.set_type');
        if (typeof win.prototype?.hide_from_window_list !== 'function')
            missing.push('Meta.Window.prototype.hide_from_window_list');
        return missing;
    }

    monitors(): MonitorInfo[] {
        const display = global.display;
        // The physical monitor behind each logical one (index = Meta.LogicalMonitor number). A mirrored logical
        // monitor has several: the first one names it. Ids are computed over every connected monitor at once,
        // so two identical models without a serial still get distinct ids.
        const physical = new Map<number, Meta.Monitor>();
        for (const logical of global.backend.get_monitor_manager().get_logical_monitors() ?? []) {
            const first = logical.get_monitors()[0];
            if (first)
                physical.set(logical.get_number(), first);
        }
        const all = [...physical.values()];
        const ids = monitorIds(all.map(m => ({connector: m.get_connector() ?? '', vendor: m.get_vendor() ?? '',
            product: m.get_product() ?? '', serial: m.get_serial() ?? ''})));
        const out: MonitorInfo[] = [];
        for (let i = 0; i < display.get_n_monitors(); i++) {
            const g = display.get_monitor_geometry(i);
            const mon = physical.get(i);
            out.push({index: i, id: mon ? ids[all.indexOf(mon)] : '', name: mon?.get_display_name() ?? '',
                x: g.x, y: g.y, width: g.width, height: g.height, scale: display.get_monitor_scale(i)});
        }
        return out;
    }

    primaryMonitorIndex(): number {
        return global.display.get_primary_monitor();
    }

    isLocked(): boolean {
        return (Main.sessionMode as unknown as {isLocked: boolean}).isLocked;
    }

    spawnRenderer(argv: string[]): Spawned {
        if (this.destroyed)
            throw new Error('[mabel] compat destroyed');
        this.ensureStarted();
        const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.NONE});
        let client: Meta.WaylandClient;
        try {
            client = Meta.WaylandClient.new_subprocess(global.context, launcher, argv);
        } finally {
            // The launcher keeps the parent's copy of the client end of the Wayland socketpair
            // (take_fd) until it is closed or garbage-collected. Left open, Mutter never sees the
            // renderer hang up when it dies, and its window lingers until the next GC.
            launcher.close();
        }
        const proc = client.get_subprocess();
        this.clients.add(client);

        const exited = new Promise<number>(resolve => {
            proc.wait_async(null, (_p, res) => {
                try {
                    proc.wait_finish(res);
                } catch (e) {
                    this.log.warn(`wait_finish failed: ${e}`);
                }
                this.clients.delete(client);
                resolve(proc.get_if_signaled() ? 128 + proc.get_term_sig() : proc.get_exit_status());
            });
        });
        let exitedFlag = false;
        void exited.then(() => { exitedFlag = true; });

        return {
            pid: Number(proc.get_identifier()),
            exited,
            kill: () => {
                if (!exitedFlag)
                    proc.force_exit();
            },
        };
    }

    watchMonitors(cb: () => void): void {
        if (this.destroyed)
            return;
        this.monitorsCbs.push(cb);
        this.ensureStarted();
    }

    watchWindows(cb: (windows: WindowFacts[]) => void): void {
        if (this.destroyed)
            return;
        this.windowsCbs.push(cb);
        this.ensureStarted();
        this.startFacts();
        this.runWindowsCb(cb);
    }

    watchOverview(cb: (visible: boolean) => void): void {
        if (this.destroyed)
            return;
        const safe = (visible: boolean): void => {
            try {
                cb(visible);
            } catch (e) {
                this.log.error(`overview callback failed: ${String(e)}`);
            }
        };
        const overview = Main.overview;
        this.connect(overview, 'showing', (() => safe(true)) as never);
        this.connect(overview, 'hidden', (() => safe(false)) as never);
        safe(overview.visible);
    }

    liveOverviewSupported(): boolean {
        return liveOverviewSupported();
    }

    setLiveOverview(mode: {rounded: boolean} | null): void {
        if (this.destroyed || !liveOverviewSupported())
            return;
        if (!this.liveOverview) {
            if (mode === null)
                return;
            const live = new LiveOverview(this.log, m => this.rendererActor(m));
            this.liveOverview = live;
            this.ensureStarted();
            this.connect(Main.overview, 'showing', (() => live.refresh()) as never);
            this.connect(Main.overview, 'hidden', (() => live.refresh()) as never);
        }
        this.liveOverview.setMode(mode);
    }

    private rendererActor(monitor: number): Clutter.Actor | null {
        for (const [win, state] of this.windows) {
            if (state.monitor === monitor)
                return win.get_compositor_private() as Clutter.Actor | null;
        }
        return null;
    }

    addPanelButton(actions: PanelActions, placement: PanelPlacement): PanelButton {
        if (this.destroyed)
            throw new Error('[mabel] compat destroyed');
        const button = new PanelMenu.Button(0.5, 'Mabel', false);
        const icon = new St.Icon({icon_name: 'video-x-generic-symbolic', style_class: 'system-status-icon'});
        button.add_child(icon);
        const toggle = new PopupMenu.PopupMenuItem(_('Pause'));
        const restart = new PopupMenu.PopupMenuItem(_('Restart video'));
        const prefs = new PopupMenu.PopupMenuItem(_('Preferences'));
        const run = (name: string, fn: () => void): void => {
            // Runs in a Clutter signal callback: must not throw.
            try {
                fn();
            } catch (e) {
                this.log.error(`panel-button ${name}: ${String(e)}`);
            }
        };
        toggle.connect('activate', () => run('toggle', actions.onTogglePause));
        restart.connect('activate', () => run('restart', actions.onRestart));
        prefs.connect('activate', () => run('preferences', actions.onPreferences));

        // Volume row, the Shell's QuickSlider idiom: "(speaker) ====o====  50%". Not activatable (and not hoverable),
        // so using it never closes the menu. A slider is as wide as the room left, so it does not widen the menu.
        // The speaker toggles sound-enabled; clicking the value swaps it for a field to type an exact volume.
        const volumeRow = new PopupMenu.PopupBaseMenuItem({
            activate: false, can_focus: false, hover: false, reactive: true, style_class: 'mabel-slider-row',
        });
        // PopupBaseMenuItem sets track_hover from `reactive`, so the pointer would paint the :hover item highlight
        // on the whole row (and over the edge of the item above). The children handle their own hover.
        volumeRow.track_hover = false;
        const speaker = new St.Button({
            style_class: 'icon-button flat', can_focus: true, accessible_name: _('Mute'),
            icon_name: 'audio-volume-high-symbolic',
        });
        const slider = new Slider(1);
        const sliderBin = new St.Bin({
            style_class: 'slider-bin', child: slider, reactive: true, x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const valueButton = new St.Button({
            label: '100%', style_class: 'button flat mabel-volume-value', can_focus: true,
            y_align: Clutter.ActorAlign.CENTER, accessible_name: _('Type the volume'),
        });
        const entry = new St.Entry({
            text: '', style_class: 'mabel-volume-entry', can_focus: true, visible: false,
            y_align: Clutter.ActorAlign.CENTER,
        });
        for (const w of [speaker, sliderBin, valueButton, entry])
            volumeRow.add_child(w);

        let paused = false;
        let canPause = true;
        let soundEnabled = true;
        let volume = 100;
        let editing = false;
        let dead = false;

        const speakerIcon = (): string => {
            if (!soundEnabled || volume === 0)
                return 'audio-volume-muted-symbolic';
            if (volume < 34)
                return 'audio-volume-low-symbolic';
            return volume < 67 ? 'audio-volume-medium-symbolic' : 'audio-volume-high-symbolic';
        };
        const showVolume = (): void => {
            valueButton.label = `${volume}%`;
            speaker.icon_name = speakerIcon();
            // Only move the handle when the value really differs: while dragging, the setting echoes back the
            // value the slider itself just produced, and re-setting it would fight the drag.
            if (clampVolume(slider.value * 100) !== volume)
                slider.value = volume / 100;
        };
        slider.connect('notify::value', () => {
            const v = clampVolume(slider.value * 100);
            if (v === volume)
                return;
            volume = v;
            valueButton.label = `${volume}%`;
            speaker.icon_name = speakerIcon();
            run('volume', () => actions.onSetVolume(v));
        });
        speaker.connect('clicked', () => run('sound', actions.onToggleSound));

        // Only Enter applies; any other way out (pointer on another item takes the focus, Esc or a click outside
        // closes the menu, the menu closing without animation unmaps the field) discards what was typed. Leaving
        // edit mode clears `editing` first, so the key-focus-out that hiding the field causes is a no-op.
        const stopEdit = (): void => {
            editing = false;
            entry.visible = false;
            valueButton.visible = true;
        };
        const cancelEdit = (): void => {
            if (!editing)
                return;
            stopEdit();
            showVolume();
        };
        const commitEdit = (): void => {
            if (!editing)
                return;
            const v = parseVolumeInput(entry.text);
            stopEdit();
            if (v !== null && v !== volume) {
                volume = v;
                run('volume', () => actions.onSetVolume(v));
            }
            showVolume();
        };
        valueButton.connect('clicked', () => {
            editing = true;
            entry.text = String(volume);
            valueButton.visible = false;
            entry.visible = true;
            entry.grab_key_focus();
            entry.clutter_text.set_selection(0, -1);
        });
        entry.clutter_text.connect('activate', () => commitEdit());
        entry.clutter_text.connect('key-focus-out', () => cancelEdit());
        entry.clutter_text.connect('key-press-event', (_a: unknown, ev: Clutter.Event) => {
            if (ev.get_key_symbol() === Clutter.KEY_Escape) {
                cancelEdit();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        // The button is created with a menu (dontCreateMenu=false), so it is a PopupMenu, not the dummy one.
        const menu = button.menu as PopupMenu.PopupMenu;
        menu.addMenuItem(toggle);
        menu.addMenuItem(restart);
        menu.addMenuItem(volumeRow);
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addMenuItem(prefs);
        menu.connect('open-state-changed', (_m: unknown, open: boolean) => {
            if (!open)
                cancelEdit();
        });
        const refresh = (): void => {
            toggle.label.text = paused ? _('Resume') : _('Pause');
            icon.icon_name = paused ? 'media-playback-pause-symbolic' : 'video-x-generic-symbolic';
            toggle.setSensitive(paused || canPause);
            restart.setSensitive(canPause);
            // PopupBaseMenuItem.setSensitive does nothing for a non-activatable item, and the Slider has no
            // insensitive look of its own: switch the controls off and dim them by hand.
            const volumeOn = canPause && soundEnabled;
            if (!volumeOn)
                cancelEdit();
            speaker.reactive = canPause;
            speaker.accessible_name = soundEnabled ? _('Mute') : _('Unmute');
            slider.reactive = volumeOn;
            valueButton.reactive = volumeOn;
            sliderBin.opacity = volumeOn ? 255 : 110;
            valueButton.opacity = volumeOn ? 255 : 110;
            speaker.icon_name = speakerIcon();
        };
        const handle: PanelButton = {
            setPaused: p => {
                if (dead)
                    return;
                paused = p;
                refresh();
            },
            setCanPause: c => {
                if (dead)
                    return;
                canPause = c;
                refresh();
            },
            setSoundEnabled: e => {
                if (dead)
                    return;
                soundEnabled = e;
                refresh();
            },
            setVolume: p => {
                if (dead)
                    return;
                volume = clampVolume(p);
                if (!editing)
                    showVolume();
            },
            destroy: () => {
                if (dead)
                    return;
                dead = true;
                this.panelButtons.delete(handle);
                try {
                    button.destroy();
                } catch (e) {
                    this.log.error(`panel-button destroy: ${String(e)}`);
                }
            },
        };
        this.panelButtons.add(handle);
        // Index -1 appends (rightmost of the region); 0 prepends.
        Main.panel.addToStatusArea('mabel', button, placement.edge === 'end' ? -1 : 0, placement.box);
        return handle;
    }

    destroy(): void {
        this.destroyed = true;
        for (const b of [...this.panelButtons])
            b.destroy();
        this.liveOverview?.destroy();
        this.liveOverview = null;
        this.setUnredirectInhibited(false);
        for (const h of this.handlers) {
            try {
                h.obj.disconnect(h.id);
            } catch {
                // object already finalized
            }
        }
        this.handlers = [];
        this.windows.clear();
        this.clients.clear();
        this.monitorsCbs = [];
        this.windowsCbs = [];
        this.factWindows.clear();
        this.factsStarted = false;
        this.lastFocus = null;
        this.started = false;
    }

    // --- internals ---

    private connect(obj: object, signal: string, cb: (...args: never[]) => void, owner: object | null = null): number {
        const emitter = obj as Emitter;
        const id = emitter.connect(signal, cb);
        this.handlers.push({obj: emitter, id, owner});
        return id;
    }

    private disconnectOne(id: number): void {
        const h = this.handlers.find(x => x.id === id);
        if (!h)
            return;
        this.handlers = this.handlers.filter(x => x !== h);
        try {
            h.obj.disconnect(id);
        } catch {
            // already gone
        }
    }

    private disconnectOwner(owner: object): void {
        this.handlers = this.handlers.filter(h => {
            if (h.owner !== owner)
                return true;
            try {
                h.obj.disconnect(h.id);
            } catch {
                // already gone
            }
            return false;
        });
    }

    /** Connects the display/monitor-manager signals once, lazily. */
    private ensureStarted(): void {
        if (this.started || this.destroyed)
            return;
        this.started = true;
        const display = global.display;
        this.setLastFocus(display.focus_window ?? null);
        // GObject signal callbacks receive the emitter first: (display, window).
        this.connect(display, 'window-created', ((_display: Meta.Display, win: Meta.Window) => this.onWindowCreated(win)) as never);
        this.connect(display, 'notify::focus-window', (() => this.onFocusChanged()) as never);
        // Direct scanout inhibition follows the stacking order (restacked also fires when an app
        // window is minimized or unminimized) and the active workspace.
        this.connect(display, 'restacked', (() => this.updateUnredirect()) as never);
        this.connect(global.workspace_manager, 'active-workspace-changed', (() => this.updateUnredirect()) as never);
        this.connect(global.backend.get_monitor_manager(), 'monitors-changed', (() => this.onMonitorsChanged()) as never);
    }

    /** Connects the fact triggers once: display-wide signals plus one set per existing window. */
    private startFacts(): void {
        if (this.factsStarted || this.destroyed)
            return;
        this.factsStarted = true;
        const display = global.display;
        this.connect(display, 'window-created', ((_d: Meta.Display, win: Meta.Window) => {
            this.watchFactsOf(win);
            this.emitWindows();
        }) as never);
        for (const sig of ['window-entered-monitor', 'window-left-monitor', 'in-fullscreen-changed',
            'restacked', 'notify::focus-window'])
            this.connect(display, sig, (() => this.emitWindows()) as never);
        this.connect(global.workspace_manager, 'active-workspace-changed', (() => this.emitWindows()) as never);
        for (const win of display.list_all_windows())
            this.watchFactsOf(win);
    }

    /**
     * Per-window triggers. The window is the owner so unmanaged cleans them up. The renderer's own
     * windows are skipped: they are always reported as desktop, and forget() must only drop the
     * adoption handlers.
     */
    private watchFactsOf(win: Meta.Window): void {
        if (this.factWindows.has(win) || this.isOwned(win))
            return;
        this.factWindows.add(win);
        for (const sig of ['notify::maximized-horizontally', 'notify::maximized-vertically',
            'notify::fullscreen', 'notify::minimized', 'workspace-changed'])
            this.connect(win, sig, (() => this.emitWindows()) as never, win);
        this.connect(win, 'unmanaged', (() => {
            this.disconnectOwner(win);
            this.factWindows.delete(win);
            this.emitWindows();
        }) as never, win);
    }

    private collectFacts(): WindowFacts[] {
        const active = global.workspace_manager.get_active_workspace();
        const focus = global.display.focus_window;
        return global.display.list_all_windows().map(w => ({
            monitor: w.get_monitor(),
            onActiveWorkspace: w.located_on_workspace(active),
            showing: w.showing_on_its_workspace(),
            overrideRedirect: w.is_override_redirect(),
            desktop: this.isOwned(w) || w.get_window_type() === Meta.WindowType.DESKTOP,
            fullscreen: w.is_fullscreen(),
            maximized: w.is_maximized(),
            focused: focus === w,
        }));
    }

    private emitWindows(): void {
        if (this.destroyed || this.windowsCbs.length === 0)
            return;
        for (const cb of this.windowsCbs)
            this.runWindowsCb(cb);
    }

    private runWindowsCb(cb: (windows: WindowFacts[]) => void): void {
        try {
            cb(this.collectFacts());
        } catch (e) {
            this.log.error(`windows callback failed: ${String(e)}`);
        }
    }

    private isOwned(win: Meta.Window): boolean {
        for (const c of this.clients) {
            if (c.owns_window(win))
                return true;
        }
        return false;
    }

    private onWindowCreated(win: Meta.Window): void {
        if (this.windows.has(win) || !this.isOwned(win))
            return;
        const state: TrackedWindow = {monitor: null, warnedTitle: false};
        this.windows.set(win, state);
        this.connect(win, 'unmanaged', (() => this.forget(win)) as never, win);
        if (!this.tryAdopt(win, state)) {
            // Wayland may set the title after window-created.
            const id = this.connect(win, 'notify::title', (() => {
                if (this.tryAdopt(win, state))
                    this.disconnectOne(id);
            }) as never, win);
        }
    }

    /** Returns true once the window's title identifies a monitor and it has been adopted. */
    private tryAdopt(win: Meta.Window, state: TrackedWindow): boolean {
        const m = TITLE_RE.exec(win.get_title() ?? '');
        if (!m) {
            if (!state.warnedTitle && (win.get_title() ?? '') !== '') {
                state.warnedTitle = true;
                this.log.warn(`renderer window with unexpected title "${win.get_title()}" left alone`);
            }
            return false;
        }
        state.monitor = Number(m[1]);
        this.adopt(win);
        this.updateUnredirect();
        this.liveOverview?.refresh();
        // Some properties only take effect once the window is shown: re-run the full adoption, once.
        const shownId = this.connect(win, 'shown', (() => {
            this.disconnectOne(shownId);
            this.adopt(win);
        }) as never, win);
        return true;
    }

    private geometryFor(win: Meta.Window): MonitorInfo | null {
        const monitor = this.windows.get(win)?.monitor;
        if (monitor === null || monitor === undefined)
            return null;
        const info = this.monitors().find(mon => mon.index === monitor);
        if (!info)
            this.log.warn(`monitor ${monitor} no longer exists; leaving its window as is`);
        return info ?? null;
    }

    /** Adopts a renderer window. The steps below must run in this exact order. */
    private adopt(win: Meta.Window): void {
        win.set_type(Meta.WindowType.DESKTOP);
        win.hide_from_window_list();
        win.stick();
        this.fit(win);
    }

    /** move_resize_frame + lower (also the re-apply step on monitors-changed). */
    private fit(win: Meta.Window): void {
        const geo = this.geometryFor(win);
        if (!geo)
            return;
        win.move_resize_frame(false, geo.x, geo.y, geo.width, geo.height);
        win.lower();
    }

    private forget(win: Meta.Window): void {
        this.disconnectOwner(win);
        this.windows.delete(win);
        this.updateUnredirect();
        this.liveOverview?.refresh();
    }

    /**
     * Mutter scans out the topmost opaque monitor-sized window directly, bypassing composition, so
     * the Shell's panel is not drawn over it. disable_unredirect() is one global counter, so only the
     * primary monitor (where the panel lives) is considered: keep exactly one while a renderer window
     * is the topmost showing window there, release it as soon as another window is above, so
     * fullscreen apps keep direct scanout.
     */
    private updateUnredirect(): void {
        if (this.destroyed)
            return;
        let want = false;
        if (this.windows.size > 0) {
            const active = global.workspace_manager.get_active_workspace();
            const primary = global.display.get_primary_monitor();
            const stack = global.display.sort_windows_by_stacking(global.display.list_all_windows());
            for (let i = stack.length - 1; i >= 0; i--) {
                const w = stack[i]!;
                if (w.is_override_redirect() || w.get_monitor() !== primary ||
                    !w.located_on_workspace(active) || !w.showing_on_its_workspace())
                    continue;
                want = this.windows.get(w)?.monitor != null;
                break;
            }
        }
        this.setUnredirectInhibited(want);
    }

    /** Calls the Mutter counter only on transitions, so disable/enable stay balanced. */
    private setUnredirectInhibited(want: boolean): void {
        if (want === this.unredirectInhibited)
            return;
        this.unredirectInhibited = want;
        if (want) {
            global.compositor.disable_unredirect();
            this.log.info('direct scanout inhibited (renderer window on top)');
        } else {
            global.compositor.enable_unredirect();
            this.log.info('direct scanout allowed');
        }
    }

    private onMonitorsChanged(): void {
        for (const [win, state] of this.windows) {
            if (state.monitor === null)
                continue;
            try {
                this.fit(win);
            } catch (e) {
                this.log.error(`fit failed on monitors-changed: ${e}`);
            }
        }
        this.updateUnredirect(); // the primary monitor may have changed
        for (const cb of this.monitorsCbs) {
            try {
                cb();
            } catch (e) {
                this.log.error(`monitors-changed callback failed: ${String(e)}`);
            }
        }
    }

    private onFocusChanged(): void {
        const focused = global.display.focus_window;
        if (focused && this.windows.get(focused)?.monitor != null) {
            const time = global.get_current_time();
            const last = this.lastFocus;
            // Give the focus back only if the previous window is a real candidate right now. On an
            // empty workspace or when it is minimized, activate() would switch workspace or
            // unminimize it, so that case is the fallback focus and is just cleared.
            if (last && last.located_on_workspace(global.workspace_manager.get_active_workspace()) &&
                last.showing_on_its_workspace()) {
                this.log.warn('renderer window received focus; restoring previous focus');
                last.activate(time);
            }
            if (global.display.focus_window === focused) {
                // Mutter focuses a DESKTOP window as a fallback when no other window can take the
                // focus (last app window closed, empty workspace). Nothing to give it back to: clear it.
                this.log.info('renderer window got the fallback focus; clearing the focus');
                global.display.unset_input_focus(time);
            }
            return;
        }
        this.setLastFocus(focused ?? null);
    }

    private setLastFocus(win: Meta.Window | null): void {
        this.disconnectOwner(this.focusOwner);
        this.lastFocus = win;
        // A window that goes away must not be reactivated later. 'unmanaging' comes before Mutter
        // picks the next focus window, 'unmanaged' only after.
        if (win && !this.windows.has(win))
            this.connect(win, 'unmanaging', (() => { this.lastFocus = null; }) as never, this.focusOwner);
    }
}
