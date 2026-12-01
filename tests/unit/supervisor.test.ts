import {test, assertEqual} from '../harness.js';
import {RestartPolicy} from '../../src/core/restart-policy.js';
import {Supervisor, type Scheduler, type Spawned} from '../../src/core/supervisor.js';

class FakeSpawned implements Spawned {
    killed = false;
    readonly exited: Promise<number>;
    private resolve!: (status: number) => void;
    constructor(readonly pid: number) {
        this.exited = new Promise(r => { this.resolve = r; });
    }
    exit(status: number): void { this.resolve(status); }
    kill(): void { this.killed = true; }
}

class FakeScheduler implements Scheduler {
    pending: {ms: number; fn: () => void}[] = [];
    after(ms: number, fn: () => void): () => void {
        const entry = {ms, fn};
        this.pending.push(entry);
        return () => { this.pending = this.pending.filter(p => p !== entry); };
    }
    runNext(): void {
        const entry = this.pending.shift();
        entry?.fn();
    }
}

/** Lets already-resolved promise callbacks run. */
const flush = async (): Promise<void> => {
    for (let i = 0; i < 5; i++)
        await Promise.resolve();
};

function makeHarness(spawnImpl?: (n: number) => Spawned) {
    const spawned: FakeSpawned[] = [];
    const sched = new FakeScheduler();
    const events = {gaveUp: 0, exits: 0};
    let clock = 0;
    const sup = new Supervisor(
        () => {
            if (spawnImpl)
                return spawnImpl(spawned.length);
            const s = new FakeSpawned(100 + spawned.length);
            spawned.push(s);
            return s;
        },
        new RestartPolicy(), sched, () => (clock += 1000),
        {onSpawn: () => {}, onExit: () => { events.exits++; }, onGiveUp: () => { events.gaveUp++; }});
    return {spawned, sched, events, sup};
}

test('restarts after an unexpected exit using the policy delay', async () => {
    const h = makeHarness();
    h.sup.start();
    h.spawned[0].exit(1); await flush();
    assertEqual(h.sched.pending.map(p => p.ms), [1000]);
    h.sched.runNext();
    assertEqual(h.spawned.length, 2);
});
test('gives up after 3 restarts within 60s', async () => {
    const h = makeHarness();
    h.sup.start();
    for (let i = 0; i < 3; i++) { h.spawned[i].exit(1); await flush(); h.sched.runNext(); }
    h.spawned[3].exit(1); await flush();
    assertEqual([h.spawned.length, h.events.gaveUp, h.sched.pending.length, h.sup.running], [4, 1, 0, false]);
});
test('stop kills the process and ignores its exit', async () => {
    const h = makeHarness();
    h.sup.start(); h.sup.stop();
    h.spawned[0].exit(9); await flush();
    assertEqual([h.spawned[0].killed, h.sched.pending.length, h.events.exits], [true, 0, 0]);
});
test('stop during pending restart cancels it', async () => {
    const h = makeHarness();
    h.sup.start(); h.spawned[0].exit(1); await flush();
    h.sup.stop();
    assertEqual([h.sched.pending.length, h.sup.running], [0, false]);
});
test('start is a no-op while running', () => {
    const h = makeHarness();
    h.sup.start(); h.sup.start();
    assertEqual(h.spawned.length, 1);
});
test('spawn that throws is retried and eventually gives up', () => {
    let attempts = 0;
    const h = makeHarness(() => { attempts++; throw new Error('boom'); });
    h.sup.start();
    for (let i = 0; i < 3; i++)
        h.sched.runNext();
    assertEqual([attempts, h.events.gaveUp, h.events.exits, h.sup.running, h.sched.pending.length],
        [4, 1, 4, false, 0]);
});
test('a rejected exited promise counts as an exit', async () => {
    const rejecting: Spawned = {pid: 1, exited: Promise.reject(new Error('x')), kill() {}};
    const h = makeHarness(n => (n === 0 ? rejecting : new FakeSpawned(2)));
    h.sup.start(); await flush();
    assertEqual([h.events.exits, h.sched.pending.map(p => p.ms)], [1, [1000]]);
});
test('stale exit after stop then start is ignored', async () => {
    const h = makeHarness();
    h.sup.start(); h.sup.stop(); h.sup.start();
    h.spawned[0].exit(1); await flush();
    assertEqual([h.events.exits, h.sched.pending.length, h.sup.running], [0, 0, true]);
});
test('scheduler receives the policy delays 1s, 2s, 4s', async () => {
    const h = makeHarness();
    h.sup.start();
    const delays: number[] = [];
    for (let i = 0; i < 3; i++) {
        h.spawned[i].exit(1); await flush();
        delays.push(h.sched.pending[0].ms);
        h.sched.runNext();
    }
    assertEqual(delays, [1000, 2000, 4000]);
});
test('stop() inside onExit does not schedule a restart', async () => {
    const spawned: FakeSpawned[] = [];
    const sched = new FakeScheduler();
    const holder: {sup?: Supervisor} = {};
    holder.sup = new Supervisor(
        () => { const s = new FakeSpawned(1); spawned.push(s); return s; },
        new RestartPolicy(), sched, () => 0,
        {onSpawn: () => {}, onExit: () => { holder.sup?.stop(); }, onGiveUp: () => {}});
    holder.sup.start();
    spawned[0].exit(1); await flush();
    assertEqual([sched.pending.length, holder.sup.running, spawned.length], [0, false, 1]);
});
test('start() after onGiveUp spawns again', async () => {
    const h = makeHarness();
    h.sup.start();
    for (let i = 0; i < 3; i++) { h.spawned[i].exit(1); await flush(); h.sched.runNext(); }
    h.spawned[3].exit(1); await flush();
    assertEqual(h.events.gaveUp, 1);
    h.sup.start();
    assertEqual([h.spawned.length, h.sup.running], [5, true]);
});
