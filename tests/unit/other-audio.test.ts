import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import {test, assertEqual, assert} from '../harness.js';
import {startPrivateBus, ownFakePlayer} from '../fixtures/private-bus.js';
import {watchOtherAudio} from '../../src/media/other-audio.js';
import type {Logger} from '../../src/common/log.js';

const log: Logger = {info: () => {}, warn: () => {}, error: () => {}};
const P1 = 'org.mpris.MediaPlayer2.one';
const P2 = 'org.mpris.MediaPlayer2.two';

async function pollUntil(cond: () => boolean, timeoutMs: number): Promise<void> {
    const deadline = GLib.get_monotonic_time() + timeoutMs * 1000;
    while (!cond()) {
        if (GLib.get_monotonic_time() > deadline)
            throw new Error('timeout');
        await sleep(20);
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise<void>(resolve => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        });
    });
}

async function withBus(fn: (bus: ReturnType<typeof startPrivateBus>, calls: boolean[],
    watch: () => () => void) => Promise<void>): Promise<void> {
    const bus = startPrivateBus();
    const calls: boolean[] = [];
    const watcherConn = bus.connect();
    const stops: Array<() => void> = [];
    try {
        await fn(bus, calls, () => {
            const stop = watchOtherAudio(v => calls.push(v), log, {connection: watcherConn});
            stops.push(stop);
            return stop;
        });
    } finally {
        for (const s of stops)
            s();
        bus.stop();
        assert(!Gio.File.new_for_path(`/proc/${bus.pid}`).query_exists(null), 'dbus-daemon left alive');
    }
}

test('mpris: a player already Playing is reported', async () => {
    await withBus(async (bus, calls, watch) => {
        ownFakePlayer(bus.connect(), P1, 'Playing');
        watch();
        await pollUntil(() => calls.length > 0, 5000);
        assertEqual(calls, [true]);
    });
});

test('mpris: Paused is silent, Playing then Paused toggles', async () => {
    await withBus(async (bus, calls, watch) => {
        const p = ownFakePlayer(bus.connect(), P1, 'Paused');
        watch();
        await sleep(300);
        assertEqual(calls, []);
        p.setStatus('Playing');
        await pollUntil(() => calls.length === 1, 5000);
        p.setStatus('Paused');
        await pollUntil(() => calls.length === 2, 5000);
        assertEqual(calls, [true, false]);
    });
});

test('mpris: two players, only the last one stopping gives false', async () => {
    await withBus(async (bus, calls, watch) => {
        const a = ownFakePlayer(bus.connect(), P1, 'Playing');
        const b = ownFakePlayer(bus.connect(), P2, 'Playing');
        watch();
        await pollUntil(() => calls.length === 1, 5000);
        a.setStatus('Paused');
        await sleep(300);
        assertEqual(calls, [true]);
        b.setStatus('Stopped');
        await pollUntil(() => calls.length === 2, 5000);
        assertEqual(calls, [true, false]);
    });
});

test('mpris: a Playing player that drops its name gives false', async () => {
    await withBus(async (bus, calls, watch) => {
        const p = ownFakePlayer(bus.connect(), P1, 'Playing');
        watch();
        await pollUntil(() => calls.length === 1, 5000);
        p.release();
        await pollUntil(() => calls.length === 2, 5000);
        assertEqual(calls, [true, false]);
    });
});

test('mpris: a player appearing after the watch starts is picked up', async () => {
    await withBus(async (bus, calls, watch) => {
        watch();
        await sleep(200);
        ownFakePlayer(bus.connect(), P1, 'Playing');
        await pollUntil(() => calls.length === 1, 5000);
        assertEqual(calls, [true]);
    });
});

test('mpris: invalidated PlaybackStatus is read again', async () => {
    await withBus(async (bus, calls, watch) => {
        const p = ownFakePlayer(bus.connect(), P1, 'Paused');
        watch();
        await sleep(300);
        p.setStatus('Playing', true);
        p.invalidate();
        await pollUntil(() => calls.length === 1, 5000);
        assertEqual(calls, [true]);
    });
});

test('mpris: missing or bogus PlaybackStatus counts as not playing', async () => {
    await withBus(async (bus, calls, watch) => {
        ownFakePlayer(bus.connect(), P1, null);
        ownFakePlayer(bus.connect(), P2, 'Bogus');
        watch();
        await sleep(400);
        assertEqual(calls, []);
    });
});

test('mpris: non-MPRIS names are ignored', async () => {
    await withBus(async (bus, calls, watch) => {
        ownFakePlayer(bus.connect(), 'org.example.Thing', 'Playing');
        watch();
        await sleep(400);
        assertEqual(calls, []);
    });
});

test('mpris: nothing is reported after stop()', async () => {
    await withBus(async (bus, calls, watch) => {
        const p = ownFakePlayer(bus.connect(), P1, 'Paused');
        const stop = watch();
        await sleep(300);
        stop();
        p.setStatus('Playing');
        ownFakePlayer(bus.connect(), P2, 'Playing');
        await sleep(400);
        assertEqual(calls, []);
    });
});

test('mpris: a name changing owner without signals is read again', async () => {
    await withBus(async (bus, calls, watch) => {
        ownFakePlayer(bus.connect(), P1, 'Playing', Gio.BusNameOwnerFlags.ALLOW_REPLACEMENT);
        watch();
        await pollUntil(() => calls.length === 1, 5000);
        ownFakePlayer(bus.connect(), P1, 'Paused', Gio.BusNameOwnerFlags.REPLACE);
        await pollUntil(() => calls.length === 2, 5000);
        assertEqual(calls, [true, false]);
    });
});
