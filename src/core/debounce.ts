import type {Scheduler} from './supervisor.js';

/** Runs only the last of a burst of calls, once nothing new came for `ms` (e.g. while a slider is dragged). */
export class Debouncer {
    private cancelPending: (() => void) | null = null;

    constructor(private readonly scheduler: Scheduler, private readonly ms: number) {}

    call(fn: () => void): void {
        this.cancel();
        this.cancelPending = this.scheduler.after(this.ms, () => {
            this.cancelPending = null;
            fn();
        });
    }

    cancel(): void {
        this.cancelPending?.();
        this.cancelPending = null;
    }
}
