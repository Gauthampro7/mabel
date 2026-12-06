import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {INTERFACE_NAME, OBJECT_PATH, type OutputSpec} from '../common/control-protocol.js';
import {makeLogger, type Logger} from '../common/log.js';

export interface RendererEvents {
    onReady(): void;
    onFailed(code: string, message: string): void;
    /** One monitor's video failed; its window is gone and the other monitors keep playing. */
    onOutputFailed(monitor: number, message: string): void;
    /** The ASCII effect could not run on one monitor; that monitor fell back to the plain video. */
    onEffectFailed(monitor: number, message: string): void;
    onDecoder(monitor: number, factory: string, hardware: boolean): void;
    onPosition(monitor: number, ns: number): void;
    /** Whether the clip loaded on `monitor` has an audio track (repeated on every load). */
    onAudioTrack(monitor: number, present: boolean): void;
}

const MAX_FACTORY_LENGTH = 64;
const MAX_MESSAGE_LENGTH = 512;

/** Validates a Decoder signal from the (untrusted) renderer; null when malformed. */
export function parseDecoderSignal(params: GLib.Variant): {monitor: number; factory: string; hardware: boolean} | null {
    if (params.get_type_string() !== '(isb)')
        return null;
    const [monitor, factory, hardware] = params.deepUnpack<[number, string, boolean]>();
    return {monitor, factory: factory.slice(0, MAX_FACTORY_LENGTH), hardware};
}

/** Validates an OutputFailed signal from the (untrusted) renderer; null when malformed. */
export function parseOutputFailedSignal(params: GLib.Variant): {monitor: number; message: string} | null {
    if (params.get_type_string() !== '(is)')
        return null;
    const [monitor, message] = params.deepUnpack<[number, string]>();
    return {monitor, message: message.slice(0, MAX_MESSAGE_LENGTH)};
}

/** Validates an EffectFailed signal from the (untrusted) renderer; null when malformed. */
export function parseEffectFailedSignal(params: GLib.Variant): {monitor: number; message: string} | null {
    const failure = parseOutputFailedSignal(params);
    return failure && failure.monitor >= 0 ? failure : null;
}

/** Validates a Position signal from the (untrusted) renderer; null when malformed. */
export function parsePositionSignal(params: GLib.Variant): {monitor: number; ns: number} | null {
    if (params.get_type_string() !== '(ix)')
        return null;
    const [monitor, ns] = params.deepUnpack<[number, number]>();
    if (!Number.isFinite(ns) || ns < 0)
        return null;
    return {monitor, ns};
}

/** Validates an AudioTrack signal from the (untrusted) renderer; null when malformed. */
export function parseAudioTrackSignal(params: GLib.Variant): {monitor: number; present: boolean} | null {
    if (params.get_type_string() !== '(ib)')
        return null;
    const [monitor, present] = params.deepUnpack<[number, boolean]>();
    return {monitor, present};
}

interface QueuedCall {
    method: string;
    params: GLib.Variant | null;
}

/**
 * Private peer-to-peer D-Bus server. Same-user is enforced by GDBusServer;
 * the peer PID is checked in `new-connection`. (A Gio.DBusAuthObserver is not
 * usable from GJS: its signals run on a worker thread.)
 */
export class ControlServer {
    readonly address: string;
    private readonly server: Gio.DBusServer;
    private connection: Gio.DBusConnection | null = null;
    private subscriptionIds: number[] = [];
    private expectedPid: number | null = null;
    private accepted = false;
    private closed = false;
    private newConnectionId = 0;
    private queue: QueuedCall[] = [];

    static create(runtimeDir: string, events: RendererEvents, log: Logger = makeLogger('[mabel]')): ControlServer {
        if (GLib.mkdir_with_parents(runtimeDir, 0o700) !== 0)
            throw new Error(`could not create ${runtimeDir}`);
        // mkdir_with_parents leaves a pre-existing directory untouched: enforce the mode.
        if (GLib.chmod(runtimeDir, 0o700) !== 0)
            throw new Error(`could not chmod ${runtimeDir}`);
        return new ControlServer(runtimeDir, events, log);
    }

    private constructor(runtimeDir: string, private readonly events: RendererEvents,
        private readonly log: Logger) {
        this.server = Gio.DBusServer.new_sync(`unix:dir=${runtimeDir}`,
            Gio.DBusServerFlags.AUTHENTICATION_REQUIRE_SAME_USER, Gio.dbus_generate_guid(), null, null);
        this.address = this.server.get_client_address();
        this.newConnectionId = this.server.connect('new-connection', (_s, conn) => this.onNewConnection(conn));
        this.server.start();
    }

    get connected(): boolean {
        return this.connection !== null && !this.connection.is_closed();
    }

    /** Only this pid may connect, once. */
    expectPeer(pid: number): void {
        this.expectedPid = pid;
    }

    setOutputs(outputs: OutputSpec[]): void {
        this.call('SetOutputs', new GLib.Variant('(a(isx))', [outputs]));
    }

    setFitMode(mode: string): void {
        this.call('SetFitMode', new GLib.Variant('(s)', [mode]));
    }

    seekStart(monitor: number): void {
        this.call('SeekStart', new GLib.Variant('(i)', [monitor]));
    }

    setPlaying(monitor: number, playing: boolean): void {
        this.call('SetPlaying', new GLib.Variant('(ib)', [monitor, playing]));
    }

    setSound(monitor: number, volume: number): void {
        this.call('SetSound', new GLib.Variant('(id)', [monitor, volume]));
    }

    setMuted(muted: boolean): void {
        this.call('SetMuted', new GLib.Variant('(b)', [muted]));
    }

    setOffload(enabled: boolean): void {
        this.call('SetOffload', new GLib.Variant('(b)', [enabled]));
    }

    setAscii(enabled: boolean, cellPx: number, glow: number, darkCharacters: boolean): void {
        this.call('SetAscii', new GLib.Variant('(biib)', [enabled, cellPx, glow, darkCharacters]));
    }

    quit(): void {
        this.call('Quit', null);
    }

    close(): void {
        if (this.closed)
            return;
        this.closed = true;
        this.queue = [];
        const conn = this.connection;
        this.connection = null;
        if (conn) {
            for (const id of this.subscriptionIds)
                conn.signal_unsubscribe(id);
            conn.close(null, null);
        }
        this.subscriptionIds = [];
        this.server.disconnect(this.newConnectionId);
        this.stopListening();
    }

    private stopListening(): void {
        const path = this.socketPath();
        this.server.stop();
        if (path !== null)
            GLib.unlink(path); // defensive: stop() already unlinks it
    }

    private socketPath(): string | null {
        const m = /(?:^|;)path=([^;]+)/.exec(this.address);
        return m ? GLib.uri_unescape_string(m[1], null) : null;
    }

    private onNewConnection(conn: Gio.DBusConnection): boolean {
        const pid = conn.get_peer_credentials()?.get_unix_pid();
        if (this.closed || this.accepted || this.expectedPid === null || pid !== this.expectedPid) {
            this.log.warn(`control: refusing connection from pid ${String(pid)}`);
            conn.close(null, null);
            return true;
        }
        this.accepted = true;
        this.connection = conn;
        this.server.stop();
        this.subscriptionIds = [
            this.subscribe(conn, 'Ready', () => this.events.onReady()),
            this.subscribe(conn, 'Failed', params => {
                const [code, message] = params.deepUnpack<[string, string]>();
                this.events.onFailed(code, message);
            }),
            this.subscribe(conn, 'Decoder', params => {
                const decoder = parseDecoderSignal(params);
                if (decoder)
                    this.events.onDecoder(decoder.monitor, decoder.factory, decoder.hardware);
                else
                    this.log.warn(`control: ignoring Decoder signal ${params.print(true)}`);
            }),
            this.subscribe(conn, 'Position', params => {
                const position = parsePositionSignal(params);
                if (position)
                    this.events.onPosition(position.monitor, position.ns);
                else
                    this.log.warn(`control: ignoring Position signal ${params.print(true)}`);
            }),
            this.subscribe(conn, 'AudioTrack', params => {
                const track = parseAudioTrackSignal(params);
                if (track)
                    this.events.onAudioTrack(track.monitor, track.present);
                else
                    this.log.warn(`control: ignoring AudioTrack signal ${params.print(true)}`);
            }),
            this.subscribe(conn, 'OutputFailed', params => {
                const failure = parseOutputFailedSignal(params);
                if (failure)
                    this.events.onOutputFailed(failure.monitor, failure.message);
                else
                    this.log.warn(`control: ignoring OutputFailed signal ${params.print(true)}`);
            }),
            this.subscribe(conn, 'EffectFailed', params => {
                const failure = parseEffectFailedSignal(params);
                if (failure)
                    this.events.onEffectFailed(failure.monitor, failure.message);
                else
                    this.log.warn(`control: ignoring EffectFailed signal ${params.print(true)}`);
            }),
        ];
        const queued = this.queue;
        this.queue = [];
        for (const c of queued)
            this.send(conn, c.method, c.params);
        return true;
    }

    private subscribe(conn: Gio.DBusConnection, signal: string, fn: (params: GLib.Variant) => void): number {
        return conn.signal_subscribe(null, INTERFACE_NAME, signal, OBJECT_PATH, null,
            Gio.DBusSignalFlags.NONE, (_c, _sender, _path, _iface, _name, params) => {
                try {
                    fn(params);
                } catch (e) {
                    this.log.error(`control: signal ${signal} handler failed: ${String(e)}`);
                }
            });
    }

    private call(method: string, params: GLib.Variant | null): void {
        if (this.closed)
            return;
        if (this.connection)
            this.send(this.connection, method, params);
        else
            this.queue.push({method, params});
    }

    private send(conn: Gio.DBusConnection, method: string, params: GLib.Variant | null): void {
        conn.call(null, OBJECT_PATH, INTERFACE_NAME, method, params, null,
            Gio.DBusCallFlags.NONE, -1, null, (_c, res) => {
                try {
                    conn.call_finish(res);
                } catch (e) {
                    if (this.closed || conn.is_closed())
                        return; // expected during teardown
                    this.log.warn(`control: ${method} failed: ${String(e)}`);
                }
            });
    }
}
