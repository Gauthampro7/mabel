export type ResumeMode = 'continue' | 'restart';
export function parseResumeMode(value: unknown): ResumeMode {
    return value === 'restart' ? 'restart' : 'continue';
}

/** Decides, per monitor, whether the video restarts from the beginning after a pause. */
export class ResumeClock {
    private mode: ResumeMode = 'continue';
    private afterMs = 0;
    private readonly since = new Map<number, number>();

    constructor(private readonly nowMs: () => number) {}

    setMode(mode: ResumeMode, afterMinutes: number): void {
        this.mode = mode;
        this.afterMs = afterMinutes * 60_000;
    }

    /** Keeps the first instant when called again while already paused. */
    paused(monitor: number, sinceMs: number = this.nowMs()): void {
        if (!this.since.has(monitor))
            this.since.set(monitor, sinceMs);
    }

    /** The instant the current pause began, or null when the monitor is not paused. */
    pausedSince(monitor: number): number | null {
        return this.since.get(monitor) ?? null;
    }

    /** True when resuming now would seek to the start; does not consume the pause. */
    wouldRestart(monitor: number): boolean {
        const since = this.since.get(monitor);
        if (since === undefined || this.mode !== 'restart')
            return false;
        const elapsed = this.nowMs() - since;
        return elapsed >= 0 && elapsed >= this.afterMs;
    }

    /** True when the video should seek to the start. Consumes the pause. */
    resumed(monitor: number): boolean {
        const restart = this.wouldRestart(monitor);
        this.since.delete(monitor);
        return restart;
    }

    forget(monitor: number): void {
        this.since.delete(monitor);
    }
}
