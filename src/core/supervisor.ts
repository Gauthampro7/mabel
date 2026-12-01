import GLib from 'gi://GLib';
import type {RestartPolicy} from './restart-policy.js';

export interface Spawned {
    readonly pid: number;
    readonly exited: Promise<number>;
    kill(): void;
}

export interface Scheduler {
    /** Runs `fn` after `ms`; returns a cancel function. */
    after(ms: number, fn: () => void): () => void;
}

export interface SupervisorEvents {
    onSpawn(proc: Spawned): void;
    /** Unexpected exit only (never after stop()). */
    onExit(status: number): void;
    onGiveUp(): void;
}

export const glibScheduler: Scheduler = {
    after(ms, fn) {
        let id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            id = 0;
            fn();
            return GLib.SOURCE_REMOVE;
        });
        return () => {
            if (id !== 0) {
                GLib.source_remove(id);
                id = 0;
            }
        };
    },
};

/** Keeps one renderer process alive with backoff; leaves nothing behind after stop(). */
export class Supervisor {
    private _running = false;
    private generation = 0;
    private current: Spawned | null = null;
    private cancelRestart: (() => void) | null = null;

    constructor(
        private readonly spawn: () => Spawned,
        private readonly policy: RestartPolicy,
        private readonly scheduler: Scheduler,
        private readonly now: () => number,
        private readonly events: SupervisorEvents,
    ) {}

    get running(): boolean {
        return this._running;
    }

    start(): void {
        if (this._running)
            return;
        this._running = true;
        this.spawnOnce();
    }

    stop(): void {
        this._running = false;
        this.generation++;
        this.cancelRestart?.();
        this.cancelRestart = null;
        const proc = this.current;
        this.current = null;
        proc?.kill();
    }

    private spawnOnce(): void {
        const generation = ++this.generation;
        let proc: Spawned;
        try {
            proc = this.spawn();
        } catch {
            // A throwing spawn is treated as an immediate unexpected exit (onExit(-1)).
            this.handleExit(generation, -1);
            return;
        }
        this.current = proc;
        this.events.onSpawn(proc);
        // A rejected `exited` is likewise treated as an exit with status -1.
        void proc.exited.then(status => status, () => -1)
            .then(status => this.handleExit(generation, status));
    }

    private handleExit(generation: number, status: number): void {
        // Stale generation or stopped supervisor: the exit was expected.
        if (generation !== this.generation || !this._running)
            return;
        this.current = null;
        this.events.onExit(status);
        if (!this._running || generation !== this.generation)
            return;
        const delay = this.policy.nextDelay(this.now());
        if (delay === null) {
            this._running = false;
            this.events.onGiveUp();
            return;
        }
        this.cancelRestart = this.scheduler.after(delay, () => {
            this.cancelRestart = null;
            if (this._running)
                this.spawnOnce();
        });
    }
}
