export interface MonitorInfo {
    index: number;
    x: number;
    y: number;
    width: number;
    height: number;
    /** Integer or fractional output scale (logical → physical pixels). */
    scale: number;
}

/** v1: only the primary monitor is animated. */
export function activeMonitors(monitors: MonitorInfo[], primaryIndex: number): number[] {
    return monitors.some(mon => mon.index === primaryIndex) ? [primaryIndex] : [];
}
