/** What a physical monitor reports about itself (EDID data and the connector it is plugged into). */
export interface PhysicalMonitor {
    connector: string;
    vendor: string;
    product: string;
    serial: string;
}

/**
 * Stable ids for the connected monitors, in input order. A monitor keeps its id when it moves to another port or
 * comes back after an unplug, as long as it reports a serial; without one the connector is the only stable handle.
 * Two monitors that still end up with the same id (identical models without a serial in EDID) get the connector
 * appended, so every connected monitor has a distinct id. The extension and the preferences must compute ids the
 * same way, so both use this function.
 */
export function monitorIds(list: readonly PhysicalMonitor[]): string[] {
    const base = list.map(m => (m.serial !== '' ? `${m.vendor}:${m.product}:${m.serial}` : m.connector));
    return base.map((id, i) => (base.indexOf(id) !== base.lastIndexOf(id) ? `${id}@${list[i].connector}` : id));
}
