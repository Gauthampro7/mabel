export interface RestartPolicyOptions {
    delaysMs?: number[];
    maxRestarts?: number;
    windowMs?: number;
}

/** Backoff policy: at most `maxRestarts` restarts within a sliding `windowMs` window. */
export class RestartPolicy {
    private readonly delaysMs: number[];
    private readonly maxRestarts: number;
    private readonly windowMs: number;
    private failures: number[] = [];

    constructor(opts: RestartPolicyOptions = {}) {
        this.delaysMs = opts.delaysMs ?? [1000, 2000, 4000];
        this.maxRestarts = opts.maxRestarts ?? 3;
        this.windowMs = opts.windowMs ?? 60000;
    }

    /** Records a failure at `nowMs`; returns the restart delay, or null to give up. */
    nextDelay(nowMs: number): number | null {
        // A failure strictly older than windowMs is forgotten (exactly windowMs old still counts).
        this.failures = this.failures.filter(t => nowMs - t <= this.windowMs);
        this.failures.push(nowMs);
        const n = this.failures.length;
        if (n > this.maxRestarts)
            return null;
        return this.delaysMs[Math.min(n, this.delaysMs.length) - 1];
    }
}
