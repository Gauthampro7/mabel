import {test, assertEqual} from '../harness.js';
import {intervalsInWindows, medianUs, summarize, scenarioVerdict, formatSummary} from '../frame-probe/stats.js';

test('intervals only between stamps inside the same window', () => {
    // 0 is before the window: the gap 0→100000 crosses its start and must not count.
    assertEqual(intervalsInWindows([0, 100_000, 116_667, 133_334, 300_000, 316_667],
        [{start: 50_000, end: 140_000}, {start: 290_000, end: 320_000}]),
        [16_667, 16_667, 16_667]);
});
test('idle gap at the end of a window adds nothing', () => {
    assertEqual(intervalsInWindows([10, 20, 500], [{start: 0, end: 400}]), [10]);
});
test('overlapping windows are independent: a stamp inside both counts in each', () => {
    // 150 is in both windows: it pairs with 100 in the first and with 200 in the second; 100→200 never pairs.
    assertEqual(intervalsInWindows([100, 150, 200], [{start: 90, end: 160}, {start: 140, end: 210}]), [50, 50]);
});
test('late means strictly more than 1.5 periods', () => {
    const s = summarize([16_667, 25_000, 25_001, 50_000], 16_667);
    assertEqual([s.intervals, s.late, s.latePct], [4, 2, 50]);
    assertEqual(s.maxMs, 50);
});
test('nearest-rank percentiles', () => {
    const xs = Array.from({length: 100}, (_, i) => (i + 1) * 1000); // 1..100 ms
    const s = summarize(xs, 16_667);
    assertEqual([s.p95Ms, s.p99Ms], [95, 99]);
});
test('empty capture summarizes to zeros', () => {
    assertEqual(summarize([], 16_667), {intervals: 0, late: 0, latePct: 0, p95Ms: 0, p99Ms: 0, maxMs: 0});
});
test('rule A: mabel may exceed base by up to 1 point', () => {
    const base = {...summarize([], 16_667), intervals: 400, late: 4, latePct: 1};
    assertEqual(scenarioVerdict(base, {...base, latePct: 2}), 'PASS');
    assertEqual(scenarioVerdict(base, {...base, latePct: 2.1}), 'FAIL');
});
test('no data on either side is a failure, never a pass', () => {
    const some = {...summarize([], 16_667), intervals: 400};
    assertEqual(scenarioVerdict(summarize([], 16_667), some), 'FAIL (no data)');
    assertEqual(scenarioVerdict(some, summarize([], 16_667)), 'FAIL (no data)');
});
test('median of intervals estimates the frame period', () => {
    assertEqual(medianUs([16_000, 17_000, 16_667, 50_000, 16_500]), 16_667);
    assertEqual(medianUs([]), 0);
});
test('summary line format', () => {
    assertEqual(formatSummary('overview', 'base', summarize([16_667, 40_000], 16_667)),
        'overview base intervals=2 late=1 latePct=50.0 p95=40.0ms p99=40.0ms max=40.0ms');
});
