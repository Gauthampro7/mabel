import {monitorIds} from './monitor-id.js';

/** A monitor as the preferences list it: `id` matches the one the extension computes for the same monitor. */
export interface DisplayMonitor {
    id: string;
    name: string;
    primary: boolean;
}

type Spec = [string, string, string, string];

function isSpec(v: unknown): v is Spec {
    return Array.isArray(v) && v.length === 4 && v.every(s => typeof s === 'string');
}

/** A property value from an a{sv}: a GLib.Variant after deepUnpack(), or already plain. */
function propString(props: unknown, key: string): string {
    if (typeof props !== 'object' || props === null)
        return '';
    let v = (props as Record<string, unknown>)[key];
    if (typeof v === 'object' && v !== null && typeof (v as {unpack?: unknown}).unpack === 'function')
        v = (v as {unpack: () => unknown}).unpack();
    return typeof v === 'string' ? v : '';
}

/**
 * The monitors in use from org.gnome.Mutter.DisplayConfig.GetCurrentState, deep-unpacked
 * (`(ua((ssss)a(siiddada{sv})a{sv})a(iiduba(ssss)a{sv})a{sv})`): primary first, then left to right. Each logical
 * monitor counts once, named by its first physical monitor (like the extension does for a mirror); a connected
 * monitor that is switched off has no logical monitor and is left out. Repeated names get the connector.
 * Anything malformed gives [].
 */
export function parseDisplayState(state: unknown): DisplayMonitor[] {
    if (!Array.isArray(state) || state.length < 3 || !Array.isArray(state[1]) || !Array.isArray(state[2]))
        return [];
    const names = new Map<string, string>();
    for (const m of state[1] as unknown[]) {
        if (!Array.isArray(m) || !isSpec(m[0]))
            return [];
        names.set(m[0][0], propString(m[2], 'display-name'));
    }
    const used: Array<{spec: Spec; x: number; primary: boolean}> = [];
    for (const l of state[2] as unknown[]) {
        if (!Array.isArray(l) || l.length < 6 || typeof l[0] !== 'number' || typeof l[4] !== 'boolean' ||
            !Array.isArray(l[5]))
            return [];
        const first: unknown = l[5][0];
        if (!isSpec(first))
            return [];
        used.push({spec: first, x: l[0], primary: l[4]});
    }
    used.sort((a, b) => Number(b.primary) - Number(a.primary) || a.x - b.x);
    const ids = monitorIds(used.map(u => ({connector: u.spec[0], vendor: u.spec[1], product: u.spec[2], serial: u.spec[3]})));
    const plain = used.map(u => names.get(u.spec[0]) || u.spec[0]);
    // Two monitors of the same model share a name: the connector tells the rows apart.
    return used.map((u, i) => ({id: ids[i],
        name: plain.indexOf(plain[i]) !== plain.lastIndexOf(plain[i]) ? `${plain[i]} (${u.spec[0]})` : plain[i],
        primary: u.primary}));
}
