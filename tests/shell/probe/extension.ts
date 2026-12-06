import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GdkPixbuf from 'gi://GdkPixbuf';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Workspace from 'resource:///org/gnome/shell/ui/workspace.js';

const MABEL_UUID = 'mabel@pedroborraz.github.io';
const TAG = '[mabel-probe]';

const sleep = (ms: number): Promise<void> => new Promise(resolve => {
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => { resolve(); return GLib.SOURCE_REMOVE; });
});

async function waitUntil<T>(fn: () => T | null | undefined | false | Promise<T | null | undefined | false>,
    ms: number, what: string): Promise<T> {
    const deadline = GLib.get_monotonic_time() + ms * 1000;
    for (;;) {
        const v = await fn();
        if (v)
            return v;
        if (GLib.get_monotonic_time() > deadline)
            throw new Error(`timeout (${ms} ms) waiting for ${what}`);
        await sleep(50);
    }
}

function windows(): Meta.Window[] {
    return global.get_window_actors().map(a => a.meta_window).filter((w): w is Meta.Window => w !== null);
}

const byTitle = (title: string): Meta.Window | undefined => windows().find(w => w.get_title() === title);
const isMonitorWindow = (w: Meta.Window | null): boolean => (w?.get_title() ?? '').startsWith('mabel-monitor-');

const SHELL_PID = Number(GLib.file_read_link('/proc/self').trim());

/** `/proc/<pid>/stat` fields after the command name: [state, ppid, ...]. */
function statFields(pid: number): string[] | null {
    try {
        const [, bytes] = Gio.File.new_for_path(`/proc/${pid}/stat`).load_contents(null);
        const text = new TextDecoder().decode(bytes);
        return text.slice(text.lastIndexOf(')') + 2).split(' ');
    } catch {
        return null;
    }
}

/**
 * PIDs of live children of this gnome-shell whose argv has an element ending in `suffix`
 * (`/renderer/main.js` for the renderer, `/renderer/snapshot.js` for the frame helper). Matching a substring of the whole cmdline would also catch unrelated
 * processes (e.g. a shell whose command line merely mentions the path). A zombie has an empty
 * cmdline and is not listed here; `disable-cleans-up` checks the known PIDs' `/proc` entries too.
 */
function childPids(suffix: string): number[] {
    const out: number[] = [];
    const dir = Gio.File.new_for_path('/proc');
    const en = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
    let info;
    while ((info = en.next_file(null)) !== null) {
        const name = info.get_name();
        if (!/^\d+$/.test(name))
            continue;
        try {
            const [ok, bytes] = Gio.File.new_for_path(`/proc/${name}/cmdline`).load_contents(null);
            if (!ok || !new TextDecoder().decode(bytes).split('\0').some(a => a.endsWith(suffix)))
                continue;
            const st = statFields(Number(name));
            if (st && Number(st[1]) === SHELL_PID)
                out.push(Number(name));
        } catch {
            // process vanished
        }
    }
    en.close(null);
    return out;
}

const rendererPids = (): number[] => childPids('/renderer/main.js');
const helperPids = (): number[] => childPids('/renderer/snapshot.js');

/** utime+stime (clock ticks, 100 Hz) of `/proc/<pid>/stat`; null if the process is gone. */
function cpuTicksNow(pid: number): number | null {
    const f = statFields(pid);
    // statFields starts at field 3 (state): utime is field 14, stime field 15.
    return f ? Number(f[11]) + Number(f[12]) : null;
}

/** CPU ticks the process used over `ms` (a restarted pid yields null). */
async function cpuTicks(pid: number, ms: number): Promise<number | null> {
    const a = cpuTicksNow(pid);
    await sleep(ms);
    const b = cpuTicksNow(pid);
    return a === null || b === null ? null : b - a;
}

/** Highest CPU a paused renderer may use over 1 s, given what it uses while playing (headless: no vblank). */
const pausedLimit = (playingTicks: number): number => Math.max(2, playingTicks / 4);

type MabelInstance = {
    policy: {playing(monitor: number): boolean} | null;
    host: {lastPosition(monitor: number): number | null} | null;
    compat: {monitors(): Array<{index: number; id: string; name: string}>} | null;
};

const mabelInstance = (): MabelInstance | undefined =>
    (Main.extensionManager as unknown as {lookup(uuid: string): {stateObj?: MabelInstance} | undefined})
        .lookup(MABEL_UUID)?.stateObj;

/** The decision of Mabel's pause policy for monitor 0; null while the extension is disabled or tearing down. */
function playing0(): boolean | null {
    return mabelInstance()?.policy?.playing(0) ?? null;
}

type MenuItem = {label: {text: string}; sensitive: boolean; emit(signal: string, ...args: unknown[]): void};
type StatusButton = {menu: {_getMenuItems(): MenuItem[]; open(animate: boolean): void; close(opts: {animate: boolean}): void}};

/** Mabel's top-bar button, or undefined when it is not there. */
const panelButton = (): StatusButton | undefined =>
    (Main.panel.statusArea as unknown as Record<string, StatusButton | undefined>)['mabel'];

/** The first menu item of the button ("Pause"/"Resume"). */
function toggleItem(): MenuItem {
    const item = panelButton()?.menu._getMenuItems()[0];
    if (!item)
        throw new Error('the panel button has no toggle item');
    return item;
}

/** The i-th menu item of the button (0 Pause, 1 Restart video, 2 volume row). */
function menuItem(i: number): MenuItem {
    const item = panelButton()?.menu._getMenuItems()[i];
    if (!item)
        throw new Error(`the panel button has no menu item ${i}`);
    return item;
}

interface VolumeRowChild {
    accessible_name: string;
    emit(signal: string, ...args: unknown[]): void;
}

/** Our children of the volume row (after the item's own ornament icon): speaker, slider bin, value button, entry. */
function volumeRow(): VolumeRowChild[] {
    const children = (menuItem(2) as unknown as {get_children(): VolumeRowChild[]}).get_children().slice(-4);
    if (children.length !== 4)
        throw new Error(`the volume row has ${children.length} children, expected at least 4`);
    return children;
}

/** Shell log written by tools/shell-test.sh next to the sandbox cache dir (console.log is write-only in GJS). */
function shellLog(): string {
    const cache = GLib.getenv('XDG_CACHE_HOME');
    if (!cache)
        throw new Error('XDG_CACHE_HOME not set: not running under tools/shell-test.sh');
    const [, bytes] = Gio.File.new_for_path(`${cache}/../shell.log`).load_contents(null);
    return new TextDecoder().decode(bytes);
}

/** The startNs values the renderer logged for monitor 0 in SetOutputs (a resumed load), oldest first. */
const loadVideoAtLog = (): number[] =>
    [...shellLog().matchAll(/\[mabel-renderer\].*SetOutputs (?:\S+,)?0@(\d+)/g)].map(m => Number(m[1]));

const rendererStatus = (): Record<string, string> =>
    mabelSettings().get_value('renderer-status').deepUnpack() as Record<string, string>;


/** What the renderer logged since `mark` (an earlier `shellLog().length`). */
const logSince = (mark: number): string => shellLog().slice(mark);

const MPRIS_XML = `<node><interface name="org.mpris.MediaPlayer2.Player">
  <property name="PlaybackStatus" type="s" access="read"/>
</interface></node>`;

/**
 * A fake MPRIS player on the nested session bus (the probe runs inside the Shell, so this is the same
 * connection Mabel watches). Async only: a synchronous call to a name owned by this process would hang.
 */
class FakePlayer {
    PlaybackStatus = 'Paused';
    private exported: Gio.DBusExportedObject | null = null;
    private ownerId = 0;

    async start(name: string): Promise<void> {
        const iface = Gio.DBusExportedObject.wrapJSObject(MPRIS_XML, this);
        iface.export(Gio.DBus.session, '/org/mpris/MediaPlayer2');
        this.exported = iface;
        let acquired = false;
        this.ownerId = Gio.bus_own_name_on_connection(Gio.DBus.session, name, Gio.BusNameOwnerFlags.NONE,
            () => { acquired = true; }, null);
        await waitUntil(() => acquired, 5000, `bus name ${name}`);
    }

    setStatus(status: 'Playing' | 'Paused'): void {
        this.PlaybackStatus = status;
        this.exported?.emit_property_changed('PlaybackStatus', new GLib.Variant('s', status));
    }

    stop(): void {
        if (this.ownerId !== 0)
            Gio.bus_unown_name(this.ownerId);
        this.ownerId = 0;
        this.exported?.unexport();
        this.exported = null;
    }
}

async function expectPlaying(want: boolean, what: string, ms = 3000): Promise<void> {
    try {
        await waitUntil(() => playing0() === want, ms, `${what}: playing(0) === ${want}`);
    } catch {
        throw new Error(`${what}: playing(0) is ${String(playing0())}, expected ${want}`);
    }
}

const CACHE_FRAMES = (): string => `${GLib.get_user_cache_dir()}/mabel`;

/** Names of Mabel's own frames (`frame-<16hex>.png`) in the cache dir. */
function frameFiles(): string[] {
    const dir = Gio.File.new_for_path(CACHE_FRAMES());
    if (!dir.query_exists(null))
        return [];
    const names: string[] = [];
    const en = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
    let info;
    while ((info = en.next_file(null)) !== null) {
        if (/^frame-[0-9a-f]{16}\.png$/.test(info.get_name()))
            names.push(info.get_name());
    }
    en.close(null);
    return names;
}

/** A screenshot of the whole stage, as a pixbuf (logical pixels: the probe's monitors have scale 1). */
async function stageShot(): Promise<GdkPixbuf.Pixbuf> {
    const shooter = new Shell.Screenshot();
    const stream = Gio.MemoryOutputStream.new_resizable();
    await new Promise<void>((resolve, reject) => {
        (shooter as unknown as {screenshot(cursor: boolean, out: Gio.OutputStream,
            cb: (o: unknown, res: Gio.AsyncResult) => void): void}).screenshot(false, stream, (_o, res) => {
            try {
                (shooter as unknown as {screenshot_finish(res: Gio.AsyncResult): unknown}).screenshot_finish(res);
                resolve();
            } catch (e) {
                reject(e);
            }
        });
    });
    stream.close(null);
    return GdkPixbuf.Pixbuf.new_from_stream(Gio.MemoryInputStream.new_from_bytes(stream.steal_as_bytes()), null);
}

function rgbAt(pb: GdkPixbuf.Pixbuf, x: number, y: number): number[] {
    const px = pb.get_pixels();
    const i = y * pb.get_rowstride() + x * pb.get_n_channels();
    return [px[i], px[i + 1], px[i + 2]];
}
const isRed = (c: number[]): boolean => c[0] > 200 && c[1] < 60 && c[2] < 60;

const desktopSettings = (): Gio.Settings => new Gio.Settings({schema_id: 'org.gnome.desktop.background'});

// Live overview: Mabel's clones live in the _backgroundGroup of each WorkspaceBackground of the overview.
interface WorkspaceBg extends Clutter.Actor {
    _bgManager: {backgroundActor: Clutter.Actor};
    _backgroundGroup: Clutter.Actor;
}

function workspaceBackgrounds(): WorkspaceBg[] {
    const out: WorkspaceBg[] = [];
    const walk = (a: Clutter.Actor): void => {
        const bg = a as Partial<WorkspaceBg>;
        if (bg._bgManager && bg._backgroundGroup)
            out.push(a as WorkspaceBg);
        for (const c of a.get_children())
            walk(c);
    };
    // Secondary monitors get their overview view (and its background) in layoutManager.overviewGroup, outside
    // Main.overview._overview.
    walk((Main.overview as unknown as {_overview: Clutter.Actor})._overview);
    walk((Main.layoutManager as unknown as {overviewGroup: Clutter.Actor}).overviewGroup);
    return [...new Set(out)];
}

function liveClones(): Array<{clone: Clutter.Clone; bg: WorkspaceBg}> {
    return workspaceBackgrounds().flatMap(bg => bg._backgroundGroup.get_children()
        .filter((c): c is Clutter.Clone => c instanceof Clutter.Clone).map(clone => ({clone, bg})));
}

const boundTo = (clone: Clutter.Clone): Clutter.Actor | null =>
    clone.get_constraints().find((c): c is Clutter.BindConstraint => c instanceof Clutter.BindConstraint)?.source ?? null;

const rendererActor = (): Clutter.Actor | null =>
    (byTitle('mabel-monitor-0')?.get_compositor_private() as Clutter.Actor | null | undefined) ?? null;

async function showOverview(): Promise<void> {
    Main.overview.show();
    await waitUntil(() => Main.overview.visible && !Main.overview.animationInProgress, 5000, 'overview shown');
}

async function hideOverview(): Promise<void> {
    Main.overview.hide();
    await waitUntil(() => !Main.overview.visible && !Main.overview.animationInProgress, 5000, 'overview hidden');
}

/** Every clone shows the current renderer window, sits on the native background and hides it. */
function liveOk(): string | null {
    const clones = liveClones();
    const src = rendererActor();
    if (clones.length === 0)
        return 'no clone';
    for (const {clone, bg} of clones) {
        if (clone.source !== src)
            return 'clone source is not the renderer window';
        if (boundTo(clone) !== bg._bgManager.backgroundActor)
            return 'clone not bound to the current background actor';
        if (bg._bgManager.backgroundActor.opacity !== 0)
            return `native background opacity ${bg._bgManager.backgroundActor.opacity}`;
    }
    return null;
}

const nativeRestored = (): boolean => liveClones().length === 0 &&
    workspaceBackgrounds().every(bg => bg._bgManager.backgroundActor.opacity === 255);

function mabelSettings(): Gio.Settings {
    const path = (Main.extensionManager as unknown as {lookup(uuid: string): {path: string} | undefined})
        .lookup(MABEL_UUID)?.path;
    if (!path)
        throw new Error('Mabel extension not found');
    const src = Gio.SettingsSchemaSource.new_from_directory(`${path}/schemas`, Gio.SettingsSchemaSource.get_default(), false);
    const schema = src.lookup('org.gnome.shell.extensions.mabel', false);
    if (!schema)
        throw new Error('Mabel schema not found');
    return new Gio.Settings({settings_schema: schema});
}

const savedBackground = (): Record<string, string> =>
    mabelSettings().get_value('saved-background').deepUnpack() as Record<string, string>;

/** The frame file URI both picture keys must point at; returns it, or throws a description. */
function ownFrameUri(key: string): string | null {
    const uri = desktopSettings().get_string(key);
    const prefix = `file://${CACHE_FRAMES()}/`;
    if (!uri.startsWith(prefix) || !frameFiles().includes(uri.slice(prefix.length)))
        return null;
    return Gio.File.new_for_uri(uri).query_exists(null) ? uri : null;
}

function procStat(pid: number): string {
    return `${pid} ${statFields(pid)?.slice(0, 2).join(' ') ?? 'gone'}`;
}

const pidGone = (pid: number): boolean => !Gio.File.new_for_path(`/proc/${pid}`).query_exists(null);

function socketFiles(): string[] {
    const dir = Gio.File.new_for_path(`${GLib.get_user_runtime_dir()}/mabel`);
    if (!dir.query_exists(null))
        return [];
    const names: string[] = [];
    const en = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
    let info;
    while ((info = en.next_file(null)) !== null)
        names.push(info.get_name());
    en.close(null);
    return names;
}

export default class MabelProbe extends Extension {
    private focusId = 0;
    // The renderer window kept the focus past the dispatch that gave it (see enable()).
    private rendererKeptFocus = false;
    private testWindow: Gio.Subprocess | null = null;
    private started = false;
    private pass = 0;
    private fail = 0;

    enable(): void {
        // Mutter gives a DESKTOP window the focus as a fallback when no other window can take it,
        // and compat's handler clears it synchronously (depending on handler order, this one may
        // never see it). Whether a "real" focus happened is checked by tools/shell-test.sh on
        // compat's warning; here the renderer must not still hold the focus once idle.
        this.focusId = global.display.connect('notify::focus-window', () => {
            const f = global.display.focus_window;
            if (!isMonitorWindow(f))
                return;
            GLib.idle_add(GLib.PRIORITY_HIGH, () => {
                if (global.display.focus_window === f)
                    this.rendererKeptFocus = true;
                return GLib.SOURCE_REMOVE;
            });
        });
        if (!this.started) {
            // Before Mabel's first enable: wrap the compositor calls (see scanoutNet).
            this.instrumentCompositor();
            // enable/disableExtension() of Mabel makes the manager cycle this extension too.
            this.started = true;
            // MABEL_SHELL_TEST_MONITORS=2 (tools/shell-test.sh) starts the Shell with two virtual monitors and runs
            // only the multi-monitor scenarios.
            if (GLib.getenv('MABEL_SHELL_TEST_MONITORS') === '2')
                void this.runMulti();
            else
                void this.run();
        }
    }

    disable(): void {
        if (this.focusId !== 0)
            global.display.disconnect(this.focusId);
        this.focusId = 0;
        this.closeTestWindow();
    }

    // Net direct-scanout inhibitions (disable_unredirect minus enable_unredirect) requested by Mabel's
    // compat. Only calls whose JS stack passes through compat/gnome51 count: the Shell itself also
    // calls them (overview, screenshots), which would make a plain counter unreliable.
    private scanoutNet = 0;
    private restoreCompositor: (() => void) | null = null;

    private instrumentCompositor(): void {
        const comp = global.compositor as unknown as Record<string, (...a: unknown[]) => unknown>;
        const origDisable = comp['disable_unredirect'];
        const origEnable = comp['enable_unredirect'];
        if (!origDisable || !origEnable)
            throw new Error('compositor has no disable_unredirect/enable_unredirect');
        // Relies on the installed module path containing `compat/gnome51` (build/<uuid>/compat/gnome51/index.js).
        const fromMabel = (): boolean => (new Error().stack ?? '').includes('compat/gnome51');
        comp['disable_unredirect'] = (...a: unknown[]): unknown => {
            if (fromMabel())
                this.scanoutNet++;
            return origDisable.apply(comp, a);
        };
        comp['enable_unredirect'] = (...a: unknown[]): unknown => {
            if (fromMabel())
                this.scanoutNet--;
            return origEnable.apply(comp, a);
        };
        this.restoreCompositor = () => {
            comp['disable_unredirect'] = origDisable;
            comp['enable_unredirect'] = origEnable;
        };
    }

    private async expectScanoutNet(expected: number, what: string): Promise<void> {
        await waitUntil(() => this.scanoutNet === expected, 3000, `${what}: scanout net ${expected}`)
            .catch(() => { throw new Error(`${what}: Mabel's net scanout inhibition is ${this.scanoutNet}, expected ${expected}`); });
        // Stays there (no oscillation, no double disable).
        await sleep(300);
        if (this.scanoutNet !== expected)
            throw new Error(`${what}: scanout net moved to ${this.scanoutNet}, expected to stay ${expected}`);
    }

    /**
     * How many times compat logged the inhibit transition. console.log is read-only in GJS, so read the
     * Shell log that tools/shell-test.sh writes next to the sandbox cache dir ($SB/cache/../shell.log).
     */
    private inhibitLogLines(): number {
        const cache = GLib.getenv('XDG_CACHE_HOME');
        if (!cache)
            throw new Error('XDG_CACHE_HOME not set: not running under tools/shell-test.sh');
        const [, bytes] = Gio.File.new_for_path(`${cache}/../shell.log`).load_contents(null);
        return new TextDecoder().decode(bytes).split('direct scanout inhibited (renderer window on top)').length - 1;
    }

    private kbd: Clutter.VirtualInputDevice | null = null;

    /** Virtual keyboard shared by the scenarios that press Super. */
    private keyboard(): Clutter.VirtualInputDevice {
        if (!this.kbd) {
            const seat = (global.stage as unknown as {context: Clutter.Context}).context.get_backend().get_default_seat();
            this.kbd = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
        }
        return this.kbd;
    }

    private async launchTestWindow(): Promise<Meta.Window> {
        this.closeTestWindow();
        await waitUntil(() => !byTitle('mabel-test-window'), 5000, 'previous test window gone');
        this.testWindow = Gio.Subprocess.new(
            ['gjs', '-m', `${this.path}/test-window.js`], Gio.SubprocessFlags.NONE);
        const tw = await waitUntil(() => {
            const w = byTitle('mabel-test-window');
            return w && w.get_frame_rect().width > 0 ? w : null;
        }, 10_000, 'window mabel-test-window');
        return tw;
    }

    private closeTestWindow(): void {
        this.testWindow?.force_exit();
        this.testWindow = null;
    }

    /** True if `win` gets the focus within `ms`, without anyone activating it. */
    private async focusArrives(win: Meta.Window, ms: number): Promise<boolean> {
        try {
            await waitUntil(() => global.display.focus_window === win, ms, 'focus');
            return true;
        } catch {
            return false;
        }
    }


    /**
     * Runs `fn` with a fresh test window and, whatever happens, puts the shared state back: window closed,
     * workspace 0 active, overview hidden, pause keys at their defaults.
     */
    private async withPauseState(fn: (tw: Meta.Window) => Promise<void>): Promise<void> {
        const tw = await this.launchTestWindow();
        try {
            await fn(tw);
        } finally {
            try {
                this.closeTestWindow();
                await waitUntil(() => !byTitle('mabel-test-window'), 5000, 'test window gone');
                const st = mabelSettings();
                for (const k of ['pause-on-windows', 'pause-in-overview'])
                    st.reset(k);
                if (Main.overview.visible) {
                    Main.overview.hide();
                    await waitUntil(() => !Main.overview.visible && !Main.overview.animationInProgress, 5000, 'overview hidden');
                }
                const ws0 = global.workspace_manager.get_workspace_by_index(0);
                if (ws0 && global.workspace_manager.get_active_workspace() !== ws0)
                    ws0.activate(global.get_current_time());
                await expectPlaying(true, 'pause state restored');
            } catch (e) {
                // Only log: this must not mask the failure that got us here.
                console.log(`${TAG} pause cleanup: ${String(e)}`);
            }
        }
    }

    /** Ticks per second of the playing renderer (3 samples, median). */
    private async playingTicks(): Promise<number> {
        const pid = rendererPids()[0];
        if (pid === undefined)
            throw new Error('no renderer process');
        const samples: number[] = [];
        for (let i = 0; i < 3; i++) {
            const t = await cpuTicks(pid, 1000);
            if (t === null)
                throw new Error('renderer died while sampling CPU');
            samples.push(t);
        }
        return samples.sort((a, b) => a - b)[1] ?? 0;
    }

    private async scenario(name: string, fn: () => Promise<void>): Promise<void> {
        try {
            await fn();
            this.pass++;
            console.log(`${TAG} PASS ${name}`);
        } catch (e) {
            this.fail++;
            console.log(`${TAG} FAIL ${name}: ${e instanceof Error ? e.message : String(e)}`);
        }
    }

    private async runMulti(): Promise<void> {
        await this.scenario('multi-monitor-ids', async () => {
            const mons = await waitUntil(() => {
                const list = mabelInstance()?.compat?.monitors() ?? [];
                return list.length === 2 ? list : null;
            }, 10_000, 'Mabel sees two monitors');
            console.log(`${TAG} ids=${JSON.stringify(mons.map(m => [m.index, m.id, m.name]))}`);
            if (mons.some(m => m.id === ''))
                throw new Error('a monitor has an empty id');
            if (mons[0].id === mons[1].id)
                throw new Error(`both monitors have the id ${mons[0].id}`);
        });

        const mons = mabelInstance()?.compat?.monitors() ?? [];
        const id1 = mons.find(m => m.index === 1)?.id ?? '';
        const st = mabelSettings();
        const setChoices = (c: Record<string, string>): void => {
            st.set_value('monitor-videos', new GLib.Variant('a{ss}', c));
        };
        const policyPlaying = (m: number): boolean | null =>
            (mabelInstance()?.policy as unknown as {playing(m: number): boolean} | null)?.playing(m) ?? null;
        const frameMatches = (i: number): string | null => {
            const w = byTitle(`mabel-monitor-${i}`);
            if (!w)
                return `no window mabel-monitor-${i}`;
            const g = global.display.get_monitor_geometry(i);
            const f = w.get_frame_rect();
            return f.x === g.x && f.y === g.y && f.width === g.width && f.height === g.height ? null
                : `mabel-monitor-${i} at ${f.x},${f.y} ${f.width}x${f.height}, monitor ${g.x},${g.y} ${g.width}x${g.height}`;
        };

        await this.scenario('multi-two-windows', async () => {
            await waitUntil(() => byTitle('mabel-monitor-0') && byTitle('mabel-monitor-1'), 10_000, 'one window per monitor');
            await hideOverview();
            try {
                await waitUntil(() => frameMatches(0) === null && frameMatches(1) === null, 10_000, 'windows on their monitors');
            } catch (e) {
                throw new Error(`${String(e)}: ${frameMatches(0) ?? ''} ${frameMatches(1) ?? ''}`);
            }
        });

        await this.scenario('multi-own-file', async () => {
            const mark = shellLog().length;
            try {
                setChoices({[id1]: GLib.getenv('MABEL_TEST_URI_AUDIO') ?? ''});
                await waitUntil(() => /\[mabel-renderer\].*Load monitor=1$/m.test(logSince(mark)), 10_000, 'monitor 1 reloaded');
                await sleep(500);
                if (/\[mabel-renderer\].*Load monitor=0$/m.test(logSince(mark)))
                    throw new Error('monitor 0 reloaded too');
                if (!byTitle('mabel-monitor-0'))
                    throw new Error('monitor 0 lost its window');
            } finally {
                st.reset('monitor-videos');
            }
        });

        await this.scenario('multi-none', async () => {
            try {
                setChoices({[id1]: 'none'});
                await waitUntil(() => !byTitle('mabel-monitor-1'), 10_000, 'monitor 1 without a window');
                if (!byTitle('mabel-monitor-0'))
                    throw new Error('monitor 0 lost its window');
            } finally {
                st.reset('monitor-videos');
            }
            await waitUntil(() => byTitle('mabel-monitor-1'), 10_000, 'monitor 1 window back');
        });

        await this.scenario('multi-pause-one', async () => {
            await this.withPauseState(async tw => {
                tw.move_to_monitor(1);
                tw.maximize();
                await waitUntil(() => policyPlaying(1) === false, 5000, 'monitor 1 paused');
                if (policyPlaying(0) !== true)
                    throw new Error(`monitor 0 playing=${String(policyPlaying(0))}, expected true`);
            });
        });

        await this.scenario('multi-overview-live', async () => {
            try {
                st.set_boolean('pause-in-overview', false);
                await showOverview();
                const actorOf = (i: number): Clutter.Actor | null =>
                    (byTitle(`mabel-monitor-${i}`)?.get_compositor_private() as Clutter.Actor | null | undefined) ?? null;
                const check = (): string | null => {
                    const clones = liveClones();
                    if (clones.length === 0)
                        return 'no clone';
                    for (const {clone, bg} of clones) {
                        const mon = (bg as unknown as {_monitorIndex: number})._monitorIndex;
                        if (clone.source !== actorOf(mon))
                            return `a clone on monitor ${mon} does not show that monitor's window`;
                    }
                    const cloned = new Set(clones.map(c => c.bg));
                    for (const bg of workspaceBackgrounds()) {
                        const mon = (bg as unknown as {_monitorIndex: number})._monitorIndex;
                        if (actorOf(mon) && !cloned.has(bg))
                            return `an overview background on monitor ${mon} has no live clone`;
                    }
                    return null;
                };
                try {
                    await waitUntil(() => check() === null, 5000, 'live clones per monitor');
                } catch {
                    throw new Error(check() ?? 'timeout');
                }
                const monitorsWithClones = [...new Set(liveClones().map(c => (c.bg as unknown as {_monitorIndex: number})._monitorIndex))];
                const monitorsWithBg = [...new Set(workspaceBackgrounds().map(bg => (bg as unknown as {_monitorIndex: number})._monitorIndex))];
                console.log(`${TAG} overview clones on monitors ${JSON.stringify(monitorsWithClones)}, backgrounds on ${JSON.stringify(monitorsWithBg)}`);
                if (JSON.stringify(monitorsWithClones.sort()) !== '[0,1]')
                    throw new Error(`live clones on monitors ${JSON.stringify(monitorsWithClones)}, expected [0,1]`);
            } finally {
                st.reset('pause-in-overview');
                await hideOverview();
            }
        });

        await this.scenario('multi-lock-resume', async () => {
            await waitUntil(() => (mabelInstance()?.host?.lastPosition(0) ?? 0) > 0 &&
                (mabelInstance()?.host?.lastPosition(1) ?? 0) > 0, 15_000, 'positions on both monitors');
            const mark = shellLog().length;
            try {
                Main.sessionMode.pushMode('unlock-dialog');
                await waitUntil(() => rendererPids().length === 0, 5000, 'no renderer process while locked');
                Main.sessionMode.popMode('unlock-dialog');
                const line = await waitUntil(() => logSince(mark).match(/\[mabel-renderer\].*SetOutputs (\S+)$/m)?.[1] ?? null,
                    10_000, 'SetOutputs from the new renderer');
                if (!/(^|,)0@\d+/.test(line) || !/(^|,)1@\d+/.test(line))
                    throw new Error(`SetOutputs ${line}: expected a start position on both monitors`);
            } finally {
                if (Main.sessionMode.currentMode === 'unlock-dialog')
                    Main.sessionMode.popMode('unlock-dialog');
            }
            await waitUntil(() => byTitle('mabel-monitor-0') && byTitle('mabel-monitor-1'), 10_000, 'windows back after unlock');
        });

        await this.scenario('multi-spanned', async () => {
            const ds = desktopSettings();
            const hidden: Clutter.Actor[] = [];
            try {
                setChoices({[id1]: GLib.getenv('MABEL_TEST_URI_RED') ?? ''});
                await waitUntil(() => ds.get_string('picture-options') === 'spanned', 30_000, 'picture-options spanned');
                const path = GLib.filename_from_uri(ds.get_string('picture-uri'))[0];
                const pb = GdkPixbuf.Pixbuf.new_from_file(path);
                if (pb.get_width() !== 3200 || pb.get_height() !== 1080)
                    throw new Error(`spanned frame is ${pb.get_width()}x${pb.get_height()}, expected 3200x1080`);
                await hideOverview();
                // Look at the desktop background itself: hide the renderer windows for the screenshot.
                for (const i of [0, 1]) {
                    const a = byTitle(`mabel-monitor-${i}`)?.get_compositor_private() as Clutter.Actor | null | undefined;
                    if (a) {
                        a.hide();
                        hidden.push(a);
                    }
                }
                const shot = await waitUntil(async () => {
                    const pbs = await stageShot();
                    return isRed(rgbAt(pbs, 1920 + 640, 512)) ? pbs : null;
                }, 10_000, 'monitor 1 background shows the red video');
                const c0 = rgbAt(shot, 960, 540);
                console.log(`${TAG} spanned background centres: monitor 0 ${JSON.stringify(c0)}, monitor 1 ${JSON.stringify(rgbAt(shot, 2560, 512))}`);
                if (isRed(c0))
                    throw new Error('monitor 0 background shows the red video too');
            } finally {
                for (const a of hidden)
                    a.show();
                st.reset('monitor-videos');
            }
            await waitUntil(() => ds.get_string('picture-options') === 'zoom', 30_000, 'back to zoom with one video');
        });

        await this.scenario('multi-spanned-restore', async () => {
            const ds = desktopSettings();
            try {
                setChoices({[id1]: GLib.getenv('MABEL_TEST_URI_RED') ?? ''});
                await waitUntil(() => ds.get_string('picture-options') === 'spanned', 30_000, 'picture-options spanned');
                Main.extensionManager.disableExtension(MABEL_UUID);
                // The extension manager runs disable() from the enabled-extensions change, not inside this call.
                const got = () => [ds.get_string('picture-uri'), ds.get_string('picture-options')];
                await waitUntil(() => got()[0] === 'file:///mabel-test/user-light.png' && got()[1] === 'centered',
                    5000, `user wallpaper back after disable (now ${JSON.stringify(got())})`);
            } finally {
                st.reset('monitor-videos');
                Main.extensionManager.enableExtension(MABEL_UUID);
            }
            await waitUntil(() => byTitle('mabel-monitor-0') && byTitle('mabel-monitor-1'), 10_000, 'windows back after enable');
        });

        await this.scenario('multi-missing-file', async () => {
            try {
                setChoices({[id1]: 'file:///nonexistent-mabel-test.webm'});
                await waitUntil(() => (rendererStatus()['failed'] ?? '') !== '', 10_000, 'renderer-status lists a failed monitor');
                await waitUntil(() => !byTitle('mabel-monitor-1'), 5000, 'the failed monitor has no window');
                if (!byTitle('mabel-monitor-0') || policyPlaying(0) !== true)
                    throw new Error('monitor 0 stopped playing');
            } finally {
                st.reset('monitor-videos');
            }
            await waitUntil(() => (rendererStatus()['failed'] ?? '') === '' && byTitle('mabel-monitor-1'), 10_000,
                'failure cleared and monitor 1 back');
        });
        console.log(`${TAG} DONE pass=${this.pass} fail=${this.fail}`);
    }

    private async run(): Promise<void> {
        let renderer: Meta.Window | undefined;
        await this.scenario('adopted', async () => {
            const r = await waitUntil(() => byTitle('mabel-monitor-0'), 10_000, 'window mabel-monitor-0');
            renderer = r;
            // The Shell starts in the overview, which hides the window group: Mutter tells the
            // renderer which monitor it is on (and lets it redraw) only once it is visible.
            Main.overview.hide();
            await waitUntil(() => !Main.overview.visible && !Main.overview.animationInProgress, 5000, 'overview hidden');
            // Adoption (type, geometry) completes asynchronously once the window is ready; the
            // whole check must hold within 10 s of the window appearing.
            const problems = (): string[] => {
                const out: string[] = [];
                if (r.get_window_type() !== Meta.WindowType.DESKTOP)
                    out.push(`type is ${r.get_window_type()}, expected DESKTOP`);
                if (!r.is_skip_taskbar())
                    out.push('is_skip_taskbar() is false');
                const mon = global.display.get_monitor_geometry(global.display.get_primary_monitor());
                const f = r.get_frame_rect();
                if (f.x !== mon.x || f.y !== mon.y || f.width !== mon.width || f.height !== mon.height)
                    out.push(`frame ${f.x},${f.y} ${f.width}x${f.height} != monitor ${mon.x},${mon.y} ${mon.width}x${mon.height}`);
                return out;
            };
            try {
                // Stable, not transient: Mutter may clamp the window right after a first correct frame.
                await waitUntil(async () => {
                    if (problems().length > 0)
                        return false;
                    await sleep(1000);
                    return problems().length === 0;
                }, 10_000, 'stable adoption');
            } catch (e) {
                throw new Error(`${String(e)}: ${problems().join('; ')}`);
            }
        });

        await this.scenario('wallpaper-applied', async () => {
            await waitUntil(() => {
                const light = ownFrameUri('picture-uri');
                return light !== null && light === ownFrameUri('picture-uri-dark');
            }, 10_000, 'picture-uri and picture-uri-dark pointing at the same existing frame');
            const bg = desktopSettings();
            if (bg.get_string('picture-options') !== 'zoom')
                throw new Error(`picture-options is ${bg.get_string('picture-options')}, expected zoom`);
            if (!mabelSettings().get_boolean('background-saved'))
                throw new Error('background-saved is false');
            const saved = savedBackground();
            const want = {'picture-uri': 'file:///mabel-test/user-light.png', 'picture-options': 'centered'};
            if (JSON.stringify(Object.entries(saved).sort()) !== JSON.stringify(Object.entries(want).sort()))
                throw new Error(`saved-background is ${JSON.stringify(saved)}, expected ${JSON.stringify(want)}`);
        });

        await this.scenario('renderer-status-ok', async () => {
            const st = await waitUntil(() => {
                const r = rendererStatus();
                return r['state'] === 'ok' && (r['decoder'] ?? '') !== '' ? r : null;
            }, 10_000, 'renderer-status with state ok and a decoder');
            console.log(`${TAG} renderer-status: ${JSON.stringify(st)}`);
        });

        await this.scenario('audio-track-status', async () => {
            const st = mabelSettings();
            const original = st.get_string('video-uri');
            const audioUri = GLib.getenv('MABEL_TEST_URI_AUDIO');
            const originalFrame = ownFrameUri('picture-uri');
            if (!audioUri)
                throw new Error('MABEL_TEST_URI_AUDIO not set');
            try {
                await waitUntil(() => rendererStatus()['audio'] === 'no', 10_000,
                    `audio=no for the clip without a track (status ${JSON.stringify(rendererStatus())})`);
                st.set_string('video-uri', audioUri);
                await waitUntil(() => rendererStatus()['audio'] === 'yes', 15_000,
                    `audio=yes for the clip with a track (status ${JSON.stringify(rendererStatus())})`);
            } finally {
                st.set_string('video-uri', original);
                try {
                    await waitUntil(() => rendererStatus()['audio'] === 'no' && originalFrame !== null
                        && ownFrameUri('picture-uri') === originalFrame && ownFrameUri('picture-uri-dark') === originalFrame,
                    15_000, 'the original clip and its frame back');
                } catch (e) {
                    console.log(`${TAG} audio-track-status cleanup: ${String(e)}`);
                }
            }
        });

        await this.scenario('sound-commands', async () => {
            const st = mabelSettings();
            const primary = global.display.get_primary_monitor();
            try {
                let mark = shellLog().length;
                st.set_boolean('sound-enabled', true);
                await waitUntil(() => logSince(mark).includes(`SetSound monitor=${primary} volume=0.5`), 5000,
                    `SetSound monitor=${primary} volume=0.5 after sound-enabled=true`);
                mark = shellLog().length;
                st.set_int('sound-volume', 80);
                await waitUntil(() => logSince(mark).includes(`SetSound monitor=${primary} volume=0.8`), 5000,
                    'SetSound volume=0.8 after sound-volume=80');
                mark = shellLog().length;
                st.set_boolean('sound-enabled', false);
                await waitUntil(() => logSince(mark).includes('SetSound monitor=-1'), 5000,
                    'SetSound monitor=-1 after sound-enabled=false');
            } finally {
                st.reset('sound-enabled');
                st.reset('sound-volume');
            }
        });

        await this.scenario('mute-other-audio', async () => {
            const st = mabelSettings();
            const player = new FakePlayer();
            try {
                st.set_boolean('sound-enabled', true);
                await sleep(300);
                let mark = shellLog().length;
                await player.start('org.mpris.MediaPlayer2.mabelprobe');
                player.setStatus('Playing');
                await waitUntil(() => logSince(mark).includes('SetMuted muted=true'), 5000,
                    'SetMuted muted=true while another player is Playing');
                mark = shellLog().length;
                player.setStatus('Paused');
                await waitUntil(() => logSince(mark).includes('SetMuted muted=false'), 5000,
                    'SetMuted muted=false after the player paused');
                // Turning the muting preference off must unmute even while the player keeps Playing.
                mark = shellLog().length;
                player.setStatus('Playing');
                await waitUntil(() => logSince(mark).includes('SetMuted muted=true'), 5000, 'muted again');
                mark = shellLog().length;
                st.set_boolean('mute-with-other-audio', false);
                await waitUntil(() => logSince(mark).includes('SetMuted muted=false'), 5000,
                    'SetMuted muted=false after mute-with-other-audio=false');
                // The observer is off now: a player that pauses meanwhile is not seen, and turning the
                // preference back on must not resurrect the stale "someone is playing" (otherAudio reset).
                player.setStatus('Paused');
                await sleep(500);
                mark = shellLog().length;
                st.set_boolean('mute-with-other-audio', true);
                await waitUntil(() => logSince(mark).includes('SetMuted muted=false'), 5000,
                    'SetMuted muted=false after re-enabling the muting with the player Paused');
                if (logSince(mark).includes('SetMuted muted=true'))
                    throw new Error('re-enabling the muting with the player Paused muted the video (stale otherAudio)');
            } finally {
                player.stop();
                st.reset('sound-enabled');
                st.reset('mute-with-other-audio');
                await sleep(300);
            }
        });

        await this.scenario('mute-overview', async () => {
            const st = mabelSettings();
            try {
                st.set_boolean('sound-enabled', true);
                st.set_boolean('pause-in-overview', false);
                st.set_boolean('mute-in-overview', true);
                await sleep(300);
                let mark = shellLog().length;
                await showOverview();
                await waitUntil(() => logSince(mark).includes('SetMuted muted=true'), 5000,
                    'SetMuted muted=true with the overview open');
                mark = shellLog().length;
                await hideOverview();
                await waitUntil(() => logSince(mark).includes('SetMuted muted=false'), 5000,
                    'SetMuted muted=false after the overview closed');
                // Turning the option off while the overview stays open must bring the sound back at once.
                mark = shellLog().length;
                await showOverview();
                await waitUntil(() => logSince(mark).includes('SetMuted muted=true'), 5000, 'muted again');
                mark = shellLog().length;
                st.set_boolean('mute-in-overview', false);
                await waitUntil(() => logSince(mark).includes('SetMuted muted=false'), 5000,
                    'SetMuted muted=false after mute-in-overview=false with the overview open');
            } finally {
                if (Main.overview.visible)
                    await hideOverview();
                st.reset('sound-enabled');
                st.reset('pause-in-overview');
                st.reset('mute-in-overview');
                await sleep(300);
            }
        });

        // mp4 (H.264 4 s + Opus 1 s): qtdemux sends the audio EOS long before the video ends and, with the sound
        // off, that EOS is dropped. Turning the sound on near the end of the clip used to leave the renderer stuck
        // (PAUSED pending PLAYING, 0% CPU, no loop). A webm clip never reproduced it.
        await this.scenario('offload-toggle', async () => {
            const st = mabelSettings();
            const pid = rendererPids()[0];
            try {
                let mark = shellLog().length;
                st.set_boolean('graphics-offload', false);
                await waitUntil(() => logSince(mark).includes('SetOffload enabled=false'), 5000,
                    'SetOffload enabled=false after graphics-offload=false');
                const off = logSince(mark);
                mark = shellLog().length;
                st.reset('graphics-offload');
                await waitUntil(() => logSince(mark).includes('SetOffload enabled=true'), 5000,
                    'SetOffload enabled=true after the reset');
                // Switched live: same renderer, no reload of the video.
                if (rendererPids()[0] !== pid)
                    throw new Error(`renderer restarted: ${pid} -> ${rendererPids()[0]}`);
                if ((off + logSince(mark)).includes('Load monitor='))
                    throw new Error('the video was reloaded');
            } finally {
                st.reset('graphics-offload');
            }
        });

        await this.scenario('sound-on-near-end', async () => {
            const st = mabelSettings();
            const original = st.get_string('video-uri');
            const originalFrame = ownFrameUri('picture-uri');
            const shortAudioUri = GLib.getenv('MABEL_TEST_URI_AUDIO');
            if (!shortAudioUri)
                throw new Error('MABEL_TEST_URI_AUDIO not set');
            const CLIP_MS = 4000;
            const TARGET_MS = 3000; // inside the window measured in isolation (2.5 to 3.8 s)
            const lastMs = (): number | null => {
                const ns = mabelInstance()?.host?.lastPosition(0) ?? null;
                return ns === null ? null : ns / 1_000_000;
            };
            /** Waits for the next Position report (every 2 s) and returns [position ms, monotonic µs]. */
            const nextReport = async (): Promise<[number, number]> => {
                const before = lastMs();
                const ms = await waitUntil(() => {
                    const v = lastMs();
                    return v !== null && v !== before ? v : null;
                }, 5000, 'a new Position report');
                return [ms, GLib.get_monotonic_time()];
            };
            try {
                await expectPlaying(true, 'precondition');
                let soundAt = -1;
                for (let attempt = 1; attempt <= 3 && soundAt < 0; attempt++) {
                    st.reset('sound-enabled');
                    // The fade-out (~0.5 s) turns the audio off only when it ends: a load before that keeps the
                    // audio flag on and the path under test is never taken.
                    await sleep(1500);
                    // A load turns the audio flag off again (a live pipeline keeps it on): reload for each attempt.
                    st.set_string('video-uri', original);
                    await waitUntil(() => rendererStatus()['audio'] === 'no', 15_000, 'the original clip back');
                    st.set_string('video-uri', shortAudioUri);
                    await waitUntil(() => rendererStatus()['audio'] === 'yes', 15_000, 'the mp4 clip loaded');
                    await nextReport();
                    const [pos, at] = await nextReport();
                    let delay = (TARGET_MS - pos + CLIP_MS) % CLIP_MS;
                    if (delay < 300)
                        delay += CLIP_MS;
                    await sleep(Math.max(0, delay - (GLib.get_monotonic_time() - at) / 1000));
                    const mark = shellLog().length;
                    st.set_boolean('sound-enabled', true);
                    const line = await waitUntil(() => /SetSound monitor=0 volume=[\d.]+ positions=0:(\d+)ms/.exec(logSince(mark)),
                        5000, 'SetSound monitor=0 with the position');
                    const ms = Number(line[1]);
                    console.log(`${TAG} sound-on-near-end: attempt ${attempt}, sound on at ${ms} ms`);
                    if (ms >= 2400 && ms <= 3850)
                        soundAt = ms;
                }
                if (soundAt < 0)
                    throw new Error('the sound never went on inside the window (2.4 to 3.85 s): path not exercised');
                const pid = rendererPids()[0];
                if (pid === undefined)
                    throw new Error('no renderer process');
                // A frozen renderer uses no CPU and never loops (its position stays at the end of the clip).
                await sleep(1000);
                const ticks = await cpuTicks(pid, 1000);
                if (ticks === null || ticks <= 2)
                    throw new Error(`renderer stuck after the sound went on at ${soundAt} ms: ${ticks} CPU ticks in 1 s`);
                await waitUntil(() => {
                    const v = lastMs();
                    return v !== null && v < soundAt;
                }, 4000, `a Position report before ${soundAt} ms (the clip looped)`).catch(() => {
                    throw new Error(`the clip did not loop after the sound went on at ${soundAt} ms (last position ${lastMs()} ms)`);
                });
            } finally {
                st.reset('sound-enabled');
                st.set_string('video-uri', original);
                try {
                    await waitUntil(() => rendererStatus()['audio'] === 'no' && originalFrame !== null
                        && ownFrameUri('picture-uri') === originalFrame && ownFrameUri('picture-uri-dark') === originalFrame,
                    15_000, 'the original clip and its frame back');
                } catch (e) {
                    console.log(`${TAG} sound-on-near-end cleanup: ${String(e)}`);
                }
            }
        });

        await this.scenario('fit-mode-new-frame', async () => {
            const st = mabelSettings();
            const before = ownFrameUri('picture-uri');
            if (!before)
                throw new Error('no own frame in picture-uri before changing the fit mode');
            try {
                st.set_string('fit-mode', 'fit');
                const other = await waitUntil(() => {
                    const light = ownFrameUri('picture-uri');
                    return light !== null && light !== before && light === ownFrameUri('picture-uri-dark') ? light : null;
                }, 20_000, 'a different Mabel frame in picture-uri after fit-mode=fit');
                st.set_string('fit-mode', 'fill');
                await waitUntil(() => ownFrameUri('picture-uri') === before && ownFrameUri('picture-uri-dark') === before,
                    20_000, `the original frame back after fit-mode=fill (was ${other})`);
            } finally {
                st.reset('fit-mode');
            }
        });

        await this.scenario('ascii-mode', async () => {
            const st = mabelSettings();
            const before = ownFrameUri('picture-uri');
            if (!before)
                throw new Error('no own frame in picture-uri before turning ASCII mode on');
            const mark = shellLog().length;
            try {
                st.set_boolean('ascii-mode', true);
                await waitUntil(() => logSince(mark).includes('SetAscii enabled=true cell=10 glow=50 dark=false'),
                    10_000, 'the renderer applying ASCII mode');
                const other = await waitUntil(() => {
                    const light = ownFrameUri('picture-uri');
                    return light !== null && light !== before && light === ownFrameUri('picture-uri-dark') ? light : null;
                }, 20_000, 'a different Mabel frame in picture-uri with ASCII mode on');
                // A dragged slider: three quick steps reach the renderer as one change, the last one.
                const dragMark = shellLog().length;
                for (const cell of [12, 14, 16])
                    st.set_int('ascii-cell-size', cell);
                await waitUntil(() => logSince(dragMark).includes('SetAscii enabled=true cell=16'), 5000,
                    'the last cell size reaching the renderer');
                await sleep(1000);
                const sent = logSince(dragMark).match(/SetAscii enabled=true cell=\d+/g) ?? [];
                if (sent.length !== 1)
                    throw new Error(`a dragged cell size sent ${sent.length} changes: ${sent.join(', ')}`);
                await sleep(1000); // a failing effect reports within a frame or two
                const status = rendererStatus();
                if ('effect' in status || 'failed' in status)
                    throw new Error(`renderer-status reports a failure with ASCII mode: ${JSON.stringify(status)}`);
                st.set_boolean('ascii-mode', false);
                await waitUntil(() => ownFrameUri('picture-uri') === before && ownFrameUri('picture-uri-dark') === before,
                    20_000, `the original frame back with ASCII mode off (was ${other})`);
            } finally {
                for (const key of ['ascii-mode', 'ascii-cell-size', 'ascii-glow', 'ascii-dark-characters'])
                    st.reset(key);
            }
        });

        await this.scenario('not-in-alt-tab', async () => {
            if (!renderer)
                throw new Error('no renderer window (adopted failed)');
            const tab = global.display.get_tab_list(Meta.TabList.NORMAL_ALL, null);
            if (tab.includes(renderer))
                throw new Error('renderer window is in the Alt+Tab list');
        });

        // Whether a freshly launched window got focus without activate(), with Mabel running;
        // compared against the same launch with Mabel disabled in `focus-control`.
        let focusedOnItsOwn: boolean | null = null;
        await this.scenario('apps-above', async () => {
            if (!renderer)
                throw new Error('no renderer window (adopted failed)');
            const tw = await this.launchTestWindow();
            // Stacking straight after the launch, before anything activates the window.
            const sorted = global.display.sort_windows_by_stacking([renderer, tw]);
            if (sorted[sorted.length - 1] !== tw)
                throw new Error('test window is not above the renderer window in the stack');
            // A launched app gets the focus by itself (outside the overview), as without Mabel
            // (`focus-control`). No activate(): it would mask a focus problem caused by Mabel.
            focusedOnItsOwn = await this.focusArrives(tw, 2000);
            if (!focusedOnItsOwn)
                throw new Error(`launched window not focused; focus_window=${global.display.focus_window?.get_title() ?? null}`);
            // Nothing (e.g. compat's focus safeguard) may take the focus back.
            const deadline = GLib.get_monotonic_time() + 1_000_000;
            while (GLib.get_monotonic_time() < deadline) {
                if (global.display.focus_window !== tw)
                    throw new Error(`focus left the test window for ${global.display.focus_window?.get_title() ?? null}`);
                await sleep(50);
            }
        });

        await this.scenario('workspace-switch', async () => {
            // The renderer window is sticky and DESKTOP-typed: on an empty workspace Mutter gives it
            // the fallback focus. The safeguard must not activate() a window of another workspace
            // (that switches back to it) and must not leave the renderer focused.
            const tw = byTitle('mabel-test-window');
            if (!tw || !renderer)
                throw new Error('no test/renderer window (apps-above failed)');
            const wm = global.workspace_manager;
            if (wm.get_n_workspaces() < 2)
                wm.append_new_workspace(false, global.get_current_time());
            const ws0 = wm.get_workspace_by_index(0);
            const ws1 = wm.get_workspace_by_index(1);
            if (!ws0 || !ws1)
                throw new Error('workspaces 0/1 missing');
            // Switch like a user (Super+Page_Down/Up, a GNOME default for switch-to-workspace-right/left;
            // Ctrl+Alt+Down did not switch headless), so the switch has a real event timestamp. The bounce-back regression is also gated by shell-test.sh's
            // "received focus" check on the Shell log.
            const kbd = this.keyboard();
            const chord = (key: number): void => {
                const t = (): number => GLib.get_monotonic_time();
                kbd.notify_keyval(t(), Clutter.KEY_Super_L, Clutter.KeyState.PRESSED);
                kbd.notify_keyval(t(), key, Clutter.KeyState.PRESSED);
                kbd.notify_keyval(t(), key, Clutter.KeyState.RELEASED);
                kbd.notify_keyval(t(), Clutter.KEY_Super_L, Clutter.KeyState.RELEASED);
            };
            // compat clears the fallback focus synchronously inside its own notify::focus-window
            // handler, so a display-level watcher never sees it; the window's own signal does.
            let rendererFocused = false;
            const id = renderer.connect('focus', () => { rendererFocused = true; });
            try {
                chord(Clutter.KEY_Page_Down);
                await waitUntil(() => wm.get_active_workspace() === ws1, 3000, 'workspace 1 active');
                await sleep(300);
                const deadline = GLib.get_monotonic_time() + 1_000_000;
                while (GLib.get_monotonic_time() < deadline) {
                    if (wm.get_active_workspace() !== ws1)
                        throw new Error('the active workspace left index 1 by itself');
                    if (isMonitorWindow(global.display.focus_window))
                        throw new Error('the renderer window holds the focus on the empty workspace');
                    await sleep(50);
                }
            } finally {
                renderer.disconnect(id);
            }
            if (!rendererFocused)
                throw new Error('the renderer window never got the fallback focus on the empty workspace: the fallback path was not exercised');
            for (const expected of [true, false]) {
                kbd.notify_keyval(GLib.get_monotonic_time(), Clutter.KEY_Super_L, Clutter.KeyState.PRESSED);
                kbd.notify_keyval(GLib.get_monotonic_time(), Clutter.KEY_Super_L, Clutter.KeyState.RELEASED);
                await waitUntil(() => Main.overview.visible === expected, 2000,
                    `one Super press -> overview.visible=${expected}`);
                await waitUntil(() => !Main.overview.animationInProgress, 3000, 'overview animation end');
                if (isMonitorWindow(global.display.focus_window))
                    throw new Error('the renderer window has the focus after a Super press');
            }
            chord(Clutter.KEY_Page_Up);
            await waitUntil(() => wm.get_active_workspace() === ws0, 3000, 'workspace 0 active');
            await waitUntil(() => global.display.focus_window === tw, 3000, 'test window focused again by itself');
        });

        await this.scenario('minimized-window', async () => {
            // With the only app window minimized, Mutter falls back to the DESKTOP renderer window;
            // the safeguard must neither unminimize the app window nor leave the renderer focused.
            const tw = byTitle('mabel-test-window');
            if (!tw || !renderer)
                throw new Error('no test/renderer window (apps-above failed)');
            tw.minimize();
            await waitUntil(() => tw.minimized, 3000, 'test window minimized');
            const deadline = GLib.get_monotonic_time() + 1_000_000;
            while (GLib.get_monotonic_time() < deadline) {
                if (!tw.minimized)
                    throw new Error('the test window was unminimized by itself');
                if (isMonitorWindow(global.display.focus_window))
                    throw new Error('the renderer window holds the focus while the app window is minimized');
                await sleep(50);
            }
            tw.unminimize();
            await waitUntil(() => !tw.minimized, 3000, 'test window unminimized');
            // Test setup (not the behaviour under test): give the window the focus back for the next scenario.
            tw.activate(global.get_current_time());
            await waitUntil(() => global.display.focus_window === tw, 3000, 'test window focused again');
        });

        await this.scenario('scanout-inhibit', async () => {
            // Direct scanout of the topmost opaque monitor-sized window skips composing the panel.
            // Mabel must hold exactly one inhibition while the renderer window is the topmost showing
            // window of the active workspace, and none otherwise.
            const tw = byTitle('mabel-test-window');
            if (!tw || !renderer)
                throw new Error('no test/renderer window (apps-above failed)');
            const wm = global.workspace_manager;
            const ws0 = wm.get_workspace_by_index(0);
            const ws1 = wm.get_workspace_by_index(1);
            if (!ws0 || !ws1)
                throw new Error('workspaces 0/1 missing');
            try {
                await this.expectScanoutNet(0, 'test window on top, workspace 0');
                const logged = this.inhibitLogLines();
                // Test setup: switching workspace programmatically (the user path is covered by workspace-switch).
                ws1.activate(global.get_current_time());
                await waitUntil(() => wm.get_active_workspace() === ws1, 3000, 'workspace 1 active');
                await this.expectScanoutNet(1, 'empty workspace');
                if (this.inhibitLogLines() <= logged)
                    throw new Error('compat did not log "direct scanout inhibited (renderer window on top)"');
                ws0.activate(global.get_current_time());
                await waitUntil(() => wm.get_active_workspace() === ws0, 3000, 'workspace 0 active');
                await this.expectScanoutNet(0, 'back on workspace 0');
                tw.minimize();
                await waitUntil(() => tw.minimized, 3000, 'test window minimized');
                await this.expectScanoutNet(1, 'only app window minimized');
                tw.unminimize();
                await waitUntil(() => !tw.minimized, 3000, 'test window unminimized');
                await this.expectScanoutNet(0, 'app window unminimized');
                // The only app window leaves the active workspace: the renderer is on top there.
                tw.change_workspace_by_index(1, false);
                await waitUntil(() => !tw.located_on_workspace(ws0), 3000, 'test window on workspace 1');
                await this.expectScanoutNet(1, 'app window moved to workspace 1');
                tw.change_workspace_by_index(0, false);
                await waitUntil(() => tw.located_on_workspace(ws0), 3000, 'test window back on workspace 0');
                await this.expectScanoutNet(0, 'app window moved back');
            } finally {
                // Restore state (test setup, R11) so a failure here does not cascade.
                if (wm.get_active_workspace() !== ws0)
                    ws0.activate(global.get_current_time());
                if (tw.minimized)
                    tw.unminimize();
                if (!tw.located_on_workspace(ws0))
                    tw.change_workspace_by_index(0, false);
                tw.activate(global.get_current_time());
                try {
                    await waitUntil(() => global.display.focus_window === tw, 3000, 'test window focused again');
                } catch (e) {
                    // Only log: this must not mask the failure that got us here.
                    console.log(`${TAG} scanout-inhibit cleanup: ${String(e)}`);
                }
            }
        });

        await this.scenario('focus-after-last-window', async () => {
            // Closing the only app window makes Mutter fall back to the DESKTOP-typed renderer
            // window; compat must take the focus away from it.
            const tw = byTitle('mabel-test-window');
            if (!tw || !renderer)
                throw new Error('no test/renderer window (apps-above failed)');
            // The renderer's own `focus` signal proves the fallback path ran (compat clears the focus
            // synchronously, so a display-level watcher would not see it).
            let rendererFocused = false;
            const fid = renderer.connect('focus', () => { rendererFocused = true; });
            try {
                this.closeTestWindow();
                await waitUntil(() => !byTitle('mabel-test-window'), 5000, 'test window gone');
                await sleep(500);
            } finally {
                renderer.disconnect(fid);
            }
            if (!rendererFocused)
                throw new Error('the renderer window never got the fallback focus after the last app window closed: the fallback path was not exercised');
            const f = global.display.focus_window;
            if (f && isMonitorWindow(f))
                throw new Error('the renderer window holds the focus after the last app window closed');
            // R10: the fallback focus is accepted only because Super still works on the first press.
            if (Main.overview.visible)
                throw new Error('overview unexpectedly visible before the Super check');
            const dev = this.keyboard();
            for (const expected of [true, false]) {
                dev.notify_keyval(GLib.get_monotonic_time(), Clutter.KEY_Super_L, Clutter.KeyState.PRESSED);
                dev.notify_keyval(GLib.get_monotonic_time(), Clutter.KEY_Super_L, Clutter.KeyState.RELEASED);
                await waitUntil(() => Main.overview.visible === expected, 2000,
                    `one Super press -> overview.visible=${expected}`);
                await waitUntil(() => !Main.overview.animationInProgress, 3000, 'overview animation end');
                if (isMonitorWindow(global.display.focus_window))
                    throw new Error('the renderer window has the focus after a Super press');
            }
        });

        await this.scenario('pause-maximized', async () => {
            await this.withPauseState(async tw => {
                await expectPlaying(true, 'window not maximized');
                const pid = rendererPids()[0];
                if (pid === undefined)
                    throw new Error('no renderer process');
                const base = await this.playingTicks();
                const limit = pausedLimit(base);
                tw.maximize();
                await expectPlaying(false, 'maximized');
                await sleep(500);
                const paused = await cpuTicks(pid, 1000);
                if (paused === null || paused > limit)
                    throw new Error(`renderer CPU while paused is ${String(paused)} ticks/s, limit ${limit} (playing ${base})`);
                tw.unmaximize();
                await expectPlaying(true, 'unmaximized');
                // Resume must reach the renderer: it decodes again (same sampling as the calibration).
                await waitUntil(async () => {
                    const t = await cpuTicks(pid, 1000);
                    return t !== null && t > limit;
                }, 5000, `renderer CPU > ${limit} ticks/s after unmaximize (playing ${base})`);
            });
        });

        await this.scenario('pause-fullscreen', async () => {
            await this.withPauseState(async tw => {
                tw.make_fullscreen();
                await expectPlaying(false, 'fullscreen');
                tw.unmake_fullscreen();
                await expectPlaying(true, 'left fullscreen');
            });
        });

        await this.scenario('pause-hidden-windows', async () => {
            await this.withPauseState(async tw => {
                const wm = global.workspace_manager;
                const ws0 = wm.get_workspace_by_index(0);
                if (wm.get_n_workspaces() < 2)
                    wm.append_new_workspace(false, global.get_current_time());
                if (!ws0)
                    throw new Error('workspace 0 missing');
                tw.maximize();
                await expectPlaying(false, 'maximized');
                tw.minimize();
                await expectPlaying(true, 'maximized and minimized');
                tw.unminimize();
                await expectPlaying(false, 'unminimized');
                tw.change_workspace_by_index(1, false);
                await waitUntil(() => !tw.located_on_workspace(ws0), 3000, 'test window on workspace 1');
                await expectPlaying(true, 'maximized window on another workspace');
                tw.change_workspace_by_index(0, false);
                await waitUntil(() => tw.located_on_workspace(ws0), 3000, 'test window back on workspace 0');
                await expectPlaying(false, 'window back on the active workspace');
                // Switching the active workspace (not just moving the window) must follow too.
                const ws1 = wm.get_workspace_by_index(1);
                if (!ws1)
                    throw new Error('workspace 1 missing');
                tw.change_workspace_by_index(1, false);
                await waitUntil(() => !tw.located_on_workspace(ws0), 3000, 'test window on workspace 1');
                ws1.activate(global.get_current_time());
                await waitUntil(() => wm.get_active_workspace() === ws1, 3000, 'workspace 1 active');
                await expectPlaying(false, 'maximized window on the active workspace 1');
                ws0.activate(global.get_current_time());
                await waitUntil(() => wm.get_active_workspace() === ws0, 3000, 'workspace 0 active');
                await expectPlaying(true, 'workspace 0 active, window on workspace 1');
                tw.change_workspace_by_index(0, false);
                await waitUntil(() => tw.located_on_workspace(ws0), 3000, 'test window back on workspace 0 (2)');
                await expectPlaying(false, 'window back on workspace 0 again');
                // `unmanaged` may still list the window: closing must not leave the monitor paused.
                this.closeTestWindow();
                await waitUntil(() => !byTitle('mabel-test-window'), 5000, 'test window gone');
                await expectPlaying(true, 'maximized window closed');
            });
        });

        await this.scenario('pause-overview', async () => {
            await this.withPauseState(async () => {
                await expectPlaying(true, 'overview hidden, no maximized window');
                Main.overview.show();
                await expectPlaying(false, 'overview showing');
                Main.overview.hide();
                await waitUntil(() => !Main.overview.visible && !Main.overview.animationInProgress, 5000, 'overview hidden');
                await expectPlaying(true, 'overview hidden again');
                mabelSettings().set_boolean('pause-in-overview', false);
                Main.overview.show();
                await waitUntil(() => Main.overview.visible && !Main.overview.animationInProgress, 5000, 'overview shown');
                await sleep(500);
                await expectPlaying(true, 'overview showing with pause-in-overview=false');
            });
        });

        await this.scenario('overview-live', async () => {
            const st = mabelSettings();
            try {
                st.set_boolean('pause-in-overview', false);
                await showOverview();
                await waitUntil(() => liveOk() === null, 3000, `live clones (${String(liveOk())})`);
                if (liveClones().some(({clone}) => clone.get_effects().length !== 1))
                    throw new Error('rounded corners: expected one effect per clone');
                await expectPlaying(true, 'live overview');
                st.set_boolean('overview-rounded-corners', false);
                await waitUntil(() => liveClones().length > 0 &&
                    liveClones().every(({clone}) => clone.get_effects().length === 0), 1000, 'square corners: no effect');
                st.set_boolean('pause-in-overview', true);
                await waitUntil(nativeRestored, 1000, 'pause while open: native background back');
                await expectPlaying(false, 'pause while open');
                st.set_boolean('pause-in-overview', false);
                await waitUntil(() => liveOk() === null, 1000, 'live again while open');
                await hideOverview();
                st.set_boolean('pause-in-overview', true);
                await showOverview();
                await sleep(300);
                if (!nativeRestored())
                    throw new Error('paused overview still has clones or a hidden native background');
            } finally {
                st.reset('pause-in-overview');
                st.reset('overview-rounded-corners');
                if (Main.overview.visible)
                    await hideOverview();
            }
        });

        await this.scenario('overview-live-rebuild', async () => {
            const st = mabelSettings();
            try {
                st.set_boolean('pause-in-overview', false);
                await showOverview();
                await waitUntil(() => liveOk() === null, 3000, 'live clones');
                const before = liveClones()[0]?.bg;
                // Every background must carry its clone as soon as it is constructed: one that waits shows the
                // still frame for a few frames (seen as a flash at the start of every touchpad swipe).
                const proto = Workspace.WorkspaceBackground.prototype as unknown as {_init: (...a: unknown[]) => void};
                const wrapped = proto._init;
                const born: boolean[] = [];
                proto._init = function (this: WorkspaceBg, ...args: unknown[]): void {
                    wrapped.apply(this, args);
                    born.push(this._backgroundGroup.get_children().some(c => c instanceof Clutter.Clone) &&
                        this._bgManager.backgroundActor.opacity === 0);
                };
                try {
                    // A touchpad swipe in the open overview rebuilds every workspace background without 'showing'.
                    (Main.overview as unknown as {_overview: {controls: {prepareToEnterOverview(): void}}})
                        ._overview.controls.prepareToEnterOverview();
                } finally {
                    proto._init = wrapped;
                }
                if (born.length === 0)
                    throw new Error('no overview background was rebuilt');
                if (born.some(ok => !ok))
                    throw new Error(`backgrounds born without their clone: ${JSON.stringify(born)}`);
                await waitUntil(() => {
                    const now = liveClones()[0]?.bg;
                    return now !== undefined && now !== before && liveOk() === null;
                }, 3000, `clones on the rebuilt backgrounds (${String(liveOk())})`);
            } finally {
                st.reset('pause-in-overview');
                if (Main.overview.visible)
                    await hideOverview();
            }
        });

        await this.scenario('overview-live-windows', async () => {
            await this.withPauseState(async tw => {
                mabelSettings().set_boolean('pause-in-overview', false);
                tw.maximize();
                await expectPlaying(false, 'maximized window, overview closed');
                await showOverview();
                await expectPlaying(true, 'maximized window, live overview open');
                await hideOverview();
                await expectPlaying(false, 'maximized window, overview closed again');
            });
        });

        await this.scenario('overview-live-bg-changed', async () => {
            const st = mabelSettings();
            try {
                st.set_boolean('pause-in-overview', false);
                await showOverview();
                await waitUntil(() => liveOk() === null, 3000, 'live clones');
                const before = liveClones()[0]?.bg._bgManager.backgroundActor;
                // A new fit mode makes Mabel write a new still frame, and the Shell swaps the background actor.
                st.set_string('fit-mode', 'fit');
                await waitUntil(() => {
                    const now = liveClones()[0]?.bg._bgManager.backgroundActor;
                    return now !== undefined && now !== before && liveOk() === null;
                }, 8000, `clone follows the new background actor (${String(liveOk())})`);
            } finally {
                st.reset('fit-mode');
                st.reset('pause-in-overview');
                if (Main.overview.visible)
                    await hideOverview();
            }
        });

        await this.scenario('pause-prefs', async () => {
            await this.withPauseState(async tw => {
                const st = mabelSettings();
                tw.maximize();
                await expectPlaying(false, 'maximized, default mode');
                st.set_string('pause-on-windows', 'fullscreen');
                await expectPlaying(true, 'mode fullscreen, window maximized');
                st.set_string('pause-on-windows', 'never');
                await expectPlaying(true, 'mode never, window maximized');
                st.set_string('pause-on-windows', 'maximized');
                await expectPlaying(false, 'mode maximized again');
                tw.unmaximize();
                await expectPlaying(true, 'unmaximized');
                tw.activate(global.get_current_time());
                await waitUntil(() => global.display.focus_window === tw, 3000, 'test window focused');
                st.set_string('pause-on-windows', 'focused');
                await expectPlaying(false, 'mode focused, ordinary window focused');
                st.set_string('pause-on-windows', 'maximized');
                await expectPlaying(true, 'mode maximized, ordinary window focused');
            });
        });

        await this.scenario('pause-survives-crash', async () => {
            await this.withPauseState(async tw => {
                const base = await this.playingTicks();
                const limit = pausedLimit(base);
                tw.maximize();
                await expectPlaying(false, 'maximized');
                const oldPid = rendererPids()[0];
                if (oldPid === undefined)
                    throw new Error('no renderer process');
                Gio.Subprocess.new(['kill', '-KILL', String(oldPid)], Gio.SubprocessFlags.NONE);
                await waitUntil(() => pidGone(oldPid), 3000, `/proc of old renderer ${oldPid} gone`);
                const fresh = await waitUntil(() => {
                    const w = byTitle('mabel-monitor-0');
                    return w && w.get_pid() !== oldPid && w.get_frame_rect().width > 0 ? w : null;
                }, 10_000, 'restarted renderer window adopted');
                const newPid = fresh.get_pid();
                // The new renderer decodes and sets up at start; it must settle at the paused level and
                // stay there (a renderer that was born playing never gets below the limit).
                await waitUntil(async () => {
                    const t = await cpuTicks(newPid, 1000);
                    return t !== null && t <= limit;
                }, 10_000, `restarted renderer CPU <= ${limit} ticks/s (playing ${base})`);
                await expectPlaying(false, 'still maximized after the restart');
                tw.unmaximize();
                await expectPlaying(true, 'unmaximized after the restart');
            });
        });

        await this.scenario('super-20-of-20', async () => {
            const dev = this.keyboard();
            for (let i = 1; i <= 20; i++) {
                const expected = !Main.overview.visible;
                dev.notify_keyval(GLib.get_monotonic_time(), Clutter.KEY_Super_L, Clutter.KeyState.PRESSED);
                dev.notify_keyval(GLib.get_monotonic_time(), Clutter.KEY_Super_L, Clutter.KeyState.RELEASED);
                try {
                    await waitUntil(() => Main.overview.visible === expected, 2000, `overview.visible=${expected}`);
                } catch (e) {
                    throw new Error(`press ${i}/20: ${e instanceof Error ? e.message : String(e)}`);
                }
                await waitUntil(() => !Main.overview.animationInProgress, 3000, 'overview animation end');
                await sleep(150);
            }
        });

        await this.scenario('restart-after-crash', async () => {
            const old = await waitUntil(() => byTitle('mabel-monitor-0'), 5000, 'renderer window');
            const oldPid = old.get_pid();
            Gio.Subprocess.new(['kill', '-KILL', String(oldPid)], Gio.SubprocessFlags.NONE);
            await waitUntil(() => pidGone(oldPid), 3000, `/proc of old renderer ${oldPid} gone`);
            const fresh = await waitUntil(() => {
                const w = byTitle('mabel-monitor-0');
                return w && w.get_pid() !== oldPid ? w : null;
            }, 5000, `new mabel-monitor-0 (old pid ${oldPid})`);
            // A restarted renderer must be fully up again (window ready and sized), not just present.
            await waitUntil(() => fresh.get_frame_rect().width > 0, 5000, 'restarted window sized');
        });

        await this.scenario('sound-survives-crash', async () => {
            const st = mabelSettings();
            const primary = global.display.get_primary_monitor();
            try {
                st.set_boolean('sound-enabled', true);
                await waitUntil(() => {
                    const lines = shellLog().split('\n').filter(l => /\[mabel-renderer\].*SetSound/.test(l));
                    return lines.length > 0 && lines[lines.length - 1]?.includes(`monitor=${primary}`);
                }, 5000, 'sound on before the crash');
                const oldPid = rendererPids()[0];
                if (oldPid === undefined)
                    throw new Error('no renderer process');
                const mark = shellLog().length;
                Gio.Subprocess.new(['kill', '-KILL', String(oldPid)], Gio.SubprocessFlags.NONE);
                await waitUntil(() => pidGone(oldPid), 3000, `/proc of old renderer ${oldPid} gone`);
                await waitUntil(() => /\[mabel-renderer\].*SetOutputs 0$/m.test(logSince(mark)), 10_000,
                    'SetOutputs from the restarted renderer');
                // Fully up again (window ready and sized) before the next scenario, like restart-after-crash.
                await waitUntil(() => {
                    const w = byTitle('mabel-monitor-0');
                    return w && w.get_pid() !== oldPid && w.get_frame_rect().width > 0;
                }, 10_000, 'restarted renderer window adopted');
                const fresh = logSince(mark);
                const iSound = fresh.search(new RegExp(`\\[mabel-renderer\\].*SetSound monitor=${primary} volume=0.5`));
                const iLoad = fresh.search(/\[mabel-renderer\].*SetOutputs 0$/m);
                if (iSound < 0)
                    throw new Error('the restarted renderer never got SetSound monitor=primary');
                if (iSound > iLoad)
                    throw new Error('SetSound came after SetOutputs in the restarted renderer');
            } finally {
                st.reset('sound-enabled');
            }
        });

        await this.scenario('lock-keeps-frame', async () => {
            const frameBefore = ownFrameUri('picture-uri');
            if (!frameBefore)
                throw new Error('no own frame in picture-uri before locking');
            const savedBefore = JSON.stringify(Object.entries(savedBackground()).sort());
            try {
                Main.sessionMode.pushMode('unlock-dialog');
                await waitUntil(() => rendererPids().length === 0, 5000, 'no renderer process while locked');
                await waitUntil(() => !windows().some(w => isMonitorWindow(w)), 5000, 'no mabel-monitor-* while locked');
                await sleep(1000);
                if (rendererPids().length > 0 || windows().some(w => isMonitorWindow(w)))
                    throw new Error('renderer came back while locked');
                if (!mabelSettings().get_boolean('background-saved'))
                    throw new Error('background-saved is false while locked');
                if (desktopSettings().get_string('picture-uri') !== frameBefore)
                    throw new Error('picture-uri changed while locked');
                if (!Gio.File.new_for_uri(frameBefore).query_exists(null))
                    throw new Error('frame file removed while locked');
                Main.sessionMode.popMode('unlock-dialog');
                const w = await waitUntil(() => {
                    const m = byTitle('mabel-monitor-0');
                    return m && m.get_frame_rect().width > 0 ? m : null;
                }, 10_000, 'mabel-monitor-0 adopted after unlock');
                if (w.get_frame_rect().width <= 0)
                    throw new Error('window not sized');
                await sleep(1000);
                if (desktopSettings().get_string('picture-uri') !== frameBefore)
                    throw new Error('picture-uri differs after unlock');
                if (JSON.stringify(Object.entries(savedBackground()).sort()) !== savedBefore)
                    throw new Error('saved-background changed across lock/unlock');
            } finally {
                if (Main.sessionMode.currentMode === 'unlock-dialog')
                    Main.sessionMode.popMode('unlock-dialog');
            }
        });

        await this.scenario('lock-resume-position', async () => {
            // The renderer reports its position every 2 s while playing; the lock must carry the last one over.
            await waitUntil(() => (mabelInstance()?.host?.lastPosition(0) ?? 0) > 0, 15_000,
                'a renderer position above zero before locking');
            const loadsBefore = loadVideoAtLog().length;
            const lastBeforeLock = mabelInstance()?.host?.lastPosition(0) ?? null;
            if (lastBeforeLock === null)
                throw new Error('no lastPosition(0) captured before locking');
            try {
                Main.sessionMode.pushMode('unlock-dialog');
                await waitUntil(() => rendererPids().length === 0, 5000, 'no renderer process while locked');
                Main.sessionMode.popMode('unlock-dialog');
                await waitUntil(() => {
                    const m = byTitle('mabel-monitor-0');
                    return m && m.get_frame_rect().width > 0 ? m : null;
                }, 10_000, 'mabel-monitor-0 adopted after unlock');
                const loads = await waitUntil(() => {
                    const l = loadVideoAtLog();
                    return l.length > loadsBefore ? l : null;
                }, 5000, 'the new renderer logging resumed SetOutputs');
                const startNs = loads[loads.length - 1] ?? 0;
                if (startNs <= 0)
                    throw new Error(`resumed SetOutputs startNs=${startNs}, expected a position above zero`);
                // The last report may be one 2 s tick newer than the one captured before the lock, never older.
                if (startNs < lastBeforeLock || startNs - lastBeforeLock > 2_500_000_000)
                    throw new Error(`resumed SetOutputs startNs=${startNs}, lastPosition(0) before the lock was ${lastBeforeLock}`);
            } finally {
                if (Main.sessionMode.currentMode === 'unlock-dialog')
                    Main.sessionMode.popMode('unlock-dialog');
            }
        });

        await this.scenario('lock-resume-paused', async () => {
            // A renderer born paused (maximized window) never ticks: its position must still reach the shell,
            // so that a second lock keeps resuming from the same spot.
            await this.withPauseState(async tw => {
                tw.maximize();
                await expectPlaying(false, 'maximized');
                const pausedAt = await waitUntil(() => mabelInstance()?.host?.lastPosition(0) ?? null, 5000,
                    'a position reported at the pause');
                const lockCycle = async (what: string): Promise<number> => {
                    const loadsBefore = loadVideoAtLog().length;
                    try {
                        Main.sessionMode.pushMode('unlock-dialog');
                        await waitUntil(() => rendererPids().length === 0, 5000, `no renderer process while locked (${what})`);
                        Main.sessionMode.popMode('unlock-dialog');
                        const loads = await waitUntil(() => {
                            const l = loadVideoAtLog();
                            return l.length > loadsBefore ? l : null;
                        }, 10_000, `resumed SetOutputs logged after the ${what} unlock`);
                        await waitUntil(() => {
                            const m = byTitle('mabel-monitor-0');
                            return m && m.get_frame_rect().width > 0 ? m : null;
                        }, 10_000, `mabel-monitor-0 adopted after the ${what} unlock`);
                        await expectPlaying(false, `still maximized after the ${what} unlock`);
                        return loads[loads.length - 1] ?? 0;
                    } finally {
                        if (Main.sessionMode.currentMode === 'unlock-dialog')
                            Main.sessionMode.popMode('unlock-dialog');
                    }
                };
                const first = await lockCycle('first');
                await waitUntil(() => mabelInstance()?.host?.lastPosition(0) ?? null, 5000,
                    'a position reported by the renderer born paused');
                const second = await lockCycle('second');
                for (const [name, v] of [['first', first], ['second', second]] as const) {
                    if (Math.abs(v - pausedAt) > 2_000_000_000)
                        throw new Error(`${name} resumed SetOutputs startNs=${v}, paused position was ${pausedAt}`);
                }
            });
        });

        await this.scenario('sound-off-after-unlock', async () => {
            // Every start (login, unlock) is silent unless sound-at-session-start is on, and the new renderer
            // must never get the sound on, not even for a moment.
            const st = mabelSettings();
            const primary = global.display.get_primary_monitor();
            const soundOn = new RegExp(`\\[mabel-renderer\\].*SetSound monitor=${primary} `);
            const lockCycle = async (what: string): Promise<void> => {
                Main.sessionMode.pushMode('unlock-dialog');
                await waitUntil(() => rendererPids().length === 0, 5000, `no renderer process while locked (${what})`);
                Main.sessionMode.popMode('unlock-dialog');
                await waitUntil(() => {
                    const m = byTitle('mabel-monitor-0');
                    return m && m.get_frame_rect().width > 0 ? m : null;
                }, 10_000, `mabel-monitor-0 adopted after the ${what} unlock`);
            };
            try {
                st.set_boolean('sound-enabled', true);
                let mark = shellLog().length;
                await waitUntil(() => soundOn.test(logSince(mark)), 5000, 'sound on before the lock');
                mark = shellLog().length;
                await lockCycle('default');
                await waitUntil(() => !st.get_boolean('sound-enabled'), 5000, 'sound-enabled false after the unlock');
                await sleep(1000);
                if (soundOn.test(logSince(mark)))
                    throw new Error('the renderer got the sound on after the unlock');

                st.set_boolean('sound-at-session-start', true);
                st.set_boolean('sound-enabled', true);
                await sleep(300);
                mark = shellLog().length;
                await lockCycle('opt-in');
                await waitUntil(() => soundOn.test(logSince(mark)), 5000, 'sound on after the opt-in unlock');
                if (!st.get_boolean('sound-enabled'))
                    throw new Error('sound-enabled turned off with sound-at-session-start on');
            } finally {
                if (Main.sessionMode.currentMode === 'unlock-dialog')
                    Main.sessionMode.popMode('unlock-dialog');
                st.reset('sound-enabled');
                st.reset('sound-at-session-start');
                await sleep(300);
            }
        });

        await this.scenario('panel-button', async () => {
            const st = mabelSettings();
            try {
                await waitUntil(() => panelButton(), 3000, 'statusArea[mabel] with the default show-panel-button');
                st.set_boolean('show-panel-button', false);
                await waitUntil(() => !panelButton(), 3000, 'statusArea[mabel] gone with show-panel-button=false');
                st.set_boolean('show-panel-button', true);
                await waitUntil(() => panelButton(), 3000, 'statusArea[mabel] back with show-panel-button=true');
                if (toggleItem().label.text !== 'Pause')
                    throw new Error(`label is ${toggleItem().label.text}, expected Pause`);
                if (menuItem(1).label.text !== 'Restart video')
                    throw new Error(`item 1 label is ${menuItem(1).label.text}, expected Restart video`);
                // No "Mute/Unmute" item any more: item 2 is the volume row (no label).
                if ((menuItem(2) as unknown as {label?: unknown}).label !== undefined)
                    throw new Error('item 2 is still a labelled item, expected the volume row');
            } finally {
                st.reset('show-panel-button');
            }
        });

        await this.scenario('panel-sound', async () => {
            const st = mabelSettings();
            const speaker = (): VolumeRowChild => volumeRow()[0];
            try {
                // sound-enabled defaults to false.
                if (speaker().accessible_name !== 'Unmute')
                    throw new Error(`speaker name is ${speaker().accessible_name}, expected Unmute`);
                speaker().emit('clicked', 0);
                await waitUntil(() => st.get_boolean('sound-enabled'), 3000, 'sound-enabled true after the speaker click');
                await waitUntil(() => speaker().accessible_name === 'Mute', 3000, 'speaker name Mute');
                // The volume row must not look insensitive (grey) while the sound is on.
                const row = menuItem(2) as unknown as {reactive: boolean; track_hover: boolean; has_style_pseudo_class(c: string): boolean};
                if (!row.reactive || row.has_style_pseudo_class('insensitive'))
                    throw new Error('the volume row looks insensitive with the sound on');
                // Hovering the row must not paint the item highlight (it covered the edge of "Restart video").
                if (row.track_hover)
                    throw new Error('the volume row tracks hover, so the pointer paints the menu-item highlight on it');
                speaker().emit('clicked', 0);
                await waitUntil(() => !st.get_boolean('sound-enabled'), 3000, 'sound-enabled false after the speaker click');
                await waitUntil(() => speaker().accessible_name === 'Unmute', 3000, 'speaker name Unmute');
            } finally {
                st.reset('sound-enabled');
            }
        });

        await this.scenario('panel-language', async () => {
            const st = mabelSettings();
            try {
                // A new language relabels the open session's button without a re-enable.
                st.set_string('language', 'pt_BR');
                await waitUntil(() => !!panelButton() && toggleItem().label.text === 'Pausar', 3000, 'label Pausar with pt_BR');
                if (menuItem(1).label.text !== 'Reiniciar vídeo')
                    throw new Error(`item 1 label is ${menuItem(1).label.text}, expected Reiniciar vídeo`);
                if (volumeRow()[0].accessible_name !== 'Ativar som')
                    throw new Error(`speaker name is ${volumeRow()[0].accessible_name}, expected Ativar som`);
                st.set_string('language', 'en');
                await waitUntil(() => !!panelButton() && toggleItem().label.text === 'Pause', 3000, 'label Pause back with en');
                if (volumeRow()[0].accessible_name !== 'Unmute')
                    throw new Error(`speaker name is ${volumeRow()[0].accessible_name}, expected Unmute`);
            } finally {
                // Not reset(): '' would follow the host locale; shell-test.sh pins 'en'.
                st.set_string('language', 'en');
            }
        });

        await this.scenario('panel-volume-entry', async () => {
            const st = mabelSettings();
            const [, , valueButton, entry] = volumeRow();
            const field = entry as unknown as {visible: boolean; text: string; clutter_text: {emit(s: string): void}};
            // The value is only clickable inside an open menu (a field that is not on screen loses focus at once).
            const open = (): void => {
                valueButton.emit('clicked', 0);
                if (!field.visible)
                    throw new Error('clicking the value did not open the field');
            };
            const menu = panelButton()?.menu;
            if (!menu)
                throw new Error('no panel button');
            try {
                // Sound off: the value is not clickable.
                if ((valueButton as unknown as {reactive: boolean}).reactive)
                    throw new Error('the value is clickable with the sound off');
                st.set_boolean('sound-enabled', true);
                await waitUntil(() => (valueButton as unknown as {reactive: boolean}).reactive, 3000, 'value clickable with sound on');
                menu.open(false);
                open();
                field.text = '55%';
                field.clutter_text.emit('activate');
                await waitUntil(() => st.get_int('sound-volume') === 55, 3000, 'sound-volume 55 after typing 55%');
                const label = (): string => (valueButton as unknown as {label: string}).label;
                if (field.visible || label() !== '55%')
                    throw new Error(`after Enter: field visible=${field.visible}, label=${label()}`);
                open();
                field.text = 'abc';
                field.clutter_text.emit('activate');
                if (st.get_int('sound-volume') !== 55 || label() !== '55%')
                    throw new Error(`invalid input changed the volume to ${st.get_int('sound-volume')} / ${label()}`);
                if (field.visible)
                    throw new Error('the field stayed open after invalid input');
                // Only Enter applies: losing the focus (pointer on another item) discards, even after an outside change.
                open();
                field.text = '20';
                st.set_int('sound-volume', 30);
                await sleep(200);
                if (field.text !== '20')
                    throw new Error(`a settings change overwrote the text being typed: ${field.text}`);
                field.clutter_text.emit('key-focus-out');
                await sleep(200);
                if (field.visible || st.get_int('sound-volume') !== 30 || label() !== '30%')
                    throw new Error(`focus-out: field visible=${field.visible}, volume=${st.get_int('sound-volume')}, label=${label()}`);
                // Closing the menu without animation (animations off) discards too.
                open();
                field.text = '90';
                menu.close({animate: false});
                await sleep(200);
                if (field.visible || st.get_int('sound-volume') !== 30)
                    throw new Error(`closing the menu: field visible=${field.visible}, volume=${st.get_int('sound-volume')}`);
            } finally {
                menu.close({animate: false});
                st.reset('sound-volume');
                st.reset('sound-enabled');
            }
        });

        await this.scenario('panel-restart', async () => {
            try {
                toggleItem().emit('activate', null);
                await expectPlaying(false, 'after Pause (before Restart video)');
                menuItem(1).emit('activate', null);
                await expectPlaying(true, 'after Restart video');
                await waitUntil(() => toggleItem().label.text === 'Pause', 3000, 'label back to Pause after Restart');
            } finally {
                if (toggleItem().label.text === 'Resume')
                    toggleItem().emit('activate', null);
            }
        });

        await this.scenario('manual-pause', async () => {
            const pid = rendererPids()[0];
            if (pid === undefined)
                throw new Error('no renderer process');
            const base = await this.playingTicks();
            const limit = pausedLimit(base);
            try {
                toggleItem().emit('activate', null);
                await expectPlaying(false, 'after Pause');
                if (toggleItem().label.text !== 'Resume')
                    throw new Error(`label is ${toggleItem().label.text}, expected Resume`);
                await sleep(500);
                const paused = await cpuTicks(pid, 1000);
                if (paused === null || paused > limit)
                    throw new Error(`renderer CPU while manually paused is ${String(paused)} ticks/s, limit ${limit} (playing ${base})`);
                toggleItem().emit('activate', null);
                await expectPlaying(true, 'after Resume');
                if (toggleItem().label.text !== 'Pause')
                    throw new Error(`label is ${toggleItem().label.text}, expected Pause`);
                await waitUntil(async () => {
                    const t = await cpuTicks(pid, 1000);
                    return t !== null && t > limit;
                }, 5000, `renderer CPU > ${limit} ticks/s after Resume (playing ${base})`);
            } finally {
                if (toggleItem().label.text === 'Resume')
                    toggleItem().emit('activate', null);
            }
        });

        await this.scenario('manual-pause-lock', async () => {
            // Lock/unlock is a disable()/enable(): the manual pause must survive it (the new renderer is born paused).
            try {
                toggleItem().emit('activate', null);
                await expectPlaying(false, 'after Pause, before the lock');
                Main.sessionMode.pushMode('unlock-dialog');
                await waitUntil(() => rendererPids().length === 0, 5000, 'no renderer process while locked');
                Main.sessionMode.popMode('unlock-dialog');
                await waitUntil(() => {
                    const m = byTitle('mabel-monitor-0');
                    return m && m.get_frame_rect().width > 0 ? m : null;
                }, 10_000, 'mabel-monitor-0 adopted after unlock');
                await waitUntil(() => panelButton(), 3000, 'panel button after unlock');
                await expectPlaying(false, 'still manually paused after the unlock');
                if (toggleItem().label.text !== 'Resume')
                    throw new Error(`label is ${toggleItem().label.text} after the unlock, expected Resume`);
                const pid = rendererPids()[0];
                if (pid === undefined)
                    throw new Error('no renderer process after the unlock');
                await waitUntil(async () => {
                    const t = await cpuTicks(pid, 1000);
                    return t !== null && t <= 2;
                }, 10_000, 'new renderer CPU <= 2 ticks/s (born paused)');
            } finally {
                if (Main.sessionMode.currentMode === 'unlock-dialog')
                    Main.sessionMode.popMode('unlock-dialog');
                if (panelButton() && toggleItem().label.text === 'Resume')
                    toggleItem().emit('activate', null);
            }
            await expectPlaying(true, 'manual pause cleared');
        });

        await this.scenario('manual-pause-hide', async () => {
            const st = mabelSettings();
            try {
                toggleItem().emit('activate', null);
                await expectPlaying(false, 'after Pause');
                st.set_boolean('show-panel-button', false);
                await waitUntil(() => !panelButton(), 3000, 'button hidden');
                await expectPlaying(true, 'playing again after hiding the button');
                st.set_boolean('show-panel-button', true);
                await waitUntil(() => panelButton(), 3000, 'button shown again');
                if (toggleItem().label.text !== 'Pause')
                    throw new Error(`label is ${toggleItem().label.text}, expected Pause`);
                await expectPlaying(true, 'still playing with the button back');
            } finally {
                st.reset('show-panel-button');
                if (panelButton() && toggleItem().label.text === 'Resume')
                    toggleItem().emit('activate', null);
            }
        });

        const cleanChecks = async (): Promise<void> => {
            try {
                await waitUntil(() => rendererPids().length === 0, 3000, 'no renderer process');
            } catch (e) {
                throw new Error(`${String(e)} [${rendererPids().map(procStat).join('; ')}]`);
            }
            try {
                await waitUntil(() => !windows().some(w => isMonitorWindow(w)), 3000, 'no mabel-monitor-* window');
            } catch (e) {
                const left = windows().filter(w => isMonitorWindow(w)).map(w => `${w.get_title()} pid=${w.get_pid()} alive=${Gio.File.new_for_path(`/proc/${w.get_pid()}`).query_exists(null)}`);
                throw new Error(`${String(e)} [${left.join('; ')}]`);
            }
            await waitUntil(() => socketFiles().length === 0, 3000, 'no socket in runtime dir');
        };

        await this.scenario('user-change-is-kept', async () => {
            desktopSettings().set_string('picture-uri', 'file:///mabel-test/user-new.png');
            await waitUntil(() => savedBackground()['picture-uri'] === 'file:///mabel-test/user-new.png', 3000,
                'saved-background picture-uri = user-new');
            if (rendererPids().length === 0)
                throw new Error('renderer is not alive after the user change');
            // Mabel must not overwrite the user's choice (nor re-apply its own frame) afterwards.
            await sleep(3000);
            if (desktopSettings().get_string('picture-uri') !== 'file:///mabel-test/user-new.png')
                throw new Error(`picture-uri is ${desktopSettings().get_string('picture-uri')} 3 s after the user change`);
        });

        await this.scenario('overview-live-disable', async () => {
            const st = mabelSettings();
            try {
                st.set_boolean('pause-in-overview', false);
                await showOverview();
                await waitUntil(() => liveOk() === null, 3000, 'live clones');
                Main.extensionManager.disableExtension(MABEL_UUID);
                await waitUntil(nativeRestored, 2000, 'disable removes clones and shows the native background');
            } finally {
                if (Main.overview.visible)
                    await hideOverview();
                Main.extensionManager.enableExtension(MABEL_UUID);
                mabelSettings().reset('pause-in-overview');
                await waitUntil(() => byTitle('mabel-monitor-0'), 8000, 'renderer back after re-enable');
                await expectPlaying(true, 'playing after re-enable');
            }
        });

        // After overview-live-disable: the re-enable gives a fresh restart budget (3 restarts per minute), which
        // the earlier crash scenarios already used up.
        await this.scenario('overview-live-crash', async () => {
            const st = mabelSettings();
            try {
                st.set_boolean('pause-in-overview', false);
                await showOverview();
                await waitUntil(() => liveOk() === null, 3000, 'live clones');
                const old = await waitUntil(() => byTitle('mabel-monitor-0'), 5000, 'renderer window');
                const oldPid = old.get_pid();
                Gio.Subprocess.new(['kill', '-KILL', String(oldPid)], Gio.SubprocessFlags.NONE);
                await waitUntil(() => {
                    const w = byTitle('mabel-monitor-0');
                    return w && w.get_pid() !== oldPid ? w : null;
                }, 8000, 'new renderer window');
                await waitUntil(() => liveOk() === null, 3000, `clones follow the new renderer (${String(liveOk())})`);
            } finally {
                st.reset('pause-in-overview');
                if (Main.overview.visible)
                    await hideOverview();
            }
        });

        await this.scenario('disable-cleans-up', async () => {
            const pids = await waitUntil(() => {
                const p = rendererPids();
                return p.length > 0 ? p : null;
            }, 5000, 'renderer running before disable');
            // The last app window is gone, so the renderer is on top and holds the inhibition: disable()
            // must release it.
            await this.expectScanoutNet(1, 'empty workspace before disable');
            Main.extensionManager.disableExtension(MABEL_UUID);
            await cleanChecks();
            // Also reaped: no zombie left behind.
            await waitUntil(() => pids.every(pidGone), 3000, `/proc of ${pids.join(',')} gone`);
            if (panelButton())
                throw new Error('statusArea[mabel] still there after disable');
            await this.expectScanoutNet(0, 'after disable');
            const bg = desktopSettings();
            if (bg.get_string('picture-uri') !== 'file:///mabel-test/user-new.png')
                throw new Error(`picture-uri is ${bg.get_string('picture-uri')}, expected user-new`);
            if (bg.get_user_value('picture-uri-dark') !== null)
                throw new Error('picture-uri-dark still has a user value');
            if (bg.get_string('picture-options') !== 'centered')
                throw new Error(`picture-options is ${bg.get_string('picture-options')}, expected centered`);
            if (mabelSettings().get_boolean('background-saved'))
                throw new Error('background-saved still true');
            if (frameFiles().length > 0)
                throw new Error(`frames left in cache: ${frameFiles().join(', ')}`);
            if (Object.keys(rendererStatus()).length > 0)
                throw new Error(`renderer-status not cleared: ${JSON.stringify(rendererStatus())}`);
        });

        await this.scenario('disable-right-after-enable', async () => {
            Main.extensionManager.enableExtension(MABEL_UUID);
            Main.extensionManager.disableExtension(MABEL_UUID);
            await sleep(3000);
            await cleanChecks();
            await this.expectScanoutNet(0, 'after disable right after enable');
            if (helperPids().length > 0)
                throw new Error(`snapshot helper still running: ${helperPids().join(',')}`);
            if (desktopSettings().get_string('picture-uri') !== 'file:///mabel-test/user-new.png')
                throw new Error('picture-uri is not user-new');
            if (frameFiles().length > 0)
                throw new Error('frames left in cache');
        });

        await this.scenario('focus-control', async () => {
            // Mabel is disabled now: the same launch as in `apps-above` must behave the same, so
            // the activate() fallback there cannot hide a focus problem caused by Mabel.
            const tw = await this.launchTestWindow();
            const own = await this.focusArrives(tw, 2000);
            console.log(`${TAG} focus-control: focus without activate() and without Mabel: ${own}`);
            this.closeTestWindow();
            if (focusedOnItsOwn === null)
                throw new Error('apps-above did not record its focus behaviour');
            if (own !== focusedOnItsOwn)
                throw new Error(`launch focus differs: with Mabel ${focusedOnItsOwn}, without ${own}`);
        });

        // Last, so it covers the whole run (the handler is re-connected on every enable()).
        await this.scenario('never-focused', async () => {
            if (this.rendererKeptFocus)
                throw new Error('the renderer window kept the focus at some point');
        });

        this.restoreCompositor?.();
        this.restoreCompositor = null;
        console.log(`${TAG} DONE pass=${this.pass} fail=${this.fail}`);
    }
}
