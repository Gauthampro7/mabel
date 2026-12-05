import type {MonitorInfo} from '../core/monitors.js';
import type {Spawned} from '../core/supervisor.js';
import type {WindowFacts} from '../core/pause-policy.js';

/** Where the panel button goes: a top-bar region and, inside it, the leftmost (`start`) or rightmost (`end`) slot. */
export interface PanelPlacement {
    box: 'left' | 'center' | 'right';
    edge: 'start' | 'end';
}

/** What the panel menu can ask the extension to do. */
export interface PanelActions {
    onTogglePause(): void;
    onRestart(): void;
    onToggleSound(): void;
    onSetVolume(percent: number): void;
    onPreferences(): void;
}

/** The top-bar button. Every method is safe after `destroy()`. */
export interface PanelButton {
    /** True shows "Resume" and the pause icon; false shows "Pause" and the video icon. */
    setPaused(paused: boolean): void;
    /**
     * False means there is no video: "Pause", "Restart video" and the volume row become insensitive
     * ("Resume" is never insensitive).
     */
    setCanPause(can: boolean): void;
    /** Mirrors sound-enabled: false shows the muted speaker (named "Unmute") and greys the slider and value. */
    setSoundEnabled(enabled: boolean): void;
    /** Mirrors sound-volume (0..100); the field the user is typing in is left alone. */
    setVolume(percent: number): void;
    /** Idempotent. */
    destroy(): void;
}

/**
 * The only surface through which the extension touches Shell/Mutter.
 * One implementation per supported GNOME Shell major version.
 */
export interface ShellCompat {
    /** Names of required Shell/Mutter APIs that are missing; [] when everything is available. */
    missingApis(): string[];
    monitors(): MonitorInfo[];
    primaryMonitorIndex(): number;
    /** True while the session is locked (lock screen shown). */
    isLocked(): boolean;
    /**
     * Launches the renderer as a Wayland client and adopts the windows it owns whose title is
     * `mabel-monitor-<n>`. `Spawned.exited` resolves with the exit status, or 128 + signal
     * number when the process was killed by a signal.
     */
    spawnRenderer(argv: string[]): Spawned;
    /** Calls `cb` on monitors-changed (adopted windows are re-fitted first). May be called repeatedly; every callback runs, in registration order. */
    watchMonitors(cb: () => void): void;
    /**
     * Calls `cb` right away with the facts of every window, then again on each trigger that can
     * change them (maximize, fullscreen, minimize, workspace, monitor, focus, stacking, new or
     * destroyed window). The renderer's own windows are reported with `desktop: true`.
     */
    watchWindows(cb: (windows: WindowFacts[]) => void): void;
    /** Calls `cb` right away with the Overview state, then `true` on `showing` and `false` on `hidden`. */
    watchOverview(cb: (visible: boolean) => void): void;
    /** True when this Shell has what the live overview needs; otherwise the overview keeps the still frame. */
    liveOverviewSupported(): boolean;
    /**
     * Shows the renderer windows live on the overview's workspace backgrounds (`null` turns it off and shows the
     * native background again). Applies at once, also while the overview is open. No-op when unsupported.
     */
    setLiveOverview(mode: {rounded: boolean} | null): void;
    /** Adds the Mabel button to the top bar. `compat.destroy()` destroys a button still alive. */
    addPanelButton(actions: PanelActions, placement: PanelPlacement): PanelButton;
    /** Disconnects every signal and forgets all windows. Idempotent; does not kill processes. */
    destroy(): void;
}
