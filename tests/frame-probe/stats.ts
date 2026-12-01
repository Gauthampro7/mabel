// Pure statistics for the criterion-1 frame probe. Times are microseconds
// (GLib.get_monotonic_time()); summaries are reported in milliseconds.

export interface CaptureWindow { start: number; end: number }

/** Intervals between consecutive stamps that both fall inside the same window. `stamps` is sorted. */
export function intervalsInWindows(stamps: number[], windows: CaptureWindow[]): number[] {
    const out: number[] = [];
    for (const w of windows) {
        let prev: number | null = null;
        for (const t of stamps) {
            if (t < w.start || t > w.end)
                continue;
            if (prev !== null)
                out.push(t - prev);
            prev = t;
        }
    }
    return out;
}

export function medianUs(values: number[]): number {
    if (values.length === 0)
        return 0;
    const s = [...values].sort((a, b) => a - b);
    const mid = s.length >> 1;
    return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export interface Summary {
    intervals: number;
    late: number;
    latePct: number;
    p95Ms: number;
    p99Ms: number;
    maxMs: number;
}

const round1 = (x: number): number => Math.round(x * 10) / 10;

function nearestRank(sorted: number[], pct: number): number {
    return sorted[Math.max(0, Math.ceil(pct * sorted.length / 100) - 1)]!;
}

export function summarize(intervalsUs: number[], periodUs: number): Summary {
    const n = intervalsUs.length;
    if (n === 0)
        return {intervals: 0, late: 0, latePct: 0, p95Ms: 0, p99Ms: 0, maxMs: 0};
    const sorted = [...intervalsUs].sort((a, b) => a - b);
    const late = sorted.filter(v => v > 1.5 * periodUs).length;
    return {
        intervals: n,
        late,
        latePct: round1(100 * late / n),
        p95Ms: round1(nearestRank(sorted, 95) / 1000),
        p99Ms: round1(nearestRank(sorted, 99) / 1000),
        maxMs: round1(sorted[n - 1]! / 1000),
    };
}

export type Verdict = 'PASS' | 'FAIL' | 'FAIL (no data)';

/** Rule A: with Mabel, the late-interval percentage may exceed the baseline by at most `marginPts`. */
export function scenarioVerdict(base: Summary, mabel: Summary, marginPts = 1): Verdict {
    if (base.intervals === 0 || mabel.intervals === 0)
        return 'FAIL (no data)';
    return mabel.latePct <= base.latePct + marginPts ? 'PASS' : 'FAIL';
}

export function formatSummary(scenario: string, condition: 'base' | 'mabel', s: Summary): string {
    return `${scenario} ${condition} intervals=${s.intervals} late=${s.late} latePct=${s.latePct.toFixed(1)} p95=${s.p95Ms.toFixed(1)}ms p99=${s.p99Ms.toFixed(1)}ms max=${s.maxMs.toFixed(1)}ms`;
}
