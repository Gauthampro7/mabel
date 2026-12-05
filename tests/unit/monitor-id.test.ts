import {test, assertEqual} from '../harness.js';
import {monitorIds} from '../../src/common/monitor-id.js';

const p = (connector: string, serial = '', vendor = 'DEL', product = 'U2720Q') => ({connector, vendor, product, serial});

test('monitorIds uses vendor:product:serial', () => {
    assertEqual(monitorIds([p('DP-1', 'ABC')]), ['DEL:U2720Q:ABC']);
});
test('monitorIds falls back to the connector without a serial', () => {
    assertEqual(monitorIds([p('HDMI-A-1')]), ['HDMI-A-1']);
});
test('monitorIds disambiguates equal ids with the connector', () => {
    assertEqual(monitorIds([p('DP-1', 'X'), p('DP-2', 'X'), p('DP-3', 'Y')]),
        ['DEL:U2720Q:X@DP-1', 'DEL:U2720Q:X@DP-2', 'DEL:U2720Q:Y']);
});
