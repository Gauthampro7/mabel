export interface WindowFacts {
    monitor: number; onActiveWorkspace: boolean; showing: boolean; overrideRedirect: boolean;
    desktop: boolean; fullscreen: boolean; maximized: boolean; focused: boolean;
}
export const WINDOW_PAUSE_MODES = ['never', 'fullscreen', 'maximized', 'focused'] as const;
export type WindowPauseMode = typeof WINDOW_PAUSE_MODES[number];
/** Unknown values (a hand-edited key, a newer schema) fall back to the default mode. */
export function parseWindowPauseMode(value: unknown): WindowPauseMode {
    return (WINDOW_PAUSE_MODES as readonly unknown[]).includes(value) ? value as WindowPauseMode : 'maximized';
}

/** Monitors where the windows pause the video under `mode`; each mode includes the previous ones. */
export function pausedByWindows(windows: readonly WindowFacts[], mode: WindowPauseMode): Set<number> {
    const paused = new Set<number>();
    if (mode === 'never')
        return paused;
    for (const w of windows) {
        if (!w.onActiveWorkspace || !w.showing || w.overrideRedirect || w.desktop)
            continue;
        const covers = w.fullscreen ||
            (mode !== 'fullscreen' && w.maximized) ||
            (mode === 'focused' && w.focused);
        if (covers)
            paused.add(w.monitor);
    }
    return paused;
}

export const BATTERY_PAUSE_MODES = ['always', 'below'] as const;
export type BatteryPauseMode = typeof BATTERY_PAUSE_MODES[number];
export function parseBatteryPauseMode(value: unknown): BatteryPauseMode {
    return (BATTERY_PAUSE_MODES as readonly unknown[]).includes(value) ? value as BatteryPauseMode : 'always';
}

/** Percentage points above the threshold needed to resume after a low-battery pause. */
const BATTERY_HYSTERESIS = 2;

export interface PausePrefs {
    /** inOverview false = the overview shows the live video, so windows do not pause it while it is open. */
    windows: WindowPauseMode; inOverview: boolean; onBattery: boolean;
    batteryMode: BatteryPauseMode; batteryThreshold: number; onPowerSaver: boolean;
}

export class PlaybackPolicy {
    private prefs: PausePrefs;
    private windows: readonly WindowFacts[] = [];
    private overview = false;
    private battery = false;
    private batteryPercent: number | null = null;
    private lowBattery = false;
    private powerSaver = false;
    private manual = false;
    private covered = new Set<number>();
    private readonly last = new Map<number, boolean>();

    constructor(prefs: PausePrefs, private readonly send: (monitor: number, playing: boolean) => void) {
        this.prefs = prefs;
    }

    /** Active monitors; a newly active monitor gets one send() with its current value. */
    setMonitors(indices: readonly number[]): void {
        const keep = new Set(indices);
        for (const m of [...this.last.keys()]) {
            if (!keep.has(m))
                this.last.delete(m);
        }
        this.flush(keep);
    }

    setPrefs(prefs: PausePrefs): void {
        this.prefs = prefs;
        this.covered = pausedByWindows(this.windows, prefs.windows);
        this.updateLowBattery();
        this.flush();
    }

    setWindows(windows: readonly WindowFacts[]): void {
        this.windows = windows;
        this.covered = pausedByWindows(windows, this.prefs.windows);
        this.flush();
    }

    setOverview(visible: boolean): void {
        this.overview = visible;
        this.flush();
    }

    setOnBattery(onBattery: boolean): void {
        this.battery = onBattery;
        this.updateLowBattery();
        this.flush();
    }

    /** Charge in percent, or null when unknown (no battery, UPower unavailable). */
    setBatteryLevel(percent: number | null): void {
        this.batteryPercent = percent;
        this.updateLowBattery();
        this.flush();
    }

    setPowerSaver(active: boolean): void {
        this.powerSaver = active;
        this.flush();
    }

    get manualPause(): boolean {
        return this.manual;
    }

    /** The panel button's pause: stops every monitor until cleared, independent of the other rules. */
    setManualPause(paused: boolean): void {
        this.manual = paused;
        this.flush();
    }

    playing(monitor: number): boolean {
        if (this.manual)
            return false;
        if (this.prefs.inOverview && this.overview)
            return false;
        if (this.batteryPaused())
            return false;
        if (this.prefs.onPowerSaver && this.powerSaver)
            return false;
        // The live overview shows the video over the whole background, whatever the windows cover.
        if (!this.prefs.inOverview && this.overview)
            return true;
        return !this.covered.has(monitor);
    }

    private batteryPaused(): boolean {
        if (!this.prefs.onBattery || !this.battery)
            return false;
        return this.prefs.batteryMode === 'always' || this.lowBattery;
    }

    /** Latched: once low, it only clears at threshold + hysteresis (or when off the battery). */
    private updateLowBattery(): void {
        const p = this.batteryPercent;
        const x = this.prefs.batteryThreshold;
        this.lowBattery = this.battery && p !== null &&
            (p < x || (this.lowBattery && p < x + BATTERY_HYSTERESIS));
    }

    private flush(active: Iterable<number> = this.last.keys()): void {
        for (const m of [...active]) {
            const now = this.playing(m);
            if (this.last.get(m) === now)
                continue;
            this.last.set(m, now);
            this.send(m, now);
        }
    }
}
