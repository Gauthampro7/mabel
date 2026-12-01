export const FADE_MS = 500;
export const FADE_STEP_MS = 20;

/**
 * Linear fade of the user-scale volume (0-1). The consumer receives `level ** 3` (cubic scale, like the
 * GNOME/PulseAudio volume controls). The timer is injected so the fade is testable without a main loop.
 */
export class Fader {
    private current = 0;
    private target = 0;
    private from = 0;
    private step = 0;
    private steps = 0;
    private onDone: (() => void) | undefined;
    private cancelTimer: (() => void) | null = null;
    private disposed = false;

    constructor(
        private readonly apply: (linear: number) => void,
        private readonly every: (ms: number, fn: () => void) => () => void,
        private readonly durationMs = FADE_MS,
        private readonly stepMs = FADE_STEP_MS,
    ) {}

    get level(): number {
        return this.current;
    }

    get fading(): boolean {
        return this.cancelTimer !== null;
    }

    fadeTo(target: number, onDone?: () => void): void {
        if (this.disposed)
            return;
        const to = clamp01(target);
        if (this.fading && to === this.target) {
            this.onDone = onDone;
            return;
        }
        this.stop();
        if (to === this.current) {
            onDone?.();
            return;
        }
        this.target = to;
        this.from = this.current;
        this.step = 0;
        this.steps = Math.max(1, Math.ceil(this.durationMs / this.stepMs));
        this.onDone = onDone;
        this.cancelTimer = this.every(this.stepMs, () => this.tick());
    }

    jump(level: number): void {
        if (this.disposed)
            return;
        this.stop();
        this.current = clamp01(level);
        this.apply(this.current ** 3);
    }

    dispose(): void {
        this.disposed = true;
        this.stop();
    }

    private tick(): void {
        this.step++;
        const last = this.step >= this.steps;
        this.current = last ? this.target : this.from + (this.target - this.from) * this.step / this.steps;
        this.apply(this.current ** 3);
        if (!last)
            return;
        const done = this.onDone;
        this.stop();
        done?.();
    }

    private stop(): void {
        this.cancelTimer?.();
        this.cancelTimer = null;
        this.onDone = undefined;
    }
}

function clamp01(v: number): number {
    return Number.isNaN(v) ? 0 : Math.min(1, Math.max(0, v));
}
