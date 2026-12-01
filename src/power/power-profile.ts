import type Gio from 'gi://Gio';
import type {Logger} from '../common/log.js';
import {watchProxyValue} from './upower.js';

const NAME = 'org.freedesktop.UPower.PowerProfiles';
const POWER_SAVER = 'power-saver';

/**
 * Calls onChange whenever the power-saver profile turns on or off (UPower's PowerProfiles ActiveProfile on the system
 * bus). Starts as false: no service, no owner or an unknown profile all count as "not power-saver".
 * Returns stop(): onChange is never called after it.
 */
export function watchPowerSaver(onChange: (active: boolean) => void, log: Logger,
    opts?: {connection?: Gio.DBusConnection; busName?: string | null}): () => void {
    return watchProxyValue<boolean>({
        busName: NAME,
        objectPath: '/org/freedesktop/UPower/PowerProfiles',
        interfaceName: NAME,
        interfaceXml: `<node><interface name="${NAME}"><property name="ActiveProfile" type="s" access="read"/></interface></node>`,
        initial: false,
        read: p => p.get_cached_property('ActiveProfile')?.unpack() === POWER_SAVER,
        unavailable: 'Power profiles unavailable, assuming not power-saver',
    }, onChange, log, opts);
}
