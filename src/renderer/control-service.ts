import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {INTERFACE_XML, OBJECT_PATH, type FailureCode, type OutputSpec} from '../common/control-protocol.js';

export interface RendererControl {
    setOutputs(outputs: OutputSpec[]): void;
    setFitMode(mode: string): void;
    seekStart(monitor: number): void;
    setPlaying(monitor: number, playing: boolean): void;
    setSound(monitor: number, volume: number): void;
    setMuted(muted: boolean): void;
    setOffload(enabled: boolean): void;
    setAscii(enabled: boolean, cellPx: number, glow: number, darkCharacters: boolean): void;
    quit(): void;
}

export interface ControlService {
    emitReady(): void;
    emitFailed(code: FailureCode, message: string): void;
    emitOutputFailed(monitor: number, message: string): void;
    emitEffectFailed(monitor: number, message: string): void;
    emitDecoder(monitor: number, factory: string, hardware: boolean): void;
    emitPosition(monitor: number, ns: number): void;
    emitAudioTrack(monitor: number, present: boolean): void;
    close(): void;
}

export interface ConnectOptions {
    /** Test hook: awaited between connecting and exporting, to widen the export race. */
    beforeExport?: () => Promise<void>;
    /** Gives up connecting after this many ms (default 10 000). */
    timeoutMs?: number;
}

/**
 * Connects to the extension's private control server and exports the renderer
 * interface on that connection. Async: the server side needs the main loop to
 * answer the handshake. A refused connection still resolves, then reports `closed`.
 */
export async function connectControl(address: string, handler: RendererControl,
    onClosed: () => void, options: ConnectOptions = {}): Promise<ControlService> {
    const cancellable = new Gio.Cancellable();
    let timeoutId = 0;
    const connection = await new Promise<Gio.DBusConnection>((resolve, reject) => {
        timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, options.timeoutMs ?? 10_000, () => {
            timeoutId = 0;
            cancellable.cancel();
            reject(new Error('control connection timed out'));
            return GLib.SOURCE_REMOVE;
        });
        Gio.DBusConnection.new_for_address(address, Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT |
                Gio.DBusConnectionFlags.DELAY_MESSAGE_PROCESSING,
            null, cancellable, (_src, res) => {
                try {
                    resolve(Gio.DBusConnection.new_for_address_finish(res));
                } catch (e) {
                    reject(e);
                }
            });
    }).finally(() => {
        if (timeoutId !== 0)
            GLib.source_remove(timeoutId);
    });

    await options.beforeExport?.();

    const impl = {
        SetOutputs: (outputs: OutputSpec[]) => handler.setOutputs(outputs),
        SetFitMode: (mode: string) => handler.setFitMode(mode),
        SeekStart: (monitor: number) => handler.seekStart(monitor),
        SetPlaying: (monitor: number, playing: boolean) => handler.setPlaying(monitor, playing),
        SetSound: (monitor: number, volume: number) => handler.setSound(monitor, volume),
        SetMuted: (muted: boolean) => handler.setMuted(muted),
        SetOffload: (enabled: boolean) => handler.setOffload(enabled),
        SetAscii: (enabled: boolean, cellPx: number, glow: number, dark: boolean) =>
            handler.setAscii(enabled, cellPx, glow, dark),
        Quit: () => handler.quit(),
    };
    const exported = Gio.DBusExportedObject.wrapJSObject(INTERFACE_XML, impl);
    exported.export(connection, OBJECT_PATH);

    let done = false;
    const closedId = connection.connect('closed', () => onClosed());
    // The connection may already have been closed (refused) before we subscribed.
    if (connection.is_closed()) {
        connection.disconnect(closedId);
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            onClosed();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Calls that arrived before the export were held back; release them now.
    connection.start_message_processing();

    return {
        emitReady: () => exported.emit_signal('Ready', null as unknown as GLib.Variant),
        emitFailed: (code, message) => exported.emit_signal('Failed', new GLib.Variant('(ss)', [code, message])),
        emitOutputFailed: (monitor, message) =>
            exported.emit_signal('OutputFailed', new GLib.Variant('(is)', [monitor, message])),
        emitEffectFailed: (monitor, message) =>
            exported.emit_signal('EffectFailed', new GLib.Variant('(is)', [monitor, message])),
        emitDecoder: (monitor, factory, hardware) =>
            exported.emit_signal('Decoder', new GLib.Variant('(isb)', [monitor, factory, hardware])),
        emitPosition: (monitor, ns) => exported.emit_signal('Position', new GLib.Variant('(ix)', [monitor, ns])),
        emitAudioTrack: (monitor, present) =>
            exported.emit_signal('AudioTrack', new GLib.Variant('(ib)', [monitor, present])),
        close: () => {
            if (done)
                return;
            done = true;
            connection.disconnect(closedId);
            exported.unexport_from_connection(connection);
            connection.close(null, null);
        },
    };
}
