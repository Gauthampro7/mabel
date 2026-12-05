import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import type {PanelActions, PanelButton, PanelPlacement, ShellCompat} from '../../src/compat/index.js';
import type {MonitorInfo} from '../../src/core/monitors.js';
import type {WindowFacts} from '../../src/core/pause-policy.js';
import type {Spawned} from '../../src/core/supervisor.js';

export interface FakeProc extends Spawned {
    /** Lines the process printed so far, each parsed from JSON. */
    readonly lines: unknown[][];
}

/** ShellCompat double: one monitor by default (see monitorList), and `spawnRenderer` really runs the argv. */
export class FakeCompat implements ShellCompat {
    readonly procs: FakeProc[] = [];
    readonly env: string[] = [];
    private readonly monitorCbs: Array<() => void> = [];

    missingApis(): string[] {
        return [];
    }

    liveOverviewSupported(): boolean {
        return true;
    }

    setLiveOverview(): void {
        // no overview in the unit tests
    }

    /** The connected monitors; tests may push more (index 0 is the primary). */
    readonly monitorList: MonitorInfo[] = [{index: 0, id: 'DP-1', name: 'Monitor', x: 0, y: 0, width: 1920, height: 1080, scale: 1}];

    monitors(): MonitorInfo[] {
        return [...this.monitorList];
    }

    primaryMonitorIndex(): number {
        return 0;
    }

    isLocked(): boolean {
        return false;
    }

    spawnRenderer(argv: string[]): Spawned {
        const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.STDOUT_PIPE});
        for (const kv of this.env) {
            const i = kv.indexOf('=');
            launcher.setenv(kv.slice(0, i), kv.slice(i + 1), true);
        }
        const sub = launcher.spawnv(argv);
        const lines: unknown[][] = [];
        const stream = new Gio.DataInputStream({base_stream: sub.get_stdout_pipe()!});
        const readNext = (): void => {
            stream.read_line_async(GLib.PRIORITY_DEFAULT, null, (_s, res) => {
                try {
                    const [bytes] = stream.read_line_finish_utf8(res);
                    if (bytes === null)
                        return;
                    lines.push(JSON.parse(bytes) as unknown[]);
                } catch {
                    return; // closed or not a JSON line
                }
                readNext();
            });
        };
        readNext();
        const exited = new Promise<number>(resolve => {
            sub.wait_async(null, (_s, res) => {
                try {
                    sub.wait_finish(res);
                } catch {
                    // fall through to the status below
                }
                resolve(sub.get_if_signaled() ? 128 + sub.get_term_sig() : sub.get_exit_status());
            });
        });
        const pid = Number(sub.get_identifier());
        const proc: FakeProc = {pid, exited, lines, kill: () => sub.force_exit()};
        this.procs.push(proc);
        return proc;
    }

    watchMonitors(cb: () => void): void {
        this.monitorCbs.push(cb);
    }

    watchWindows(cb: (windows: WindowFacts[]) => void): void {
        cb([]);
    }

    watchOverview(cb: (visible: boolean) => void): void {
        cb(false);
    }

    /** Every button created, with the calls it received. */
    readonly buttons: Array<PanelButton & {paused: boolean; canPause: boolean; destroyed: boolean;
        soundEnabled: boolean; volume: number; actions: PanelActions}> = [];

    addPanelButton(actions: PanelActions, placement: PanelPlacement): PanelButton {
        const b = {
            paused: false, canPause: true, destroyed: false, soundEnabled: true, volume: 100, actions, placement,
            setPaused(p: boolean) { b.paused = p; },
            setCanPause(c: boolean) { b.canPause = c; },
            setSoundEnabled(e: boolean) { b.soundEnabled = e; },
            setVolume(v: number) { b.volume = v; },
            destroy() { b.destroyed = true; },
        };
        this.buttons.push(b);
        return b;
    }

    destroy(): void {
        for (const b of this.buttons)
            b.destroy();
        this.monitorCbs.length = 0;
    }
}
