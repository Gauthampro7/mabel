export interface MonitorInfo {
    index: number;
    /** Stable id of the physical monitor (see common/monitor-id.ts); '' when unknown. */
    id: string;
    /** Human readable name (e.g. "Dell U2720Q"); '' when unknown. */
    name: string;
    x: number;
    y: number;
    width: number;
    height: number;
    /** Integer or fractional output scale (logical → physical pixels). */
    scale: number;
}

/** Value of the `monitor-videos` setting: monitor id → NO_VIDEO or a video URI. Absent id = the main video. */
export type MonitorChoices = Record<string, string>;

export const NO_VIDEO = 'none';

/** v1: only the primary monitor is animated. */
export function activeMonitors(monitors: MonitorInfo[], primaryIndex: number): number[] {
    return monitors.some(mon => mon.index === primaryIndex) ? [primaryIndex] : [];
}

/**
 * Which video each monitor shows (monitor index → URI); a monitor without an entry gets no renderer window.
 * An empty main video stops everything. With a single monitor the saved choices are ignored: a laptop taken off
 * its dock must not stay without video because of a choice made (and only visible) with several monitors.
 */
export function resolveOutputs(monitors: readonly MonitorInfo[], mainUri: string, choices: MonitorChoices):
    Map<number, string> {
    const out = new Map<number, string>();
    if (mainUri === '')
        return out;
    for (const mon of monitors) {
        const choice = monitors.length > 1 ? choices[mon.id] : undefined;
        if (choice === NO_VIDEO)
            continue;
        out.set(mon.index, choice !== undefined && choice !== '' ? choice : mainUri);
    }
    return out;
}
