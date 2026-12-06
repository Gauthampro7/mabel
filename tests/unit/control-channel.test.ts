import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {INTERFACE_NAME, OBJECT_PATH} from '../../src/common/control-protocol.js';
import {test, assert, assertEqual, waitFor, tmpDir} from '../harness.js';
import {connectControl, type RendererControl} from '../../src/renderer/control-service.js';
import {ControlServer, parseAudioTrackSignal, parseDecoderSignal, parseEffectFailedSignal, parseOutputFailedSignal, parsePositionSignal, type RendererEvents} from '../../src/renderer-host/control-server.js';

const ownPid = new Gio.Credentials().get_unix_pid();
const quiet = {info: () => {}, warn: () => {}, error: () => {}};
const noEvents: RendererEvents = {onReady: () => {}, onFailed: () => {}, onOutputFailed: () => {}, onEffectFailed: () => {},
    onDecoder: () => {},
    onPosition: () => {}, onAudioTrack: () => {}};

function recorder(calls: unknown[]): RendererControl {
    return {
        setOutputs: o => calls.push(['setOutputs', o]),
        setPlaying: (m, p) => calls.push(['setPlaying', m, p]),
        setSound: (m, v) => calls.push(['setSound', m, v]),
        setMuted: m => calls.push(['setMuted', m]),
        setFitMode: m => calls.push(['setFitMode', m]),
        setOffload: e => calls.push(['setOffload', e]),
        setAscii: (e, c, g, d) => calls.push(['setAscii', e, c, g, d]),
        seekStart: m => calls.push(['seekStart', m]),
        quit: () => calls.push(['quit']),
    };
}

function socketEntries(dir: string): string[] {
    const en = Gio.File.new_for_path(dir).enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
    const names: string[] = [];
    let info;
    while ((info = en.next_file(null)) !== null)
        names.push(info.get_name());
    en.close(null);
    return names;
}

test('calls reach the renderer in order, including queued ones', async () => {
    const calls: unknown[] = [];
    const server = ControlServer.create(tmpDir(), noEvents, quiet);
    server.expectPeer(ownPid);
    server.setOutputs([[0, 'file:///a%20b/v%C3%ADdeo.webm', -1]]); // queued before connection
    const svc = await connectControl(server.address, recorder(calls), () => {});
    await waitFor(() => server.connected, 2000);
    server.setOutputs([[0, 'file:///a.webm', -1], [1, 'file:///b c.webm', 5_000_000_000]]);
    server.setPlaying(0, true);
    await waitFor(() => calls.length === 3, 2000);
    assertEqual(calls, [['setOutputs', [[0, 'file:///a%20b/v%C3%ADdeo.webm', -1]]],
        ['setOutputs', [[0, 'file:///a.webm', -1], [1, 'file:///b c.webm', 5_000_000_000]]], ['setPlaying', 0, true]]);
    svc.close();
    server.close();
});

test('renderer signals reach the host', async () => {
    const seen: string[] = [];
    const server = ControlServer.create(tmpDir(),
        {...noEvents, onReady: () => seen.push('ready'), onFailed: c => seen.push(c)}, quiet);
    server.expectPeer(ownPid);
    const svc = await connectControl(server.address, recorder([]), () => {});
    await waitFor(() => server.connected, 2000);
    svc.emitReady();
    svc.emitFailed('gst-error', 'x');
    await waitFor(() => seen.length === 2, 2000);
    assertEqual(seen, ['ready', 'gst-error']);
    svc.close();
    server.close();
});

test('connection from an unexpected pid is refused', async () => {
    let closed = false;
    const server = ControlServer.create(tmpDir(), noEvents, quiet);
    server.expectPeer(ownPid + 1);
    await connectControl(server.address, recorder([]), () => { closed = true; });
    await waitFor(() => closed, 2000);
    assert(!server.connected, 'server must not accept a wrong pid');
    server.close();
});

test('only one connection is accepted', async () => {
    const calls: unknown[] = [];
    let secondClosed = false;
    const server = ControlServer.create(tmpDir(), noEvents, quiet);
    server.expectPeer(ownPid);
    const first = await connectControl(server.address, recorder(calls), () => {});
    await waitFor(() => server.connected, 2000);
    let second: {close(): void} | undefined;
    try {
        second = await connectControl(server.address, recorder([]), () => { secondClosed = true; });
    } catch {
        secondClosed = true; // listener already stopped: refusal at connect time
    }
    await waitFor(() => secondClosed, 2000);
    second?.close();
    server.quit();
    await waitFor(() => calls.length === 1, 2000);
    assertEqual(calls, [['quit']]);
    first.close();
    server.close();
});

test('connections are refused until expectPeer is called', async () => {
    let closed = false;
    const server = ControlServer.create(tmpDir(), noEvents, quiet);
    await connectControl(server.address, recorder([]), () => { closed = true; });
    await waitFor(() => closed, 2000);
    assert(!server.connected);
    server.close();
});

test('client sees closed when server side closes', async () => {
    let closed = false;
    const server = ControlServer.create(tmpDir(), noEvents, quiet);
    server.expectPeer(ownPid);
    await connectControl(server.address, recorder([]), () => { closed = true; });
    await waitFor(() => server.connected, 2000);
    server.close();
    await waitFor(() => closed, 2000);
});

test('the socket file is removed on close', async () => {
    const dir = tmpDir();
    const server = ControlServer.create(dir, noEvents, quiet);
    server.expectPeer(ownPid);
    const svc = await connectControl(server.address, recorder([]), () => {});
    await waitFor(() => server.connected, 2000);
    server.close();
    server.close(); // idempotent
    svc.close();
    assertEqual(socketEntries(dir), []);
});

test('queued calls are not lost when the renderer exports late', async () => {
    const calls: unknown[] = [];
    const server = ControlServer.create(tmpDir(), noEvents, quiet);
    server.expectPeer(ownPid);
    server.setOutputs([[0, 'file:///a.webm', -1]]);
    server.setPlaying(0, false);
    const svc = await connectControl(server.address, recorder(calls), () => {},
        {beforeExport: () => new Promise<void>(r => {
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => { r(); return GLib.SOURCE_REMOVE; });
        })});
    await waitFor(() => calls.length === 2, 2000);
    assertEqual(calls, [['setOutputs', [[0, 'file:///a.webm', -1]]], ['setPlaying', 0, false]]);
    svc.close();
    server.close();
});

test('creating over an existing 0755 directory leaves it 0700', () => {
    const dir = tmpDir();
    GLib.chmod(dir, 0o755);
    const server = ControlServer.create(dir, noEvents, quiet);
    const info = Gio.File.new_for_path(dir).query_info('unix::mode', Gio.FileQueryInfoFlags.NONE, null);
    assertEqual(info.get_attribute_uint32('unix::mode') & 0o777, 0o700);
    server.close();
});

test('connectControl times out against a server that never answers', async () => {
    const dir = tmpDir();
    const service = new Gio.SocketService();
    const held: Gio.SocketConnection[] = [];
    service.connect('incoming', (_s, conn) => { held.push(conn); return true; });
    service.add_address(Gio.UnixSocketAddress.new(`${dir}/silent.sock`), Gio.SocketType.STREAM,
        Gio.SocketProtocol.DEFAULT, null);
    service.start();
    const start = GLib.get_monotonic_time();
    let message = '';
    try {
        await connectControl(`unix:path=${dir}/silent.sock`, recorder([]), () => {}, {timeoutMs: 200});
    } catch (e) {
        message = (e as Error).message;
    }
    const elapsedMs = (GLib.get_monotonic_time() - start) / 1000;
    service.stop();
    service.close();
    for (const c of held)
        c.close(null);
    assertEqual(message, 'control connection timed out');
    assert(elapsedMs < 2000, `took ${elapsedMs} ms`);
});

test('the new ControlServer methods reach the handler', async () => {
    const calls: unknown[] = [];
    const server = ControlServer.create(tmpDir(), noEvents, quiet);
    server.expectPeer(ownPid);
    const svc = await connectControl(server.address, recorder(calls), () => {});
    await waitFor(() => server.connected, 2000);
    server.setFitMode('fit');
    server.seekStart(1);
    await waitFor(() => calls.length === 2, 2000);
    assertEqual(calls, [['setFitMode', 'fit'], ['seekStart', 1]]);
    svc.close();
    server.close();
});

test('Decoder, Position and OutputFailed reach the ControlServer events', async () => {
    const seen: unknown[] = [];
    const server = ControlServer.create(tmpDir(), {...noEvents,
        onDecoder: (m, f, hw) => seen.push(['Decoder', m, f, hw]),
        onOutputFailed: (m, msg) => seen.push(['OutputFailed', m, msg]),
        onPosition: (m, ns) => seen.push(['Position', m, ns])}, quiet);
    server.expectPeer(ownPid);
    const svc = await connectControl(server.address, recorder([]), () => {});
    await waitFor(() => server.connected, 2000);
    svc.emitDecoder(1, 'vah264dec', true);
    svc.emitPosition(1, 3_000_000_000);
    svc.emitOutputFailed(1, 'gone');
    await waitFor(() => seen.length === 3, 2000);
    assertEqual(seen, [['Decoder', 1, 'vah264dec', true], ['Position', 1, 3_000_000_000], ['OutputFailed', 1, 'gone']]);
    svc.close();
    server.close();
});

test('signal validation rejects wrong signatures, negative positions and long factory names', () => {
    const v = (sig: string, value: unknown) => new GLib.Variant(sig, value as never);
    assertEqual(parseDecoderSignal(v('(isb)', [1, 'vah264dec', true])), {monitor: 1, factory: 'vah264dec', hardware: true});
    assertEqual(parseDecoderSignal(v('(sb)', ['a', true])), null);
    assertEqual(parseDecoderSignal(v('(isb)', [0, 'x'.repeat(200), false]))?.factory.length, 64);
    assertEqual(parseOutputFailedSignal(v('(is)', [2, 'gone'])), {monitor: 2, message: 'gone'});
    assertEqual(parseOutputFailedSignal(v('(is)', [0, 'x'.repeat(2000)]))?.message.length, 512);
    assertEqual(parseOutputFailedSignal(v('(ss)', ['a', 'b'])), null);
    assertEqual(parsePositionSignal(v('(ix)', [1, 5])), {monitor: 1, ns: 5});
    assertEqual(parsePositionSignal(v('(ix)', [1, -5])), null);
    assertEqual(parsePositionSignal(v('(ii)', [1, 5])), null);
    assertEqual(parseAudioTrackSignal(v('(ib)', [1, false])), {monitor: 1, present: false});
    assertEqual(parseAudioTrackSignal(v('(b)', [true])), null);
    assertEqual(parsePositionSignal(v('(sx)', ['a', 5])), null);
});

test('SetSound and SetMuted reach the handler; AudioTrack arrives as a signal', async () => {
    const calls: unknown[] = [];
    const seen: boolean[] = [];
    const server = ControlServer.create(tmpDir(), {...noEvents, onAudioTrack: (_m, p) => seen.push(p)}, quiet);
    server.expectPeer(ownPid);
    const svc = await connectControl(server.address, recorder(calls), () => {});
    await waitFor(() => server.connected, 2000);
    server.setSound(1, 0.25);
    server.setMuted(true);
    await waitFor(() => calls.length === 2, 2000);
    assertEqual(calls, [['setSound', 1, 0.25], ['setMuted', true]]);
    svc.emitAudioTrack(0, true);
    await waitFor(() => seen.length === 1, 2000);
    assertEqual(seen, [true]);
    svc.close();
    server.close();
});

test('a malformed AudioTrack signal is ignored with a warning and a valid one still arrives', async () => {
    const seen: boolean[] = [];
    const warns: string[] = [];
    const server = ControlServer.create(tmpDir(), {...noEvents, onAudioTrack: (_m, p) => seen.push(p)},
        {...quiet, warn: m => warns.push(m)});
    server.expectPeer(ownPid);
    // Async: the server side of the handshake runs on this same main loop.
    const conn = await new Promise<Gio.DBusConnection>((resolve, reject) => {
        Gio.DBusConnection.new_for_address(server.address, Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT, null, null,
            (_o, res) => {
                try {
                    resolve(Gio.DBusConnection.new_for_address_finish(res));
                } catch (e) {
                    reject(e);
                }
            });
    });
    await waitFor(() => server.connected, 2000);
    conn.emit_signal(null, OBJECT_PATH, INTERFACE_NAME, 'AudioTrack', new GLib.Variant('(i)', [1]));
    conn.emit_signal(null, OBJECT_PATH, INTERFACE_NAME, 'AudioTrack', new GLib.Variant('(ib)', [0, true]));
    await waitFor(() => seen.length === 1, 2000);
    assertEqual(seen, [true]);
    assertEqual(warns.filter(w => w.includes('ignoring AudioTrack signal')).length, 1);
    conn.close(null, null);
    server.close();
});

test('SetOffload reaches the handler', async () => {
    const calls: unknown[] = [];
    const server = ControlServer.create(tmpDir(), noEvents, quiet);
    server.expectPeer(ownPid);
    const svc = await connectControl(server.address, recorder(calls), () => {});
    await waitFor(() => server.connected, 2000);
    server.setOffload(false);
    await waitFor(() => calls.length === 1, 2000);
    assertEqual(calls, [['setOffload', false]]);
    svc.close();
    server.close();
});

test('SetAscii reaches the renderer control', async () => {
    const calls: unknown[] = [];
    const server = ControlServer.create(tmpDir(), noEvents, quiet);
    server.expectPeer(ownPid);
    const svc = await connectControl(server.address, recorder(calls), () => {});
    await waitFor(() => server.connected, 2000);
    server.setAscii(true, 12, 40, false);
    await waitFor(() => calls.length === 1, 2000);
    assertEqual(calls, [['setAscii', true, 12, 40, false]]);
    svc.close();
    server.close();
});

test('EffectFailed reaches the host events', async () => {
    const seen: unknown[] = [];
    const server = ControlServer.create(tmpDir(), {...noEvents,
        onEffectFailed: (m, msg) => seen.push([m, msg])}, quiet);
    server.expectPeer(ownPid);
    const svc = await connectControl(server.address, recorder([]), () => {});
    await waitFor(() => server.connected, 2000);
    svc.emitEffectFailed(0, 'shader did not compile');
    await waitFor(() => seen.length === 1, 2000);
    assertEqual(seen, [[0, 'shader did not compile']]);
    svc.close();
    server.close();
});

test('EffectFailed validation: signature, negative monitor and long messages', () => {
    const v = (sig: string, value: unknown) => new GLib.Variant(sig, value as never);
    assertEqual(parseEffectFailedSignal(v('(is)', [1, 'bad'])), {monitor: 1, message: 'bad'});
    assertEqual(parseEffectFailedSignal(v('(is)', [0, 'x'.repeat(2000)]))?.message.length, 512);
    assertEqual(parseEffectFailedSignal(v('(is)', [-1, 'bad'])), null);
    assertEqual(parseEffectFailedSignal(v('(ss)', ['a', 'b'])), null);
});
