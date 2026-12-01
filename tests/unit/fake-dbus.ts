import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {waitFor, tmpDir} from '../harness.js';

export interface FakeService {
    client: Gio.DBusConnection;
    set(prop: string, value: GLib.Variant): void;
    /** Emits PropertiesChanged listing prop as invalidated (the proxy then drops its cached value). */
    invalidate(prop: string): void;
    close(): void;
}

/** A peer-to-peer fake service; exports the object only when initial is not null. */
export async function startFakeService(xml: string, path: string,
    initial: Record<string, GLib.Variant> | null): Promise<FakeService> {
    const server = Gio.DBusServer.new_sync(`unix:dir=${tmpDir()}`, Gio.DBusServerFlags.AUTHENTICATION_REQUIRE_SAME_USER,
        Gio.dbus_generate_guid(), null, null);
    const iface = Gio.DBusNodeInfo.new_for_xml(xml).interfaces[0]!.name;
    const impl: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(initial ?? {}))
        impl[k] = v.deepUnpack();
    let exported: Gio.DBusExportedObject | null = null;
    let serverConn: Gio.DBusConnection | null = null;
    server.connect('new-connection', (_s, conn) => {
        serverConn = conn;
        if (initial !== null) {
            exported = Gio.DBusExportedObject.wrapJSObject(xml, impl);
            exported.export(conn, path);
        }
        return true;
    });
    server.start();
    const client = await new Promise<Gio.DBusConnection>((resolve, reject) => {
        Gio.DBusConnection.new_for_address(server.get_client_address(), Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT,
            null, null, (_o, res) => {
                try {
                    resolve(Gio.DBusConnection.new_for_address_finish(res));
                } catch (e) {
                    reject(e);
                }
            });
    });
    return {
        client,
        set(prop, value) {
            impl[prop] = value.deepUnpack();
            exported!.emit_property_changed(prop, value);
            exported!.flush();
        },
        invalidate(prop) {
            serverConn!.emit_signal(null, path, 'org.freedesktop.DBus.Properties', 'PropertiesChanged',
                new GLib.Variant('(sa{sv}as)', [iface, {}, [prop]]));
        },
        close() {
            exported?.unexport();
            for (const c of [client, serverConn]) {
                try {
                    if (c && !c.is_closed())
                        c.close_sync(null);
                } catch {
                    // The peer may have closed it first.
                }
            }
            server.stop();
        },
    };
}

export async function settle(ms: number): Promise<void> {
    let done = false;
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        done = true;
        return GLib.SOURCE_REMOVE;
    });
    await waitFor(() => done, ms + 2000);
}
