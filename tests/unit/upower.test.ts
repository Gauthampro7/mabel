import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {test, assert, assertEqual, waitFor, tmpDir} from '../harness.js';
import {watchOnBattery, watchBatteryLevel} from '../../src/power/upower.js';
import {startFakeService} from './fake-dbus.js';

const XML = '<node><interface name="org.freedesktop.UPower"><property name="OnBattery" type="b" access="read"/></interface></node>';
const PATH = '/org/freedesktop/UPower';
const quiet = {info: () => {}, warn: () => {}, error: () => {}};

interface FakeUPower {
    client: Gio.DBusConnection;
    set(onBattery: boolean): void;
    close(): void;
}

/** A peer-to-peer fake UPower; exports the object only when initial is not null. */
async function startFake(initial: boolean | null): Promise<FakeUPower> {
    const server = Gio.DBusServer.new_sync(`unix:dir=${tmpDir()}`, Gio.DBusServerFlags.AUTHENTICATION_REQUIRE_SAME_USER,
        Gio.dbus_generate_guid(), null, null);
    const impl = {OnBattery: initial ?? false};
    let exported: Gio.DBusExportedObject | null = null;
    let serverConn: Gio.DBusConnection | null = null;
    server.connect('new-connection', (_s, conn) => {
        serverConn = conn;
        if (initial !== null) {
            exported = Gio.DBusExportedObject.wrapJSObject(XML, impl);
            exported.export(conn, PATH);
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
        set(v) {
            impl.OnBattery = v;
            exported!.emit_property_changed('OnBattery', GLib.Variant.new_boolean(v));
            exported!.flush();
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

async function settle(ms: number): Promise<void> {
    let done = false;
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        done = true;
        return GLib.SOURCE_REMOVE;
    });
    await waitFor(() => done, ms + 2000);
}

test('upower: reports true when already on battery', async () => {
    const fake = await startFake(true);
    const calls: boolean[] = [];
    const stop = watchOnBattery(v => calls.push(v), quiet, {connection: fake.client, busName: null});
    try {
        await waitFor(() => calls.length > 0, 3000);
        await settle(100);
        assertEqual(calls, [true]);
    } finally {
        stop();
        fake.close();
    }
});

test('upower: follows PropertiesChanged', async () => {
    const fake = await startFake(false);
    const calls: boolean[] = [];
    const stop = watchOnBattery(v => calls.push(v), quiet, {connection: fake.client, busName: null});
    try {
        await settle(200);
        assertEqual(calls, []);
        fake.set(true);
        await waitFor(() => calls.length === 1, 3000);
        fake.set(false);
        await waitFor(() => calls.length === 2, 3000);
        assertEqual(calls, [true, false]);
    } finally {
        stop();
        fake.close();
    }
});

test('upower: nothing after stop', async () => {
    const fake = await startFake(false);
    const early: boolean[] = [];
    const stopEarly = watchOnBattery(v => early.push(v), quiet, {connection: fake.client, busName: null});
    stopEarly(); // before the proxy is ready
    const late: boolean[] = [];
    const fake2 = await startFake(true);
    const stopLate = watchOnBattery(v => late.push(v), quiet, {connection: fake2.client, busName: null});
    try {
        await waitFor(() => late.length > 0, 3000);
        stopLate();
        fake.set(true);
        fake2.set(false);
        await settle(300);
        assertEqual(early, []);
        assertEqual(late, [true]);
    } finally {
        stopLate();
        fake.close();
        fake2.close();
    }
});

test('upower: no UPower object means not on battery', async () => {
    const fake = await startFake(null);
    const calls: boolean[] = [];
    const warnings: string[] = [];
    const log = {...quiet, warn: (m: string) => warnings.push(m)};
    const stop = watchOnBattery(v => calls.push(v), log, {connection: fake.client, busName: null});
    try {
        await settle(500);
        assertEqual(calls, []);
        assert(warnings.length <= 1, 'at most one warning');
    } finally {
        stop();
        fake.close();
    }
});

// ---- watchBatteryLevel ----

const DEV_IFACE = 'org.freedesktop.UPower.Device';
const DEV_XML = `<node><interface name="${DEV_IFACE}"><property name="Percentage" type="d" access="read"/>`
    + '<property name="IsPresent" type="b" access="read"/></interface></node>';
const DEV_PATH = '/org/freedesktop/UPower/devices/DisplayDevice';
const d = (v: number): GLib.Variant => GLib.Variant.new_double(v);
const b = (v: boolean): GLib.Variant => GLib.Variant.new_boolean(v);

test('upower level: follows Percentage', async () => {
    const fake = await startFakeService(DEV_XML, DEV_PATH, {Percentage: d(80), IsPresent: b(true)});
    const calls: Array<number | null> = [];
    const stop = watchBatteryLevel(v => calls.push(v), quiet, {connection: fake.client, busName: null});
    try {
        await waitFor(() => calls.length === 1, 3000);
        fake.set('Percentage', d(37));
        await waitFor(() => calls.length === 2, 3000);
        assertEqual(calls, [80, 37]);
    } finally {
        stop();
        fake.close();
    }
});

test('upower level: IsPresent false means null', async () => {
    const fake = await startFakeService(DEV_XML, DEV_PATH, {Percentage: d(80), IsPresent: b(true)});
    const calls: Array<number | null> = [];
    const stop = watchBatteryLevel(v => calls.push(v), quiet, {connection: fake.client, busName: null});
    try {
        await waitFor(() => calls.length === 1, 3000);
        fake.set('IsPresent', b(false));
        await waitFor(() => calls.length === 2, 3000);
        assertEqual(calls, [80, null]);
    } finally {
        stop();
        fake.close();
    }
});

test('upower level: a dropped value (owner gone drops the cache) means null', async () => {
    const fake = await startFakeService(DEV_XML, DEV_PATH, {Percentage: d(55), IsPresent: b(true)});
    const calls: Array<number | null> = [];
    const stop = watchBatteryLevel(v => calls.push(v), quiet, {connection: fake.client, busName: null});
    try {
        await waitFor(() => calls.length === 1, 3000);
        fake.invalidate('Percentage');
        await waitFor(() => calls.length === 2, 3000);
        assertEqual(calls, [55, null]);
    } finally {
        stop();
        fake.close();
    }
});

test('upower level: no device object stays null without calls', async () => {
    const fake = await startFakeService(DEV_XML, DEV_PATH, null);
    const calls: Array<number | null> = [];
    const stop = watchBatteryLevel(v => calls.push(v), quiet, {connection: fake.client, busName: null});
    try {
        await settle(500);
        assertEqual(calls, []);
    } finally {
        stop();
        fake.close();
    }
});

test('upower level: nothing after stop', async () => {
    const fake = await startFakeService(DEV_XML, DEV_PATH, {Percentage: d(80), IsPresent: b(true)});
    const calls: Array<number | null> = [];
    const stop = watchBatteryLevel(v => calls.push(v), quiet, {connection: fake.client, busName: null});
    try {
        await waitFor(() => calls.length === 1, 3000);
        stop();
        fake.set('Percentage', d(10));
        await settle(300);
        assertEqual(calls, [80]);
    } finally {
        stop();
        fake.close();
    }
});
