import {test, assertEqual} from '../harness.js';
import {pausedByWindows, parseWindowPauseMode, parseBatteryPauseMode, PlaybackPolicy, WINDOW_PAUSE_MODES} from '../../src/core/pause-policy.js';
import type {WindowFacts, PausePrefs, WindowPauseMode} from '../../src/core/pause-policy.js';

function win(over: Partial<WindowFacts> = {}): WindowFacts {
    return {
        monitor: 0, onActiveWorkspace: true, showing: true, overrideRedirect: false, desktop: false,
        fullscreen: false, maximized: false, focused: false, ...over,
    };
}

const sorted = (s: Set<number>): number[] => [...s].sort();

test('pausedByWindows: mode x window table', () => {
    const cases: Array<[string, Partial<WindowFacts>, Record<WindowPauseMode, number[]>]> = [
        ['plain focused', {focused: true}, {never: [], fullscreen: [], maximized: [], focused: [0]}],
        ['maximized', {maximized: true}, {never: [], fullscreen: [], maximized: [0], focused: [0]}],
        ['fullscreen', {fullscreen: true}, {never: [], fullscreen: [0], maximized: [0], focused: [0]}],
        ['plain unfocused', {}, {never: [], fullscreen: [], maximized: [], focused: []}],
    ];
    for (const [name, over, expected] of cases) {
        for (const mode of WINDOW_PAUSE_MODES)
            assertEqual(sorted(pausedByWindows([win(over)], mode)), expected[mode], `${name} / ${mode}`);
    }
});

test('pausedByWindows: ineligible windows never pause, in any mode', () => {
    const covering = {maximized: true, fullscreen: true, focused: true};
    const ineligible: Array<[string, Partial<WindowFacts>]> = [
        ['minimized', {showing: false}],
        ['other workspace', {onActiveWorkspace: false}],
        ['override-redirect', {overrideRedirect: true}],
        ['desktop', {desktop: true}],
    ];
    for (const [name, over] of ineligible) {
        for (const mode of WINDOW_PAUSE_MODES)
            assertEqual(sorted(pausedByWindows([win({...covering, ...over})], mode)), [], `${name} / ${mode}`);
    }
});

test('pausedByWindows: monitors are independent, empty list is empty', () => {
    assertEqual(sorted(pausedByWindows([win({maximized: true}), win({monitor: 1, fullscreen: true})], 'maximized')), [0, 1]);
    assertEqual(sorted(pausedByWindows([win({monitor: 1, maximized: true})], 'maximized')), [1]);
    assertEqual(sorted(pausedByWindows([], 'focused')), []);
});

test('parseWindowPauseMode falls back to maximized', () => {
    assertEqual(WINDOW_PAUSE_MODES.map(parseWindowPauseMode), [...WINDOW_PAUSE_MODES]);
    assertEqual(parseWindowPauseMode('bogus'), 'maximized');
    assertEqual(parseWindowPauseMode(undefined), 'maximized');
    assertEqual(parseWindowPauseMode(3), 'maximized');
});

const PREFS: PausePrefs = {
    windows: 'maximized', inOverview: true, onBattery: true,
    batteryMode: 'always', batteryThreshold: 20, onPowerSaver: false,
};

function setup(prefs: PausePrefs = PREFS) {
    const calls: Array<[number, boolean]> = [];
    const policy = new PlaybackPolicy(prefs, (m, p) => calls.push([m, p]));
    return {calls, policy};
}

test('setMonitors sends the current value once per activation', () => {
    const {calls, policy} = setup();
    policy.setMonitors([0]);
    assertEqual(calls, [[0, true]]);
    policy.setMonitors([0]);
    assertEqual(calls, [[0, true]]);
});

test('windows pause only their own monitor, repeats do not resend', () => {
    const {calls, policy} = setup();
    policy.setMonitors([0]);
    policy.setWindows([win({monitor: 1, maximized: true})]);
    assertEqual(calls, [[0, true]]);
    policy.setWindows([win({maximized: true})]);
    assertEqual(calls, [[0, true], [0, false]]);
    policy.setWindows([win({maximized: true})]);
    assertEqual(calls, [[0, true], [0, false]]);
    assertEqual(policy.playing(0), false);
    policy.setWindows([]);
    assertEqual(calls, [[0, true], [0, false], [0, true]]);
    assertEqual(policy.playing(0), true);
});

test('overview and battery pause every active monitor', () => {
    const {calls, policy} = setup();
    policy.setMonitors([0, 1]);
    calls.length = 0;
    policy.setOverview(true);
    assertEqual(calls, [[0, false], [1, false]]);
    calls.length = 0;
    policy.setOverview(false);
    assertEqual(calls, [[0, true], [1, true]]);
    calls.length = 0;
    policy.setOnBattery(true);
    assertEqual(calls, [[0, false], [1, false]]);
});

test('stays paused while another condition holds', () => {
    const {calls, policy} = setup();
    policy.setMonitors([0]);
    policy.setOverview(true);
    policy.setOnBattery(true);
    calls.length = 0;
    policy.setOverview(false);
    assertEqual(calls, []);
    assertEqual(policy.playing(0), false);
    policy.setOnBattery(false);
    assertEqual(calls, [[0, true]]);
});

test('prefs apply immediately and switched-off conditions are ignored', () => {
    const {calls, policy} = setup();
    policy.setMonitors([0]);
    policy.setWindows([win({maximized: true})]);
    calls.length = 0;
    policy.setPrefs({...PREFS, windows: 'fullscreen'});
    assertEqual(calls, [[0, true]]);
    policy.setPrefs({...PREFS, windows: 'never'});
    assertEqual(calls, [[0, true]]);
    policy.setPrefs({...PREFS, windows: 'maximized'});
    assertEqual(calls, [[0, true], [0, false]]);
    policy.setPrefs({...PREFS, onBattery: false});
    policy.setOnBattery(true);
    policy.setOverview(true);
    policy.setPrefs({...PREFS, onBattery: false, inOverview: false, windows: 'never'});
    assertEqual(policy.playing(0), true);
});

test('a monitor that leaves gets no more sends and gets one when it returns', () => {
    const {calls, policy} = setup();
    policy.setMonitors([0, 1]);
    policy.setMonitors([0]);
    calls.length = 0;
    policy.setOverview(true);
    assertEqual(calls, [[0, false]]);
    policy.setMonitors([0, 1]);
    assertEqual(calls, [[0, false], [1, false]]);
});

test('playing() of an unknown monitor follows the decision', () => {
    const {policy} = setup();
    assertEqual(policy.playing(5), true);
    policy.setOnBattery(true);
    assertEqual(policy.playing(5), false);
});

const BELOW: PausePrefs = {...PREFS, batteryMode: 'below', batteryThreshold: 20};

test('below: pauses under the threshold, resumes with 2 points of hysteresis', () => {
    const {calls, policy} = setup(BELOW);
    policy.setMonitors([0]);
    policy.setOnBattery(true);
    policy.setBatteryLevel(50);
    assertEqual(policy.playing(0), true);
    policy.setBatteryLevel(19);
    assertEqual(policy.playing(0), false);
    policy.setBatteryLevel(21);
    assertEqual(policy.playing(0), false);
    policy.setBatteryLevel(22);
    assertEqual(policy.playing(0), true);
    assertEqual(calls, [[0, true], [0, false], [0, true]]);
    policy.setBatteryLevel(21);
    assertEqual(policy.playing(0), true);
    policy.setBatteryLevel(20);
    assertEqual(policy.playing(0), true);
    policy.setBatteryLevel(19);
    assertEqual(policy.playing(0), false);
});

test('below: leaving the battery resumes even when the level is low', () => {
    const {policy} = setup(BELOW);
    policy.setMonitors([0]);
    policy.setOnBattery(true);
    policy.setBatteryLevel(15);
    assertEqual(policy.playing(0), false);
    policy.setOnBattery(false);
    assertEqual(policy.playing(0), true);
    policy.setOnBattery(true);
    assertEqual(policy.playing(0), false);
});

test('below: unknown level does not pause, and never on AC', () => {
    const {policy} = setup(BELOW);
    policy.setMonitors([0]);
    policy.setOnBattery(true);
    policy.setBatteryLevel(null);
    assertEqual(policy.playing(0), true);
    policy.setBatteryLevel(5);
    assertEqual(policy.playing(0), false);
    policy.setBatteryLevel(null);
    assertEqual(policy.playing(0), true);
    policy.setOnBattery(false);
    policy.setBatteryLevel(5);
    assertEqual(policy.playing(0), true);
});

test('below: a threshold change applies at once; always ignores the level', () => {
    const {policy} = setup(BELOW);
    policy.setMonitors([0]);
    policy.setOnBattery(true);
    policy.setBatteryLevel(30);
    assertEqual(policy.playing(0), true);
    policy.setPrefs({...BELOW, batteryThreshold: 40});
    assertEqual(policy.playing(0), false);
    policy.setPrefs({...BELOW, batteryMode: 'always'});
    assertEqual(policy.playing(0), false);
    policy.setBatteryLevel(100);
    assertEqual(policy.playing(0), false);
    policy.setPrefs({...BELOW, onBattery: false});
    assertEqual(policy.playing(0), true);
});

test('power saver profile pauses only when the preference is on', () => {
    const {calls, policy} = setup({...PREFS, onPowerSaver: true});
    policy.setMonitors([0]);
    policy.setPowerSaver(true);
    assertEqual(policy.playing(0), false);
    policy.setPowerSaver(false);
    assertEqual(policy.playing(0), true);
    assertEqual(calls, [[0, true], [0, false], [0, true]]);
    const off = setup(PREFS);
    off.policy.setMonitors([0]);
    off.policy.setPowerSaver(true);
    assertEqual(off.policy.playing(0), true);
    off.policy.setPrefs({...PREFS, onPowerSaver: true});
    assertEqual(off.policy.playing(0), false);
});

test('parseBatteryPauseMode falls back to always', () => {
    assertEqual(parseBatteryPauseMode('below'), 'below');
    assertEqual(parseBatteryPauseMode('always'), 'always');
    assertEqual(parseBatteryPauseMode('x'), 'always');
    assertEqual(parseBatteryPauseMode(undefined), 'always');
});

test('manual pause pauses every monitor and only clears itself', () => {
    const sends: Array<[number, boolean]> = [];
    const prefs: PausePrefs = {
        windows: 'never', inOverview: true, onBattery: false, batteryMode: 'always', batteryThreshold: 20,
        onPowerSaver: false,
    };
    const policy = new PlaybackPolicy(prefs, (m, p) => sends.push([m, p]));
    policy.setMonitors([0, 1]);
    const step = (fn: () => void, expected: Array<[number, boolean]>, label: string): void => {
        sends.length = 0;
        fn();
        assertEqual(JSON.stringify(sends), JSON.stringify(expected), label);
    };
    sends.length = 0;
    step(() => policy.setManualPause(true), [[0, false], [1, false]], 'manual pause on');
    assertEqual(policy.manualPause, true);
    step(() => policy.setManualPause(true), [], 'manual pause repeated');
    step(() => policy.setOverview(true), [], 'overview while manually paused');
    step(() => policy.setManualPause(false), [], 'overview still pauses');
    assertEqual(policy.manualPause, false);
    step(() => policy.setOverview(false), [[0, true], [1, true]], 'overview closes');
});

test('live overview: windows do not pause while the overview is open', () => {
    const {policy} = setup();
    policy.setPrefs({...PREFS, inOverview: false});
    policy.setWindows([win({maximized: true})]);
    assertEqual(policy.playing(0), false);
    policy.setOverview(true);
    assertEqual(policy.playing(0), true);
    policy.setOverview(false);
    assertEqual(policy.playing(0), false);
});

test('live overview: battery, power saver and manual pause still apply', () => {
    const {policy} = setup();
    policy.setPrefs({...PREFS, inOverview: false, onBattery: true, batteryMode: 'always'});
    policy.setOverview(true);
    policy.setOnBattery(true);
    assertEqual(policy.playing(0), false);
    policy.setOnBattery(false);
    policy.setPrefs({...PREFS, inOverview: false, onPowerSaver: true});
    policy.setPowerSaver(true);
    assertEqual(policy.playing(0), false);
    policy.setPowerSaver(false);
    policy.setManualPause(true);
    assertEqual(policy.playing(0), false);
});
