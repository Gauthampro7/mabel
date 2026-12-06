import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {test, assert, assertEqual, waitFor, tmpDir} from '../harness.js';
import {RendererHost} from '../../src/renderer-host/renderer-host.js';
import {UNKNOWN_STATUS, type RendererStatus} from '../../src/common/renderer-status.js';
import {FakeCompat, type FakeProc} from '../fixtures/fake-compat.js';

const quiet = {info: () => {}, warn: () => {}, error: () => {}};
const rendererMain = Gio.File.new_for_uri(import.meta.url).get_parent()!.get_parent()!
    .get_child('fixtures').get_child('fake-renderer.js').get_path()!;
const U1 = 'file:///x';
const U2 = 'file:///y';
/** Monitor 0 shows `uri`. */
const one = (uri: string): Map<number, string> => new Map([[0, uri]]);

function make(env: string[] = []): {host: RendererHost; compat: FakeCompat; statuses: RendererStatus[]} {
    const compat = new FakeCompat();
    compat.env.push(...env);
    const statuses: RendererStatus[] = [];
    const host = new RendererHost({compat, rendererMain, runtimeDir: tmpDir(), log: quiet,
        onStatus: s => statuses.push(s)});
    return {host, compat, statuses};
}

/**
 * Like waitFor, but yields to the main loop between checks. waitFor spins the context
 * synchronously inside the test's own microtask, so a Promise continuation (the
 * supervisor's `exited.then`) cannot run meanwhile; this needs it to.
 */
async function pollUntil(cond: () => boolean, timeoutMs: number): Promise<void> {
    const deadline = GLib.get_monotonic_time() + timeoutMs * 1000;
    while (!cond()) {
        if (GLib.get_monotonic_time() > deadline)
            throw new Error('timeout');
        await new Promise<void>(resolve => {
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 20, () => {
                resolve();
                return GLib.SOURCE_REMOVE;
            });
        });
    }
}

function alive(pid: number): boolean {
    return Gio.File.new_for_path(`/proc/${pid}`).query_exists(null);
}

/** Stops the host and kills every spawned process by exact PID, then waits for them to vanish. */
async function cleanup(host: RendererHost, compat: FakeCompat): Promise<void> {
    host.stop();
    for (const p of compat.procs)
        p.kill();
    await waitFor(() => compat.procs.every(p => !alive(p.pid)), 5000);
}

test('a paused monitor is sent before the monitors and the video', async () => {
    const {host, compat} = make();
    try {
        host.setPlaying(0, false);
        host.setOutputs(one(U1));
        await waitFor(() => (compat.procs[0]?.lines.length ?? 0) >= 7, 5000);
        assertEqual(compat.procs[0].lines.slice(0, 8),
            [['setPlaying', 0, false], ['setFitMode', 'fill'], ['setOffload', true], ['setAscii', false, 10, 50, false], ['setSound', -1, 0], ['setMuted', false],
                ['setOutputs', [[0, U1, -1]]]]);
    } finally {
        await cleanup(host, compat);
    }
});

test('setPlaying while running reaches the renderer', async () => {
    const {host, compat} = make();
    try {
        host.setOutputs(one(U1));
        await waitFor(() => host.state === 'running', 5000);
        host.setPlaying(0, false);
        await waitFor(() => compat.procs[0].lines.some(l => l[0] === 'setPlaying'), 5000);
        assertEqual(compat.procs[0].lines.filter(l => l[0] === 'setPlaying'), [['setPlaying', 0, false]]);
    } finally {
        await cleanup(host, compat);
    }
});

test('seekStart while running reaches the renderer', async () => {
    const {host, compat} = make();
    try {
        host.setOutputs(one(U1));
        await waitFor(() => host.state === 'running', 5000);
        host.seekStart(0);
        await waitFor(() => compat.procs[0].lines.some(l => l[0] === 'seekStart'), 5000);
        assertEqual(compat.procs[0].lines.filter(l => l[0] === 'seekStart'), [['seekStart', 0]]);
    } finally {
        await cleanup(host, compat);
    }
});

test('a restarted renderer starts paused', async () => {
    const {host, compat} = make();
    try {
        host.setOutputs(one(U1));
        await waitFor(() => host.state === 'running', 5000);
        host.setPlaying(0, false);
        await waitFor(() => compat.procs[0].lines.some(l => l[0] === 'setPlaying'), 5000);
        compat.procs[0].kill();
        await pollUntil(() => (compat.procs[1]?.lines.length ?? 0) >= 7, 5000);
        const second: FakeProc = compat.procs[1];
        assertEqual(second.lines.slice(0, 8),
            [['setPlaying', 0, false], ['setFitMode', 'fill'], ['setOffload', true], ['setAscii', false, 10, 50, false], ['setSound', -1, 0], ['setMuted', false],
                ['setOutputs', [[0, U1, -1]]]]);
    } finally {
        await cleanup(host, compat);
    }
});

test('stop keeps the paused state for the next start', async () => {
    const {host, compat} = make();
    try {
        host.setPlaying(0, false);
        host.setOutputs(one(U1));
        await waitFor(() => host.state === 'running', 5000);
        host.stop();
        await waitFor(() => !alive(compat.procs[0].pid), 5000);
        host.setOutputs(one(U1));
        await waitFor(() => (compat.procs[1]?.lines.length ?? 0) >= 7, 5000);
        assertEqual(compat.procs[1].lines[0], ['setPlaying', 0, false]);
    } finally {
        await cleanup(host, compat);
    }
});

test('ready moves to running; failed then setOutputs restarts', async () => {
    const {host, compat} = make(['MABEL_FAKE_FAIL=1']);
    try {
        host.setOutputs(one(U1));
        await waitFor(() => host.state === 'failed', 5000);
        compat.env.length = 0;
        host.setOutputs(one(U2));
        await waitFor(() => host.state === 'running', 5000);
        assertEqual(compat.procs.length, 2);
        await waitFor(() => compat.procs[1].lines.some(l => l[0] === 'setOutputs'), 5000);
        assertEqual(compat.procs[1].lines.find(l => l[0] === 'setOutputs'), ['setOutputs', [[0, U2, -1]]]);
    } finally {
        await cleanup(host, compat);
    }
});

test('an empty output map stops and leaves no process', async () => {
    const {host, compat} = make();
    try {
        host.setOutputs(one(U1));
        await waitFor(() => host.state === 'running', 5000);
        host.setOutputs(new Map());
        assertEqual(host.state, 'stopped');
        await waitFor(() => !alive(compat.procs[0].pid), 5000);
    } finally {
        await cleanup(host, compat);
    }
});

const names = (p: FakeProc): unknown[] => p.lines.map(l => l[0]);

test('spawn order: paused monitors, fit mode, sound, muted, monitors, then the video', async () => {
    const {host, compat} = make();
    try {
        host.setFitMode('fit');
        host.setPlaying(0, false);
        host.setOutputs(one(U1));
        await waitFor(() => (compat.procs[0]?.lines.length ?? 0) >= 7, 5000);
        assertEqual(names(compat.procs[0]).slice(0, 7),
            ['setPlaying', 'setFitMode', 'setOffload', 'setAscii', 'setSound', 'setMuted', 'setOutputs']);
        assertEqual(compat.procs[0].lines[1], ['setFitMode', 'fit']);
    } finally {
        await cleanup(host, compat);
    }
});

test('setFitMode reaches a connected renderer and survives a restart', async () => {
    const {host, compat} = make();
    try {
        host.setOutputs(one(U1));
        await waitFor(() => host.state === 'running', 5000);
        host.setFitMode('stretch');
        await waitFor(() => compat.procs[0].lines.filter(l => l[0] === 'setFitMode').length === 2, 5000);
        assertEqual(compat.procs[0].lines.filter(l => l[0] === 'setFitMode').pop(), ['setFitMode', 'stretch']);
        compat.procs[0].kill();
        await pollUntil(() => (compat.procs[1]?.lines.length ?? 0) >= 3, 5000);
        assertEqual(compat.procs[1].lines.find(l => l[0] === 'setFitMode'), ['setFitMode', 'stretch']);
    } finally {
        await cleanup(host, compat);
    }
});

test('setOffload reaches a connected renderer and survives a restart', async () => {
    const {host, compat} = make();
    try {
        host.setOutputs(one(U1));
        await waitFor(() => host.state === 'running', 5000);
        host.setOffload(false);
        await waitFor(() => compat.procs[0].lines.filter(l => l[0] === 'setOffload').length === 2, 5000);
        assertEqual(compat.procs[0].lines.filter(l => l[0] === 'setOffload').pop(), ['setOffload', false]);
        compat.procs[0].kill();
        await pollUntil(() => compat.procs[1]?.lines.some(l => l[0] === 'setOutputs') ?? false, 5000);
        const second = compat.procs[1].lines;
        assertEqual(second.find(l => l[0] === 'setOffload'), ['setOffload', false]);
        assert(second.findIndex(l => l[0] === 'setOffload') < second.findIndex(l => l[0] === 'setOutputs'),
            'setOffload goes out before setOutputs');
    } finally {
        await cleanup(host, compat);
    }
});

test('setOutputs with a position loads at it on the first spawn; a crash respawn loads from the start', async () => {
    const {host, compat} = make();
    try {
        host.setOutputs(one(U1), new Map([[0, 7e9]]));
        await waitFor(() => host.state === 'running', 5000);
        // Ready comes over D-Bus and the fake's lines over its stdout: wait for the line itself.
        await waitFor(() => compat.procs[0].lines.some(l => l[0] === 'setOutputs'), 5000);
        assertEqual(compat.procs[0].lines.filter(l => l[0] === 'setOutputs'), [['setOutputs', [[0, U1, 7e9]]]]);
        compat.procs[0].kill();
        // The load is the last spawn line, after fit mode, sound and muted: wait for it, not a line count.
        await pollUntil(() => compat.procs[1]?.lines.some(l => l[0] === 'setOutputs') ?? false, 5000);
        assertEqual(compat.procs[1].lines.filter(l => l[0] === 'setOutputs'), [['setOutputs', [[0, U1, -1]]]]);
    } finally {
        await cleanup(host, compat);
    }
});

test('setPlaying with restart seeks to the start before resuming', async () => {
    const {host, compat} = make();
    try {
        host.setOutputs(one(U1));
        await waitFor(() => host.state === 'running', 5000);
        host.setPlaying(0, true, true);
        await waitFor(() => compat.procs[0].lines.some(l => l[0] === 'setPlaying'), 5000);
        const tail = compat.procs[0].lines.filter(l => l[0] === 'seekStart' || l[0] === 'setPlaying');
        assertEqual(tail, [['seekStart', 0], ['setPlaying', 0, true]]);
    } finally {
        await cleanup(host, compat);
    }
});

test('Position is remembered per monitor and a new video clears it', async () => {
    const {host, compat} = make(['MABEL_FAKE_POSITION=4000000000']);
    try {
        assertEqual(host.lastPosition(0), null);
        host.setOutputs(one(U1));
        await waitFor(() => host.lastPosition(0) === 4e9, 5000);
        host.setOutputs(one(U2));
        assertEqual(host.lastPosition(0), null);
    } finally {
        await cleanup(host, compat);
    }
});

test('Decoder becomes an ok status, once even with several signals', async () => {
    const {host, compat, statuses} = make(['MABEL_FAKE_DECODER=vah264dec:1']);
    try {
        host.setOutputs(one(U1));
        await waitFor(() => statuses.length >= 1, 5000);
        await pollUntil(() => false, 300).catch(() => {});
        assertEqual(statuses, [{state: 'ok', decoder: 'vah264dec', hardware: true, message: '', audioTrack: null, failedMonitors: [], effectError: ''}]);
    } finally {
        await cleanup(host, compat);
    }
});

test('Failed maps to a status; another video on the primary resets it', async () => {
    const {host, compat, statuses} = make(['MABEL_FAKE_FAIL=missing-gtk4paintablesink']);
    try {
        host.setOutputs(one(U1));
        await waitFor(() => statuses.length >= 1, 5000);
        assertEqual(statuses[0].state, 'missing-gtk4paintablesink');
        host.setOutputs(one(U2));
        assertEqual(statuses[statuses.length - 1], UNKNOWN_STATUS);
    } finally {
        await cleanup(host, compat);
    }
});

test('any other failure code is an error status carrying the message', async () => {
    const {host, compat, statuses} = make(['MABEL_FAKE_FAIL=1']);
    try {
        host.setOutputs(one(U1));
        await waitFor(() => statuses.length >= 1, 5000);
        assertEqual(statuses[0], {state: 'error', decoder: '', hardware: null, message: 'fake', audioTrack: null, failedMonitors: [], effectError: ''});
    } finally {
        await cleanup(host, compat);
    }
});

test('events of a stopped or replaced server are ignored', async () => {
    const {host, compat, statuses} = make(['MABEL_FAKE_TICK=1']);
    try {
        host.setOutputs(one(U1));
        await waitFor(() => host.lastPosition(0) !== null && statuses.length > 0, 5000);
        host.stop();
        await waitFor(() => !alive(compat.procs[0].pid), 5000);
        const position = host.lastPosition(0);
        const count = statuses.length;
        await pollUntil(() => false, 400).catch(() => {});
        assertEqual(host.lastPosition(0), position);
        assertEqual(statuses.length, count);
        // A restart swaps the server: only the new process feeds the host (its ticks restart from 1 s).
        compat.env.length = 0;
        host.setOutputs(one(U1));
        await waitFor(() => host.state === 'running', 5000);
        assertEqual(compat.procs.length, 2);
    } finally {
        await cleanup(host, compat);
    }
});

test('removing the video (empty output map) resets the status', async () => {
    const {host, compat, statuses} = make(['MABEL_FAKE_DECODER=vah264dec:1']);
    try {
        host.setOutputs(one(U1));
        await waitFor(() => statuses.length >= 1, 5000);
        assertEqual(statuses[statuses.length - 1].state, 'ok');
        host.setOutputs(new Map());
        assertEqual(statuses[statuses.length - 1], UNKNOWN_STATUS);
    } finally {
        await cleanup(host, compat);
    }
});

test('spawn order: paused, fit mode, sound, muted, monitors, video', async () => {
    const {host, compat} = make();
    try {
        host.setPlaying(0, false);
        host.setSound(0, 0.5);
        host.setMuted(true);
        host.setOutputs(one(U1));
        await waitFor(() => (compat.procs[0]?.lines.length ?? 0) >= 7, 5000);
        assertEqual(compat.procs[0].lines.slice(0, 8), [['setPlaying', 0, false], ['setFitMode', 'fill'],
            ['setOffload', true], ['setAscii', false, 10, 50, false], ['setSound', 0, 0.5], ['setMuted', true], ['setOutputs', [[0, U1, -1]]]]);
    } finally {
        await cleanup(host, compat);
    }
});

test('setSound and setMuted go out at once when connected and survive a crash', async () => {
    const {host, compat} = make();
    try {
        host.setOutputs(one(U1));
        await waitFor(() => host.state === 'running', 5000);
        host.setSound(0, 0.25);
        host.setMuted(true);
        const soundLines = (p: FakeProc) => p.lines.filter(l => l[0] === 'setSound' || l[0] === 'setMuted');
        await waitFor(() => soundLines(compat.procs[0]).length === 4, 5000);
        assertEqual(soundLines(compat.procs[0]).slice(2), [['setSound', 0, 0.25], ['setMuted', true]]);
        compat.procs[0].kill();
        await pollUntil(() => compat.procs[1]?.lines.some(l => l[0] === 'setOutputs') ?? false, 5000);
        assertEqual(soundLines(compat.procs[1]), [['setSound', 0, 0.25], ['setMuted', true]]);
    } finally {
        await cleanup(host, compat);
    }
});

test('AudioTrack is merged into the status and kept by a later Decoder; a new video resets it', async () => {
    const {host, compat, statuses} = make(['MABEL_FAKE_DECODER=vah264dec:1', 'MABEL_FAKE_AUDIO=0']);
    try {
        host.setOutputs(one(U1));
        await waitFor(() => statuses.some(s => s.audioTrack === false), 5000);
        await pollUntil(() => false, 300).catch(() => {});
        const last = statuses[statuses.length - 1];
        assertEqual(last, {state: 'ok', decoder: 'vah264dec', hardware: true, message: '', audioTrack: false, failedMonitors: [], effectError: ''});
        host.setOutputs(one(U2));
        assertEqual(statuses[statuses.length - 1], UNKNOWN_STATUS);
    } finally {
        await cleanup(host, compat);
    }
});

test('a Decoder signal after AudioTrack keeps the audio field', async () => {
    const {host, compat, statuses} = make(['MABEL_FAKE_AUDIO=1', 'MABEL_FAKE_DECODER=x:0']);
    try {
        host.setOutputs(one(U1));
        await waitFor(() => statuses.some(s => s.decoder === 'x'), 5000);
        await pollUntil(() => false, 300).catch(() => {});
        assertEqual(statuses[statuses.length - 1].audioTrack, true);
    } finally {
        await cleanup(host, compat);
    }
});

test('AudioTrack signals of a stopped server are ignored', async () => {
    const {host, compat, statuses} = make(['MABEL_FAKE_TICK=1']);
    try {
        host.setOutputs(one(U1));
        await waitFor(() => statuses.some(s => s.audioTrack !== null), 5000);
        host.stop();
        await waitFor(() => !alive(compat.procs[0].pid), 5000);
        const count = statuses.length;
        await pollUntil(() => false, 400).catch(() => {});
        assertEqual(statuses.length, count);
    } finally {
        await cleanup(host, compat);
    }
});

test('setOutputs sends the whole map with a start position only where given', async () => {
    const {host, compat} = make();
    try {
        host.setOutputs(new Map([[0, U1], [1, U2]]), new Map([[1, 3e9]]));
        await waitFor(() => compat.procs[0]?.lines.some(l => l[0] === 'setOutputs') ?? false, 5000);
        assertEqual(compat.procs[0].lines.find(l => l[0] === 'setOutputs'), ['setOutputs', [[0, U1, -1], [1, U2, 3e9]]]);
        host.setOutputs(new Map([[0, U1]]));
        await waitFor(() => compat.procs[0].lines.filter(l => l[0] === 'setOutputs').length === 2, 5000);
        assertEqual(compat.procs[0].lines.filter(l => l[0] === 'setOutputs')[1], ['setOutputs', [[0, U1, -1]]]);
    } finally {
        await cleanup(host, compat);
    }
});

test('a decoder of a non-primary monitor does not change the status until it becomes the primary', async () => {
    const {host, compat, statuses} = make(['MABEL_FAKE_DECODER=vah264dec:1', 'MABEL_FAKE_SIGNAL_MONITOR=1']);
    try {
        host.setOutputs(new Map([[0, U1], [1, U2]]));
        await waitFor(() => host.state === 'running', 5000);
        await pollUntil(() => false, 300).catch(() => {});
        assertEqual(statuses.length, 0);
        host.setPrimary(1);
        assertEqual(statuses.at(-1)?.decoder, 'vah264dec');
    } finally {
        await cleanup(host, compat);
    }
});

test('with a single output, OutputFailed is the old error with its reason', async () => {
    const {host, compat, statuses} = make(['MABEL_FAKE_OUTPUT_FAILED=0']);
    try {
        host.setOutputs(new Map([[0, U1]]));
        await waitFor(() => statuses.some(s => s.state === 'error'), 5000);
        assertEqual(statuses.at(-1), {state: 'error', decoder: '', hardware: null, message: 'fake output failure',
            audioTrack: null, failedMonitors: [], effectError: ''});
    } finally {
        await cleanup(host, compat);
    }
});

test('OutputFailed adds the monitor name; the next setOutputs clears it', async () => {
    const {host, compat, statuses} = make(['MABEL_FAKE_OUTPUT_FAILED=1']);
    compat.monitorList.push({index: 1, id: 'LG:24:9', name: 'LG 24MK430H', x: 1920, y: 0, width: 1280, height: 1024, scale: 1});
    try {
        host.setOutputs(new Map([[0, U1], [1, U2]]));
        await waitFor(() => statuses.some(s => s.failedMonitors.length > 0), 5000);
        assertEqual([host.state, statuses.at(-1)?.failedMonitors], ['running', ['LG 24MK430H']]);
        host.setOutputs(new Map([[0, U1], [1, U1]]));
        assertEqual(statuses.at(-1)?.failedMonitors, []);
    } finally {
        await cleanup(host, compat);
    }
});

test('the position of a monitor whose video changed is forgotten, the others kept', async () => {
    const {host, compat} = make(['MABEL_FAKE_POSITION=4000000000']);
    try {
        host.setOutputs(new Map([[0, U1], [1, U1]]));
        await waitFor(() => host.lastPosition(0) === 4e9, 5000);
        host.setOutputs(new Map([[0, U2], [1, U1]]));
        assertEqual(host.lastPosition(0), null);
    } finally {
        await cleanup(host, compat);
    }
});

test('setAscii survives a restart and goes out after setOffload, before setSound', async () => {
    const {host, compat} = make();
    try {
        host.setOutputs(one(U1));
        await waitFor(() => host.state === 'running', 5000);
        host.setAscii(true, {cellPx: 14, glow: 30, darkCharacters: false});
        await waitFor(() => compat.procs[0].lines.filter(l => l[0] === 'setAscii').length === 2, 5000);
        assertEqual(compat.procs[0].lines.filter(l => l[0] === 'setAscii').pop(), ['setAscii', true, 14, 30, false]);
        compat.procs[0].kill();
        await pollUntil(() => compat.procs[1]?.lines.some(l => l[0] === 'setOutputs') ?? false, 5000);
        const second = names(compat.procs[1]);
        assertEqual(compat.procs[1].lines.find(l => l[0] === 'setAscii'), ['setAscii', true, 14, 30, false]);
        assertEqual(second.indexOf('setAscii'), second.indexOf('setOffload') + 1);
        assertEqual(second.indexOf('setSound'), second.indexOf('setAscii') + 1);
    } finally {
        await cleanup(host, compat);
    }
});

test('EffectFailed sets effectError', async () => {
    const {host, compat, statuses} = make(['MABEL_FAKE_EFFECT_FAILED=0']);
    try {
        host.setOutputs(one(U1));
        await waitFor(() => statuses.some(s => s.effectError !== ''), 5000);
        assertEqual([host.state, statuses.at(-1)?.effectError], ['running', 'fake effect failure']);
    } finally {
        await cleanup(host, compat);
    }
});

test('a new setAscii clears effectError', async () => {
    const {host, compat, statuses} = make(['MABEL_FAKE_EFFECT_FAILED=0']);
    try {
        host.setOutputs(one(U1));
        await waitFor(() => statuses.some(s => s.effectError !== ''), 5000);
        host.setAscii(false, {cellPx: 10, glow: 50, darkCharacters: true});
        assertEqual(statuses.at(-1)?.effectError, '');
    } finally {
        await cleanup(host, compat);
    }
});
