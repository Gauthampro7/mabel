import type {SpanRegion} from '../common/frames.js';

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

/**
 * Which video each monitor shows (monitor index → URI); a monitor without an entry gets no renderer window.
 * An empty main video stops everything. With a single monitor the saved choices are ignored: a laptop taken off
 * its dock must not stay without video because of a choice made (and only visible) with several monitors.
 * The primary always shows the main video: the main video setting is its video, and the preferences offer no
 * choice for it; a choice saved while the monitor was not the primary counts again once it is not.
 */
export function resolveOutputs(monitors: readonly MonitorInfo[], mainUri: string, choices: MonitorChoices,
    primaryIndex: number): Map<number, string> {
    const out = new Map<number, string>();
    if (mainUri === '')
        return out;
    for (const mon of monitors) {
        const choice = monitors.length > 1 && mon.index !== primaryIndex ? choices[mon.id] : undefined;
        if (choice === NO_VIDEO)
            continue;
        out.set(mon.index, choice !== undefined && choice !== '' ? choice : mainUri);
    }
    return out;
}

/** Largest side of a spanned still frame; GdkPixbuf and the GPU texture stay reasonable below it. */
const MAX_SPAN_SIDE = 8192;

export type StillPlan = {kind: 'single'; uri: string} | {kind: 'span'; canvasW: number; canvasH: number; regions: SpanRegion[]};

/**
 * The still frame for the desktop background. Mutter draws a `spanned` picture over the whole logical layout
 * (origin 0,0 up to the far edges of the monitors), so a region is the monitor's logical rectangle times one
 * canvas scale: the largest monitor scale (sharp on the HiDPI monitor), lowered to fit MAX_SPAN_SIDE. When every
 * monitor shows the same file a single frame (`zoom`, as with one monitor) is enough. A monitor without output
 * ("no video") shows the main video.
 */
export function stillPlan(monitors: readonly MonitorInfo[], outputs: ReadonlyMap<number, string>, mainUri: string):
    StillPlan {
    const shown = monitors.map(m => outputs.get(m.index) ?? mainUri);
    if (shown.every(u => u === shown[0]))
        return {kind: 'single', uri: shown[0] ?? mainUri};
    const width = Math.max(...monitors.map(m => m.x + m.width));
    const height = Math.max(...monitors.map(m => m.y + m.height));
    const k = Math.min(Math.max(...monitors.map(m => m.scale)), MAX_SPAN_SIDE / width, MAX_SPAN_SIDE / height);
    return {
        kind: 'span',
        canvasW: Math.round(width * k),
        canvasH: Math.round(height * k),
        regions: monitors.map((m, i) => ({x: Math.round(m.x * k), y: Math.round(m.y * k),
            w: Math.round(m.width * k), h: Math.round(m.height * k), uri: shown[i]})),
    };
}
