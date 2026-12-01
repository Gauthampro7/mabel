// Test-only extension (criterion 1): measures the Shell's frame intervals during Shell animations
// (overview, panel menus) with and without Mabel. Passive after enable(); a run starts when the file
// $XDG_RUNTIME_DIR/mabel-frame-probe/run is created. Driven by tools/frame-probe.sh; criteria in docs/architecture.md.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as MainModule from 'resource:///org/gnome/shell/ui/main.js';
import {
    type CaptureWindow, type Summary, formatSummary, intervalsInWindows, medianUs, scenarioVerdict, summarize,
} from './stats.js';

const TAG = '[mabel-frame-probe]';
const MABEL_UUID = 'mabel@pedroborraz.github.io';
const RENDERER_TITLE = 'mabel-monitor-0';
const REPS = 10;
const ROUNDS: Cond[] = ['base', 'mabel', 'base', 'mabel'];
// A menu window ends when the menu's BoxPointer finishes its show/hide transition (`transitions-completed`,
// ~150 ms: POPUP_ANIMATION_TIME in ui/boxpointer.js). This timeout is only the fallback (counted and logged).
const MENU_WINDOW_MS = 250;
const PAUSE_MS = 500; // the Shell returns to rest after each window
const OVERVIEW_TIMEOUT_MS = 3000;
const FIRST_CALENDAR_WINDOW_MS = 1000;
// Max wait for the frame that completes an animation (the Shell idles right after it).
const COMPLETING_FRAME_MS = 250;
const DEFAULT_PERIOD_US = 16_667;
// ExtensionState values in misc/extensionUtils.js
const EXTENSION_STATE_DEACTIVATING = 7;

type Cond = 'base' | 'mabel';

interface Menu {
    isOpen: boolean;
    _boxPointer?: {connect(signal: 'transitions-completed', cb: () => void): number; disconnect(id: number): void};
    toggle(): void;
    close(): void;
    connect(signal: 'open-state-changed', cb: (menu: Menu, open: boolean) => void): number;
    disconnect(id: number): void;
}
interface ShellMain {
    panel: {statusArea: Record<string, {menu: Menu} | undefined>};
    overview: {
        visible: boolean; animationInProgress?: boolean; hide(): void;
        connect(signal: 'shown' | 'hidden', cb: () => void): number; disconnect(id: number): void;
    };
    extensionManager: {
        lookup(uuid: string): {state: number; path?: string} | null | undefined;
        enableExtension(uuid: string): boolean;
        disableExtension(uuid: string): boolean;
    };
}
const Main = MainModule as unknown as ShellMain;

interface Scenario {name: string; statusKey?: string} // no statusKey: the overview
const SCENARIOS: Scenario[] = [
    {name: 'overview'},
    {name: 'calendar', statusKey: 'dateMenu'},
    {name: 'quick-settings', statusKey: 'quickSettings'},
    {name: 'vitals', statusKey: 'vitalsMenu'},
];

interface StepWindow extends CaptureWindow {fallback: boolean} // fallback: the menu timeout ended it

class AbortError extends Error {}

const now = (): number => GLib.get_monotonic_time();

function allWindows(): Meta.Window[] {
    return global.get_window_actors().map(a => a.meta_window).filter((w): w is Meta.Window => w !== null);
}
const isMonitorWindow = (w: Meta.Window): boolean => (w.get_title() ?? '').startsWith('mabel-monitor-');
const rendererWindow = (): Meta.Window | undefined => allWindows().find(w => w.get_title() === RENDERER_TITLE);
// The REQUESTED state (settings), not the live one: Mabel's enable is asynchronous, so an abort in the
// middle of it must still restore to what was asked, never to a transient ACTIVE/INACTIVE.
const mabelRequested = (): boolean =>
    global.settings.get_strv('enabled-extensions').includes(MABEL_UUID) &&
    !global.settings.get_strv('disabled-extensions').includes(MABEL_UUID);

export default class MabelFrameProbe extends Extension {
    private enabledFlag = false;
    private running = false;
    private stopRequested = false;
    private abortReason: string | null = null;
    // Frame stamps: pushed only while `capturing` (one number per frame, nothing else on the hot path).
    private capturing = false;
    private stamps: number[] = [];
    private periodUs: number | null = null;

    private frameId = 0;
    private windowCreatedId = 0;
    private calendarMenu: Menu | null = null;
    private calendarId = 0;
    private calendarDone = false;
    private calendarCapture: object | null = null;
    private monitor: Gio.FileMonitor | null = null;
    private monitorId = 0;
    // Set from the moment this probe enables/disables Mabel until the change has settled. The Shell reacts
    // to the settings change asynchronously and "rebases" the extension order (disable() + enable() of the
    // extensions after Mabel): a disable() while this is set and Mabel is DEACTIVATING is that rebase.
    private togglingMabel = false;
    private mabelWasOn = false;
    private finalized = false;
    private primaryViews = new WeakMap<object, boolean>();
    // Pending timeouts; the callback wakes (rejects) whoever awaits them when the probe is shut down.
    private waiters = new Map<number, (e: Error) => void>();
    private timers = new Set<number>();
    private kbd: Clutter.VirtualInputDevice | null = null;
    // Set while a window waits for the frame that completes its animation (see nextFrameEnd).
    private frameHook: ((t: number) => void) | null = null;

    enable(): void {
        this.enabledFlag = true;
        if (!this.running)
            this.stopRequested = false;
        this.connectSignals();
        this.startTriggerMonitor();
        if (!this.running) {
            console.log(`${TAG} READY`);
            // Rehearsal only (env var set by tools/frame-probe-rehearsal.sh): open and close the calendar
            // once so the FIRST-CALENDAR path is exercised. Never set in the real session.
            if (GLib.getenv('MABEL_FRAME_PROBE_REHEARSAL') === '1' && !this.calendarDone) {
                this.later(1500, () => this.calendarMenu?.toggle());
                this.later(3500, () => { if (this.calendarMenu?.isOpen) this.calendarMenu.close(); });
            }
        }
    }

    disable(): void {
        this.enabledFlag = false;
        this.disconnectSignals();
        this.stopTriggerMonitor();
        if (this.togglingMabel && Main.extensionManager.lookup(MABEL_UUID)?.state === EXTENSION_STATE_DEACTIVATING) {
            // The Shell disables and re-enables the extensions after Mabel in the order while Mabel is
            // toggled by this probe: the run goes on and enable() follows.
            return;
        }
        this.shutdown();
    }

    // ---- passive plumbing -------------------------------------------------------------------

    private connectSignals(): void {
        // `presented` would be the natural signal, but GJS cannot marshal its ClutterFrameInfo argument
        // ("Can't convert non-null pointer to JS value" on every emission). `after-update` is emitted once
        // per frame the compositor produces (and, like `presented`, not at all while the Shell is idle).
        // Limit: CPU/main-thread stalls show as long after-update intervals. A GPU-side late presentation may
        // NOT: under Mutter 51's dynamic triple buffering the frame clock can dispatch the next update before
        // the previous frame was presented. Criterion 4 (a person judging smoothness) covers that.
        // Emitted once per stage view: only the primary monitor's view is stamped.
        this.frameId = global.stage.connect('after-update', (_stage: unknown, view: object) => {
            if (this.capturing && this.isPrimaryView(view)) {
                const t = now();
                this.stamps.push(t);
                const hook = this.frameHook;
                this.frameHook = null;
                hook?.(t);
            }
        });
        this.windowCreatedId = global.display.connect('window-created', (_d: Meta.Display, win: Meta.Window) => {
            if (!this.running)
                return;
            // Title and type settle shortly after creation (Mabel's own window starts as a normal one).
            this.later(300, () => {
                if (win.get_compositor_private() === null)
                    return; // already gone (e.g. wl-clipboard's ~10 ms windows)
                if (win.get_window_type() === Meta.WindowType.NORMAL && !isMonitorWindow(win))
                    this.abortReason ??= `normal window appeared: ${win.get_title() ?? '?'}`;
            });
        });
        if (!this.calendarDone && !this.calendarMenu) {
            this.calendarMenu = Main.panel.statusArea['dateMenu']?.menu ?? null;
            if (this.calendarMenu) {
                this.calendarId = this.calendarMenu.connect('open-state-changed', (_m, open) => {
                    if (open)
                        this.onFirstCalendarOpen();
                });
            }
        }
    }

    private disconnectSignals(): void {
        if (this.frameId !== 0)
            global.stage.disconnect(this.frameId);
        this.frameId = 0;
        if (this.windowCreatedId !== 0)
            global.display.disconnect(this.windowCreatedId);
        this.windowCreatedId = 0;
        if (this.calendarMenu && this.calendarId !== 0)
            this.calendarMenu.disconnect(this.calendarId);
        this.calendarId = 0;
        this.calendarMenu = null;
    }

    private onFirstCalendarOpen(): void {
        if (this.calendarDone || this.running || this.capturing)
            return;
        this.calendarDone = true;
        const token = {};
        this.calendarCapture = token;
        const start = now();
        this.stamps = [];
        this.capturing = true;
        this.later(FIRST_CALENDAR_WINDOW_MS, () => {
            if (this.calendarCapture !== token)
                return; // a run took over
            this.calendarCapture = null;
            this.capturing = false;
            const s = summarize(
                intervalsInWindows(this.stamps, [{start, end: start + FIRST_CALENDAR_WINDOW_MS * 1000}]),
                this.periodUs ?? DEFAULT_PERIOD_US);
            this.stamps = [];
            console.log(`${TAG} FIRST-CALENDAR intervals=${s.intervals} late=${s.late} latePct=${s.latePct.toFixed(1)} max=${s.maxMs.toFixed(1)}ms`);
        });
    }

    private startTriggerMonitor(): void {
        const dir = `${GLib.get_user_runtime_dir()}/mabel-frame-probe`;
        GLib.mkdir_with_parents(dir, 0o700);
        const file = Gio.File.new_for_path(`${dir}/run`);
        try {
            file.delete(null);
        } catch {
            // no stale trigger
        }
        this.monitor = file.monitor_file(Gio.FileMonitorFlags.NONE, null);
        this.monitorId = this.monitor.connect('changed', (_m, f: Gio.File, _o, event: Gio.FileMonitorEvent) => {
            if (event !== Gio.FileMonitorEvent.CREATED && event !== Gio.FileMonitorEvent.CHANGES_DONE_HINT)
                return;
            if (!f.query_exists(null))
                return;
            try {
                f.delete(null);
            } catch {
                // already consumed
            }
            if (this.running) {
                console.log(`${TAG} trigger ignored: a run is in progress`);
                return;
            }
            void this.run();
        });
    }

    private stopTriggerMonitor(): void {
        if (this.monitor && this.monitorId !== 0)
            this.monitor.disconnect(this.monitorId);
        this.monitor?.cancel();
        this.monitor = null;
        this.monitorId = 0;
    }

    private isPrimaryView(view: object): boolean {
        let primary = this.primaryViews.get(view);
        if (primary === undefined) {
            const layout = new Mtk.Rectangle();
            (view as unknown as {get_layout(r: Mtk.Rectangle): void}).get_layout(layout);
            const mon = global.display.get_monitor_geometry(global.display.get_primary_monitor());
            primary = layout.x === mon.x && layout.y === mon.y;
            this.primaryViews.set(view, primary);
        }
        return primary;
    }

    /**
     * Real disable (not the rebase): synchronous. Cancels every timeout and waiter, and if a run was in
     * progress, restores Mabel's prior state right here (enable/disableExtension only write settings) and
     * ends it, creating no new timeouts.
     */
    private shutdown(): void {
        this.stopRequested = true;
        for (const id of this.timers)
            GLib.source_remove(id);
        this.timers.clear();
        for (const [id, reject] of [...this.waiters]) {
            GLib.source_remove(id);
            reject(new AbortError('probe disabled'));
        }
        this.waiters.clear();
        this.frameHook = null;
        this.calendarCapture = null;
        this.capturing = false;
        if (this.running && !this.finalized) {
            this.finalized = true;
            this.closeShellState();
            this.toggleMabel(this.mabelWasOn);
            this.togglingMabel = false;
            console.log(`${TAG} RESTORE-REQUESTED mabel=${mabelRequested() ? 'on' : 'off'}`);
            console.log(`${TAG} ABORT probe disabled`);
            console.log(`${TAG} DONE`);
        }
    }

    // ---- timing helpers ---------------------------------------------------------------------

    private later(ms: number, fn: () => void): void {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this.timers.delete(id);
            fn();
            return GLib.SOURCE_REMOVE;
        });
        this.timers.add(id);
    }

    private ensure(): void {
        if (this.stopRequested)
            throw new AbortError('probe disabled');
        if (this.abortReason)
            throw new AbortError(this.abortReason);
    }

    private sleep(ms: number, check = true): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                this.waiters.delete(id);
                resolve();
                return GLib.SOURCE_REMOVE;
            });
            this.waiters.set(id, reject);
        }).then(() => { if (check) this.ensure(); });
    }

    private async waitUntil(fn: () => boolean, ms: number, abortMsg: string): Promise<void> {
        const deadline = now() + ms * 1000;
        while (!fn()) {
            if (now() > deadline)
                throw new AbortError(abortMsg);
            await this.sleep(50);
        }
    }

    // ---- run --------------------------------------------------------------------------------

    private async run(): Promise<void> {
        // First of all, before anything can throw: the state cleanup() must give back.
        const mabelWasOn = mabelRequested();
        this.mabelWasOn = mabelWasOn;
        this.running = true;
        this.finalized = false;
        this.stopRequested = false;
        this.abortReason = null;
        this.calendarCapture = null; // a pending first-calendar capture is dropped
        if (!this.calendarDone) {
            // The run's own first calendar opening must not be mistaken for the login one.
            this.calendarDone = true;
            console.log(`${TAG} FIRST-CALENDAR skipped (run opened it first)`);
        }
        this.capturing = false;
        this.stamps = [];
        let reason: string | null = null;
        const byScenario = new Map<string, Record<Cond, StepWindow[]>>();
        try {
            // The headless Shell starts in the overview: close it before checking preconditions.
            if (Main.overview.visible) {
                Main.overview.hide();
                await this.waitUntil(() => !Main.overview.visible && !Main.overview.animationInProgress,
                    5000, 'overview did not close at start');
            }
            // A popup left open (e.g. the calendar opened by hand) would swallow the first Super press.
            for (const sc of SCENARIOS) {
                const m = sc.statusKey ? Main.panel.statusArea[sc.statusKey]?.menu : undefined;
                if (m?.isOpen)
                    m.close();
            }
            await this.sleep(PAUSE_MS);
            this.checkPreconditions();
            const views = global.stage.peek_stage_views();
            const primaryCount = views.filter(v => this.isPrimaryView(v)).length;
            console.log(`${TAG} START mabel=${mabelWasOn ? 'on' : 'off'} stage-views=${views.length} primary-views=${primaryCount}`);
            if (primaryCount === 0)
                throw new AbortError('no primary stage view');
            const active = SCENARIOS.filter(s => !s.statusKey || Main.panel.statusArea[s.statusKey]);
            this.keyboard(); // create the virtual keyboard once, before the first capture
            for (const s of SCENARIOS) {
                if (!active.includes(s))
                    console.log(`${TAG} SKIP ${s.name} (not present)`);
            }
            for (const s of active)
                byScenario.set(s.name, {base: [], mabel: []});
            // Uncaptured warm-up: the first opening of each popup/overview after login is slower and must not
            // land in base round 1.
            console.log(`${TAG} WARMUP`);
            for (const s of active) {
                for (const open of [true, false]) {
                    await this.captureStep(s, open, false);
                    await this.sleep(PAUSE_MS);
                }
            }
            for (const [i, cond] of ROUNDS.entries()) {
                console.log(`${TAG} ROUND ${i + 1} ${cond}`);
                await this.setCondition(cond);
                for (const s of active) {
                    const sink = byScenario.get(s.name)![cond];
                    for (let rep = 0; rep < REPS; rep++) {
                        for (const open of [true, false]) {
                            sink.push(await this.captureStep(s, open));
                            await this.sleep(PAUSE_MS);
                        }
                    }
                }
            }
        } catch (e) {
            reason = e instanceof AbortError ? e.message : `unexpected error: ${e instanceof Error ? e.stack ?? e.message : String(e)}`;
        }
        if (this.finalized) { // a real disable() already restored and logged
            this.running = false;
            return;
        }
        await this.cleanup(mabelWasOn);
        if (this.finalized) { // disabled for real while restoring
            this.running = false;
            return;
        }
        if (reason !== null)
            console.log(`${TAG} ABORT ${reason}`);
        else
            this.report(byScenario);
        console.log(`${TAG} DONE`);
        this.running = false;
    }

    private checkPreconditions(): void {
        if (!Main.extensionManager.lookup(MABEL_UUID))
            throw new AbortError('mabel is not installed');
        this.ensure();
        this.checkVideoUri();
        const ws = global.workspace_manager.get_active_workspace();
        const normal = allWindows().filter(w => w.get_window_type() === Meta.WindowType.NORMAL
            && !isMonitorWindow(w) && !w.minimized && w.located_on_workspace(ws));
        if (normal.length > 0)
            throw new AbortError(`active workspace is not empty (${normal.map(w => w.get_title() ?? '?').join(', ')})`);
    }

    /** Read-only look at Mabel's `video-uri` (the probe never writes settings). */
    private checkVideoUri(): void {
        const path = Main.extensionManager.lookup(MABEL_UUID)?.path;
        let uri: string;
        try {
            const src = Gio.SettingsSchemaSource.new_from_directory(
                `${path}/schemas`, Gio.SettingsSchemaSource.get_default(), false);
            const schema = src.lookup('org.gnome.shell.extensions.mabel', false);
            if (!schema)
                throw new Error('schema not found');
            uri = new Gio.Settings({settings_schema: schema}).get_string('video-uri');
        } catch (e) {
            throw new AbortError(`cannot read mabel's video-uri: ${String(e)}`);
        }
        if (uri === '')
            throw new AbortError('video-uri is empty');
    }

    /** Enables/disables Mabel; the caller clears `togglingMabel` once the change has settled. */
    private toggleMabel(on: boolean): void {
        this.togglingMabel = true;
        if (on && !mabelRequested())
            Main.extensionManager.enableExtension(MABEL_UUID);
        else if (!on && mabelRequested())
            Main.extensionManager.disableExtension(MABEL_UUID);
    }

    private async setCondition(cond: Cond): Promise<void> {
        try {
            if (cond === 'mabel') {
                this.toggleMabel(true);
                await this.waitUntil(() => rendererWindow() !== undefined, 15_000, 'mabel did not start');
            } else {
                this.toggleMabel(false);
                await this.waitUntil(() => rendererWindow() === undefined, 10_000, 'mabel did not stop');
            }
        } finally {
            this.togglingMabel = false;
        }
        await this.sleep(cond === 'mabel' ? 3000 : 2000);
    }

    /** One capture window: an overview or menu open (or close). */
    private async captureStep(s: Scenario, open: boolean, capture = true): Promise<StepWindow> {
        const start = now();
        this.capturing = capture;
        try {
            if (!s.statusKey) {
                const end = await this.pressSuperAndWait(open ? 'shown' : 'hidden',
                    open ? 'overview did not open' : 'overview did not close');
                return {start, end, fallback: false};
            }
            const menu = Main.panel.statusArea[s.statusKey]!.menu;
            const {end, fallback} = await this.toggleAndWait(menu);
            this.ensure();
            if (menu.isOpen !== open)
                throw new AbortError(`menu ${s.statusKey} did not ${open ? 'open' : 'close'}`);
            return {start, end, fallback};
        } finally {
            this.capturing = false;
        }
    }

    /**
     * The animation-complete signals (transitions-completed, shown/hidden) fire at the start of the frame
     * update, before that frame's paint and `after-update`: ending the window right there would drop the
     * completing frame (and the interval into it). Resolves with the next primary-view stamp, or with the
     * current time if none comes within COMPLETING_FRAME_MS.
     */
    private nextFrameEnd(): Promise<number> {
        return new Promise<number>((resolve, reject) => {
            const tid = GLib.timeout_add(GLib.PRIORITY_DEFAULT, COMPLETING_FRAME_MS, () => {
                this.waiters.delete(tid);
                this.frameHook = null;
                resolve(now());
                return GLib.SOURCE_REMOVE;
            });
            this.waiters.set(tid, e => { this.frameHook = null; reject(e); });
            this.frameHook = (t: number): void => {
                GLib.source_remove(tid);
                this.waiters.delete(tid);
                resolve(t);
            };
        });
    }

    /** Toggles the menu; resolves when its BoxPointer transition completes (or after MENU_WINDOW_MS). */
    private toggleAndWait(menu: Menu): Promise<{end: number; fallback: boolean}> {
        return new Promise<{end: number; fallback: boolean}>((resolve, reject) => {
            const bp = menu._boxPointer;
            let sigId = 0;
            const done = (): void => {
                bp?.disconnect(sigId);
                GLib.source_remove(tid);
                this.waiters.delete(tid);
                // The signal fires before the completing frame is painted: end at that frame's stamp.
                this.nextFrameEnd().then(end => resolve({end, fallback: false}), reject);
            };
            const tid = GLib.timeout_add(GLib.PRIORITY_DEFAULT, MENU_WINDOW_MS, () => {
                this.waiters.delete(tid);
                bp?.disconnect(sigId);
                resolve({end: now(), fallback: true});
                return GLib.SOURCE_REMOVE;
            });
            this.waiters.set(tid, e => { bp?.disconnect(sigId); reject(e); });
            if (bp)
                sigId = bp.connect('transitions-completed', done);
            menu.toggle();
        }).then(r => { this.ensure(); return r; });
    }

    private keyboard(): Clutter.VirtualInputDevice {
        if (!this.kbd) {
            const seat = (global.stage as unknown as {context: Clutter.Context}).context.get_backend().get_default_seat();
            this.kbd = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
        }
        return this.kbd;
    }

    /** Presses and releases Super; resolves with the time of the overview's `shown`/`hidden`. */
    private pressSuperAndWait(signal: 'shown' | 'hidden', abortMsg: string): Promise<number> {
        return new Promise<number>((resolve, reject) => {
            const ov = Main.overview;
            let tid = 0;
            const sigId = ov.connect(signal, () => {
                ov.disconnect(sigId);
                GLib.source_remove(tid);
                this.waiters.delete(tid);
                this.nextFrameEnd().then(resolve, reject);
            });
            tid = GLib.timeout_add(GLib.PRIORITY_DEFAULT, OVERVIEW_TIMEOUT_MS, () => {
                this.waiters.delete(tid);
                ov.disconnect(sigId);
                const focus = global.display.focus_window?.get_title() ?? 'none';
                const symptom = `${abortMsg} (overview.visible=${ov.visible} ` +
                    `animationInProgress=${ov.animationInProgress} actionMode=${String((Main as unknown as {actionMode?: unknown}).actionMode)} focus=${focus})`;
                // A window that just appeared can swallow the key press; its own abort check runs ~300 ms
                // after creation. Give it a moment so the real cause is reported, not the symptom.
                const gid = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
                    this.waiters.delete(gid);
                    reject(new AbortError(this.abortReason ?? symptom));
                    return GLib.SOURCE_REMOVE;
                });
                this.waiters.set(gid, reject);
                return GLib.SOURCE_REMOVE;
            });
            this.waiters.set(tid, e => { ov.disconnect(sigId); reject(e); });
            const kbd = this.keyboard();
            kbd.notify_keyval(now(), Clutter.KEY_Super_L, Clutter.KeyState.PRESSED);
            kbd.notify_keyval(now(), Clutter.KEY_Super_L, Clutter.KeyState.RELEASED);
        });
    }

    /** Menus closed, overview closed, virtual keyboard dropped. */
    private closeShellState(): void {
        this.capturing = false;
        this.kbd = null;
        for (const s of SCENARIOS) {
            const menu = s.statusKey ? Main.panel.statusArea[s.statusKey]?.menu : undefined;
            if (menu?.isOpen)
                menu.close();
        }
        if (Main.overview.visible)
            Main.overview.hide();
    }

    /** End of a run (normal or abort): the Shell and Mabel back to how they were. */
    private async cleanup(mabelWasOn: boolean): Promise<void> {
        this.closeShellState();
        try {
            if (mabelWasOn !== mabelRequested()) {
                this.toggleMabel(mabelWasOn);
                await this.waitRaw(() => (rendererWindow() !== undefined) === mabelWasOn, mabelWasOn ? 15_000 : 10_000);
            }
            const live = rendererWindow() !== undefined;
            if (!this.finalized && live !== mabelWasOn)
                console.log(`${TAG} RESTORE-MISMATCH mabel=${live ? 'on' : 'off'} (requested ${mabelRequested() ? 'on' : 'off'})`);
        } catch (e) {
            if (!this.finalized) // a real disable() mid-restore is reported by shutdown()
                console.log(`${TAG} restore error: ${String(e)}`);
        } finally {
            this.togglingMabel = false;
        }
        if (!this.finalized)
            console.log(`${TAG} RESTORE mabel=${mabelRequested() ? 'on' : 'off'} (was ${mabelWasOn ? 'on' : 'off'})`);
    }

    private async waitRaw(fn: () => boolean, ms: number): Promise<void> {
        const deadline = now() + ms * 1000;
        while (!fn() && now() < deadline)
            await this.sleep(100, false);
    }

    private report(byScenario: Map<string, Record<Cond, StepWindow[]>>): void {
        const all: number[] = [];
        for (const sides of byScenario.values())
            for (const cond of ['base', 'mabel'] as Cond[])
                all.push(...intervalsInWindows(this.stamps, sides[cond]));
        const periodUs = medianUs(all) || DEFAULT_PERIOD_US;
        this.periodUs = periodUs;
        console.log(`${TAG} PERIOD ${(periodUs / 1000).toFixed(2)}ms`);
        let pass = byScenario.size > 0;
        for (const [name, sides] of byScenario) {
            const sum: Record<Cond, Summary> = {
                base: summarize(intervalsInWindows(this.stamps, sides.base), periodUs),
                mabel: summarize(intervalsInWindows(this.stamps, sides.mabel), periodUs),
            };
            console.log(`${TAG} ${formatSummary(name, 'base', sum.base)}`);
            console.log(`${TAG} ${formatSummary(name, 'mabel', sum.mabel)}`);
            const fb = (c: Cond): number => sides[c].filter(w => w.fallback).length;
            if (name !== 'overview')
                console.log(`${TAG} ${name} fallback base=${fb('base')}/${sides.base.length} mabel=${fb('mabel')}/${sides.mabel.length}`);
            const verdict = scenarioVerdict(sum.base, sum.mabel);
            console.log(`${TAG} VERDICT ${name} ${verdict}`);
            pass &&= verdict === 'PASS';
        }
        console.log(`${TAG} CRITERION-1 ${pass ? 'PASS' : 'FAIL'}`);
    }
}
