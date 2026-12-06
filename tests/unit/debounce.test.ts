import {test, assertEqual} from '../harness.js';
import {Debouncer} from '../../src/core/debounce.js';
import type {Scheduler} from '../../src/core/supervisor.js';

class FakeScheduler implements Scheduler {
    pending: {ms: number; fn: () => void}[] = [];
    after(ms: number, fn: () => void): () => void {
        const entry = {ms, fn};
        this.pending.push(entry);
        return () => { this.pending = this.pending.filter(p => p !== entry); };
    }
    runAll(): void {
        const due = this.pending;
        this.pending = [];
        for (const p of due)
            p.fn();
    }
}

test('Debouncer runs only the last call, once, after the quiet time', () => {
    const sched = new FakeScheduler();
    const d = new Debouncer(sched, 300);
    const ran: number[] = [];
    d.call(() => ran.push(1));
    d.call(() => ran.push(2));
    d.call(() => ran.push(3));
    assertEqual([ran.length, sched.pending.length, sched.pending[0].ms], [0, 1, 300]);
    sched.runAll();
    assertEqual(ran, [3]);
    sched.runAll();
    assertEqual(ran, [3]);
});

test('Debouncer cancel drops the pending call', () => {
    const sched = new FakeScheduler();
    const d = new Debouncer(sched, 300);
    const ran: number[] = [];
    d.call(() => ran.push(1));
    d.cancel();
    sched.runAll();
    assertEqual([ran.length, sched.pending.length], [0, 0]);
    d.call(() => ran.push(2));
    sched.runAll();
    assertEqual(ran, [2]);
});
