import {test, assertEqual} from '../harness.js';
import {ResumeClock, parseResumeMode} from '../../src/core/resume-clock.js';
import {PlaybackPolicy} from '../../src/core/pause-policy.js';
import type {PausePrefs, WindowFacts} from '../../src/core/pause-policy.js';

const MIN = 60_000;

function setup() {
    const t = {now: 0};
    return {t, clock: new ResumeClock(() => t.now)};
}

test('continue never restarts, however long the pause', () => {
    const {t, clock} = setup();
    clock.setMode('continue', 5);
    clock.paused(0);
    t.now += 60 * MIN;
    assertEqual(clock.resumed(0), false);
});

test('restart: threshold is inclusive', () => {
    const {t, clock} = setup();
    clock.setMode('restart', 5);
    clock.paused(0);
    t.now += 4 * MIN + 59_999;
    assertEqual(clock.resumed(0), false);
    clock.paused(0);
    t.now += 5 * MIN;
    assertEqual(clock.resumed(0), true);
});

test('paused(since) uses the given instant', () => {
    const {t, clock} = setup();
    clock.setMode('restart', 5);
    t.now = 10 * MIN;
    clock.paused(0, 2 * MIN);
    assertEqual(clock.resumed(0), true);
    clock.paused(0, 8 * MIN);
    assertEqual(clock.resumed(0), false);
});

test('resumed without paused is false; resumed consumes the pause', () => {
    const {t, clock} = setup();
    clock.setMode('restart', 1);
    assertEqual(clock.resumed(0), false);
    clock.paused(0);
    t.now += 10 * MIN;
    assertEqual(clock.resumed(0), true);
    assertEqual(clock.resumed(0), false);
});

test('a second paused keeps the first instant; monitors are independent', () => {
    const {t, clock} = setup();
    clock.setMode('restart', 5);
    clock.paused(0);
    t.now += 3 * MIN;
    clock.paused(0);
    clock.paused(1);
    t.now += 2 * MIN;
    assertEqual(clock.resumed(0), true);
    assertEqual(clock.resumed(1), false);
});

test('setMode applies to pauses in progress; forget discards', () => {
    const {t, clock} = setup();
    clock.setMode('continue', 5);
    clock.paused(0);
    clock.paused(1);
    t.now += 10 * MIN;
    clock.setMode('restart', 5);
    assertEqual(clock.resumed(0), true);
    clock.forget(1);
    assertEqual(clock.resumed(1), false);
});

test('a clock that goes backwards never restarts', () => {
    const {t, clock} = setup();
    clock.setMode('restart', 0);
    t.now = 100 * MIN;
    clock.paused(0);
    t.now = 50 * MIN;
    assertEqual(clock.resumed(0), false);
});

test('parseResumeMode falls back to continue', () => {
    assertEqual(parseResumeMode('restart'), 'restart');
    assertEqual(parseResumeMode('continue'), 'continue');
    assertEqual(parseResumeMode('x'), 'continue');
    assertEqual(parseResumeMode(null), 'continue');
});

test('pausedSince reports the start of the current pause; wouldRestart does not consume it', () => {
    const {t, clock} = setup();
    clock.setMode('restart', 5);
    assertEqual(clock.pausedSince(0), null);
    t.now = 1000;
    clock.paused(0);
    t.now = 1000 + 5 * MIN;
    assertEqual(clock.pausedSince(0), 1000);
    assertEqual(clock.wouldRestart(0), true);
    assertEqual(clock.wouldRestart(0), true);
    assertEqual(clock.resumed(0), true);
    assertEqual(clock.pausedSince(0), null);
    assertEqual(clock.wouldRestart(0), false);
});

// The clock driven through the real policy, the way extension.ts does it across a lock/unlock.
const win = (f: WindowFacts): WindowFacts => f;
const FACTS: WindowFacts = {
    monitor: 0, onActiveWorkspace: true, showing: true, overrideRedirect: false, desktop: false,
    fullscreen: false, maximized: true, focused: false,
};
const PREFS: PausePrefs = {windows: 'maximized', inOverview: true, onBattery: false, batteryMode: 'always',
    batteryThreshold: 20, onPowerSaver: false};

function session(t: {now: number}, clock: ResumeClock, windows: WindowFacts[], observersFirst: boolean,
    restarts: boolean[]): PlaybackPolicy {
    const policy = new PlaybackPolicy(PREFS, (m, playing) => {
        if (playing)
            restarts.push(clock.resumed(m));
        else
            clock.paused(m);
    });
    if (observersFirst) {
        policy.setWindows(windows);
        policy.setMonitors([0]);
    } else {
        policy.setMonitors([0]);
        policy.setWindows(windows);
    }
    return policy;
}

/** Disable at `lockAt`, enable at `unlockAt` with `windowsAtUnlock`; returns what the resume decided later. */
function lockCycle(observersFirst: boolean, pausedBeforeLock: boolean, unlockAfterMin: number,
    windowsAtUnlock: WindowFacts[], closeAfterMin: number | null): {atEnable: boolean; later: boolean | null} {
    const t = {now: 0};
    const oldClock = new ResumeClock(() => t.now);
    oldClock.setMode('restart', 5);
    if (pausedBeforeLock)
        oldClock.paused(0, -10 * MIN);
    t.now = 0;
    const pausedAtMs = oldClock.pausedSince(0) ?? t.now; // disable()
    t.now += unlockAfterMin * MIN;
    const clock = new ResumeClock(() => t.now); // enable()
    clock.setMode('restart', 5);
    clock.paused(0, pausedAtMs);
    const atEnable = clock.wouldRestart(0);
    const restarts: boolean[] = [];
    const policy = session(t, clock, windowsAtUnlock, observersFirst, restarts);
    if (closeAfterMin === null)
        return {atEnable, later: restarts.length > 0 ? restarts[restarts.length - 1] : null};
    t.now += closeAfterMin * MIN;
    policy.setWindows([]);
    return {atEnable, later: restarts[restarts.length - 1] ?? null};
}

test('lock: a pause already running before the lock keeps its start', () => {
    // Maximized for 10 min, locked 1 min, unlocked with the window gone: 11 min >= 5 -> restart.
    const r = lockCycle(true, true, 1, [], null);
    assertEqual(r.atEnable, true);
});

test('lock: the first send after unlock carries the real window state (observers before monitors)', () => {
    // Locked 4 min (< 5), unlocked with a maximized window, closed 2 min later: 6 min paused -> restart.
    const good = lockCycle(true, false, 4, [win(FACTS)], 2);
    assertEqual(good.atEnable, false);
    assertEqual(good.later, true);
    // The old order (monitors first) sends a stray true that consumes the lock pause: no restart.
    const bad = lockCycle(false, false, 4, [win(FACTS)], 2);
    assertEqual(bad.later, false);
});
