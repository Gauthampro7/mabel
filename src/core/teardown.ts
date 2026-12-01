import type {Logger} from '../common/log.js';

/** Runs every step in order; an error in one is logged and never skips the rest. */
export function runTeardown(steps: Array<[name: string, run: () => void]>, log: Logger): void {
    for (const [name, run] of steps) {
        try {
            run();
        } catch (e) {
            log.error(`teardown (${name}): ${e instanceof Error ? e.message : String(e)}`);
        }
    }
}
