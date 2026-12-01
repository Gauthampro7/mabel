import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import type {Logger} from '../common/log.js';

export interface BatteryWatchOptions {
    /** Test hook: a peer-to-peer connection to a fake UPower (busName must then be null). */
    connection?: Gio.DBusConnection;
    busName?: string | null;
}

const BUS_NAME = 'org.freedesktop.UPower';
const OBJECT_PATH = '/org/freedesktop/UPower';

export interface ProxyValueSpec<T> {
    busName: string;
    objectPath: string;
    interfaceName: string;
    interfaceXml: string;
    /** Value before the proxy exists (and the one that is not reported). */
    initial: T;
    /** Derives the value from the proxy's cached properties (no owner = nothing cached). */
    read: (proxy: Gio.DBusProxy) => T;
    /** Warning text when the service cannot be reached. */
    unavailable: string;
}

/**
 * Watches a system-bus service through a proxy and calls onChange whenever read() yields a different value.
 * Returns stop(): cancels a pending proxy creation and disconnects; onChange is never called after it.
 */
export function watchProxyValue<T>(spec: ProxyValueSpec<T>, onChange: (value: T) => void, log: Logger,
    opts?: BatteryWatchOptions): () => void {
    const info = Gio.DBusInterfaceInfo.new_for_xml(spec.interfaceXml);
    const cancellable = new Gio.Cancellable();
    let stopped = false;
    let value = spec.initial;
    let proxy: Gio.DBusProxy | null = null;
    const handlers: number[] = [];

    const refresh = (): void => {
        if (stopped || !proxy)
            return;
        const next = spec.read(proxy);
        if (next === value)
            return;
        value = next;
        onChange(value);
    };

    const onReady = (p: Gio.DBusProxy): void => {
        proxy = p;
        handlers.push(p.connect('g-properties-changed', refresh));
        handlers.push(p.connect('notify::g-name-owner', refresh));
        refresh();
    };

    const onCreated = (finish: () => Gio.DBusProxy): void => {
        let p: Gio.DBusProxy;
        try {
            p = finish();
        } catch (e) {
            if (!stopped && !(e instanceof GLib.Error && e.matches(Gio.io_error_quark(), Gio.IOErrorEnum.CANCELLED)))
                log.warn(`${spec.unavailable}: ${String(e)}`);
            return;
        }
        if (stopped)
            return;
        onReady(p);
    };

    if (opts?.connection) {
        Gio.DBusProxy.new(opts.connection, Gio.DBusProxyFlags.NONE, info, opts.busName ?? null, spec.objectPath,
            spec.interfaceName, cancellable, (_o, res) => onCreated(() => Gio.DBusProxy.new_finish(res)));
    } else {
        Gio.DBusProxy.new_for_bus(Gio.BusType.SYSTEM, Gio.DBusProxyFlags.DO_NOT_AUTO_START_AT_CONSTRUCTION, info,
            spec.busName, spec.objectPath, spec.interfaceName, cancellable,
            (_o, res) => onCreated(() => Gio.DBusProxy.new_for_bus_finish(res)));
    }

    return () => {
        if (stopped)
            return;
        stopped = true;
        cancellable.cancel();
        if (proxy) {
            for (const id of handlers)
                proxy.disconnect(id);
        }
        proxy = null;
    };
}

/**
 * Calls onChange whenever OnBattery changes; the value starts as false (no UPower or no owner = not on battery).
 * Returns stop(): cancels a pending proxy creation and disconnects; onChange is never called after it.
 */
export function watchOnBattery(onChange: (onBattery: boolean) => void, log: Logger,
    opts?: BatteryWatchOptions): () => void {
    return watchProxyValue<boolean>({
        busName: BUS_NAME,
        objectPath: OBJECT_PATH,
        interfaceName: BUS_NAME,
        interfaceXml: `<node><interface name="${BUS_NAME}"><property name="OnBattery" type="b" access="read"/></interface></node>`,
        initial: false,
        read: p => p.get_cached_property('OnBattery')?.unpack() === true,
        unavailable: 'UPower unavailable, assuming AC power',
    }, onChange, log, opts);
}

const DEVICE_IFACE = 'org.freedesktop.UPower.Device';

/**
 * Calls onChange with the display device's charge percentage (0-100), or null when there is no battery, no owner
 * or IsPresent is false. The value starts as null (not reported until a number appears).
 */
export function watchBatteryLevel(onChange: (percent: number | null) => void, log: Logger,
    opts?: BatteryWatchOptions): () => void {
    return watchProxyValue<number | null>({
        busName: BUS_NAME,
        objectPath: `${OBJECT_PATH}/devices/DisplayDevice`,
        interfaceName: DEVICE_IFACE,
        interfaceXml: `<node><interface name="${DEVICE_IFACE}"><property name="Percentage" type="d" access="read"/>`
            + '<property name="IsPresent" type="b" access="read"/></interface></node>',
        initial: null,
        read: p => {
            const present = p.get_cached_property('IsPresent')?.unpack();
            const pct = p.get_cached_property('Percentage')?.unpack();
            return present === true && typeof pct === 'number' && Number.isFinite(pct) ? pct : null;
        },
        unavailable: 'UPower battery level unavailable',
    }, onChange, log, opts);
}
