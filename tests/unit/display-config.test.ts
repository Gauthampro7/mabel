import GLib from 'gi://GLib';
import {test, assertEqual} from '../harness.js';
import {parseDisplayState} from '../../src/common/display-config.js';

const SIG = '(ua((ssss)a(siiddada{sv})a{sv})a(iiduba(ssss)a{sv})a{sv})';
type Spec = [string, string, string, string];

/** GetCurrentState as the preferences receive it: a real variant, deep-unpacked. */
function state(monitors: Array<{spec: Spec; name?: string}>, logical: Array<{x: number; primary: boolean; spec: Spec}>): unknown {
    const mons = monitors.map(m => [m.spec, [],
        m.name === undefined ? {} : {'display-name': new GLib.Variant('s', m.name)}]);
    const logs = logical.map(l => [l.x, 0, 1.0, 0, l.primary, [l.spec], {}]);
    // Typed loosely on purpose: the test builds the wire shape by hand.
    return (new GLib.Variant(SIG, [1, mons, logs, {}] as never) as GLib.Variant).deepUnpack();
}

const dp1: Spec = ['DP-1', 'DEL', 'U2720Q', 'AAA'];
const hdmi: Spec = ['HDMI-A-1', 'SAM', 'C24', 'BBB'];

test('parses two monitors with names and primary first', () => {
    const s = state([{spec: dp1, name: 'Dell 27"'}, {spec: hdmi, name: 'Samsung 24"'}],
        [{x: 0, primary: false, spec: dp1}, {x: 2560, primary: true, spec: hdmi}]);
    assertEqual(parseDisplayState(s), [
        {id: 'SAM:C24:BBB', name: 'Samsung 24"', primary: true},
        {id: 'DEL:U2720Q:AAA', name: 'Dell 27"', primary: false},
    ]);
});

test('orders the non-primary monitors by x', () => {
    const a: Spec = ['DP-2', 'X', 'Y', '1'];
    const b: Spec = ['DP-3', 'X', 'Y', '2'];
    const s = state([{spec: b, name: 'B'}, {spec: a, name: 'A'}, {spec: dp1, name: 'P'}],
        [{x: 3000, primary: false, spec: b}, {x: 1000, primary: false, spec: a}, {x: 0, primary: true, spec: dp1}]);
    assertEqual(parseDisplayState(s).map(m => m.name), ['P', 'A', 'B']);
});

test('falls back to the connector when display-name is missing', () => {
    const s = state([{spec: dp1}], [{x: 0, primary: true, spec: dp1}]);
    assertEqual(parseDisplayState(s), [{id: 'DEL:U2720Q:AAA', name: 'DP-1', primary: true}]);
});

test('disambiguates identical monitors like the extension', () => {
    const a: Spec = ['DP-1', 'DEL', 'U2720Q', ''];
    const b: Spec = ['DP-2', 'DEL', 'U2720Q', ''];
    const c: Spec = ['DP-3', 'DEL', 'U2720Q', 'S'];
    const d: Spec = ['DP-4', 'DEL', 'U2720Q', 'S'];
    const s = state([{spec: a}, {spec: b}, {spec: c}, {spec: d}], [{x: 0, primary: true, spec: a},
        {x: 10, primary: false, spec: b}, {x: 20, primary: false, spec: c}, {x: 30, primary: false, spec: d}]);
    assertEqual(parseDisplayState(s).map(m => m.id), ['DP-1', 'DP-2', 'DEL:U2720Q:S@DP-3', 'DEL:U2720Q:S@DP-4']);
});

test('skips connected monitors that are switched off', () => {
    const s = state([{spec: dp1, name: 'On'}, {spec: hdmi, name: 'Off'}], [{x: 0, primary: true, spec: dp1}]);
    assertEqual(parseDisplayState(s).map(m => m.name), ['On']);
});

test('garbage returns []', () => {
    for (const bad of [null, undefined, 42, 'x', [], [1], [1, 'a', 'b', {}], {a: 1}, [1, [[1]], [[1]], {}]])
        assertEqual(parseDisplayState(bad), []);
});

test('identical names get the connector', () => {
    const a: Spec = ['Meta-0', 'MetaVendor', 'P', '1'];
    const b: Spec = ['Meta-1', 'MetaVendor', 'P', '2'];
    const s = state([{spec: a, name: 'MetaVendor'}, {spec: b, name: 'MetaVendor'}, {spec: dp1, name: 'Dell'}],
        [{x: 0, primary: true, spec: a}, {x: 10, primary: false, spec: b}, {x: 20, primary: false, spec: dp1}]);
    assertEqual(parseDisplayState(s).map(m => m.name), ['MetaVendor (Meta-0)', 'MetaVendor (Meta-1)', 'Dell']);
});
