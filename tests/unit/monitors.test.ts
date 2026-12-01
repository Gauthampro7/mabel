import {test, assertEqual} from '../harness.js';
import {activeMonitors} from '../../src/core/monitors.js';

const m = (index: number) => ({index, x: index * 1920, y: 0, width: 1920, height: 1080, scale: 1});
test('activeMonitors returns only the primary', () => {
    assertEqual(activeMonitors([m(0), m(1)], 1), [1]);
});
test('activeMonitors follows primary', () => {
    assertEqual(activeMonitors([m(0), m(1)], 0), [0]);
});
test('activeMonitors is empty when primary is missing', () => {
    assertEqual(activeMonitors([], 0), []);
});
