import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export interface PrivateBus {
    address: string;
    connect(): Gio.DBusConnection;
    /** Every connection made through connect() is closed first. */
    stop(): void;
    /** PID of the dbus-daemon, to check that nothing is left behind. */
    pid: number;
}

/** Starts a throwaway dbus-daemon (Gio.TestDBus.down() hangs under GJS). */
export function startPrivateBus(): PrivateBus {
    const proc = Gio.Subprocess.new(['dbus-daemon', '--session', '--nofork', '--print-address=1'],
        Gio.SubprocessFlags.STDOUT_PIPE);
    const stream = new Gio.DataInputStream({base_stream: proc.get_stdout_pipe()!});
    const [line] = stream.read_line_utf8(null);
    if (!line)
        throw new Error('dbus-daemon printed no address');
    const address = line.trim();
    const conns: Gio.DBusConnection[] = [];
    return {
        address,
        pid: Number(proc.get_identifier()),
        connect() {
            const c = Gio.DBusConnection.new_for_address_sync(address,
                Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
                null, null);
            conns.push(c);
            return c;
        },
        stop() {
            for (const c of conns) {
                try {
                    if (!c.is_closed())
                        c.close_sync(null);
                } catch {
                    // Already gone.
                }
            }
            proc.force_exit();
            proc.wait(null);
        },
    };
}

const PLAYER_XML = `<node><interface name="org.mpris.MediaPlayer2.Player">
  <property name="PlaybackStatus" type="s" access="read"/>
</interface></node>`;
const NO_PROP_XML = `<node><interface name="org.mpris.MediaPlayer2.Player"/></node>`;

export interface FakePlayer {
    /** silent = update the value without emitting PropertiesChanged (pair it with invalidate()). */
    setStatus(s: string, silent?: boolean): void;
    /** Emits PropertiesChanged listing PlaybackStatus as invalidated. */
    invalidate(): void;
    release(): void;
}

/** Owns `name` on `conn` and exports an MPRIS Player; status null = object without PlaybackStatus. */
export function ownFakePlayer(conn: Gio.DBusConnection, name: string, status: string | null,
    flags: Gio.BusNameOwnerFlags = Gio.BusNameOwnerFlags.NONE): FakePlayer {
    const impl: Record<string, unknown> = {};
    if (status !== null)
        impl['PlaybackStatus'] = status;
    const exported = Gio.DBusExportedObject.wrapJSObject(status === null ? NO_PROP_XML : PLAYER_XML, impl);
    exported.export(conn, '/org/mpris/MediaPlayer2');
    const id = Gio.bus_own_name_on_connection(conn, name, flags, null, null);
    return {
        setStatus(s, silent = false) {
            impl['PlaybackStatus'] = s;
            if (silent)
                return;
            exported.emit_property_changed('PlaybackStatus', new GLib.Variant('s', s));
            exported.flush();
        },
        invalidate() {
            conn.emit_signal(null, '/org/mpris/MediaPlayer2', 'org.freedesktop.DBus.Properties', 'PropertiesChanged',
                new GLib.Variant('(sa{sv}as)', [PLAYER_IFACE, {}, ['PlaybackStatus']]));
        },
        release() {
            Gio.bus_unown_name(id);
        },
    };
}

const PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';
