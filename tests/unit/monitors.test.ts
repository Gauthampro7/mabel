import {test, assertEqual} from '../harness.js';
import {activeMonitors, resolveOutputs} from '../../src/core/monitors.js';

const m = (index: number, id = `id${index}`) =>
    ({index, id, name: `Monitor ${index}`, x: index * 1920, y: 0, width: 1920, height: 1080, scale: 1});
const A = 'file:///a.mp4';
const B = 'file:///b.mp4';

test('activeMonitors returns only the primary', () => {
    assertEqual(activeMonitors([m(0), m(1)], 1), [1]);
});
test('activeMonitors follows primary', () => {
    assertEqual(activeMonitors([m(0), m(1)], 0), [0]);
});
test('activeMonitors is empty when primary is missing', () => {
    assertEqual(activeMonitors([], 0), []);
});

test('every monitor plays the main video by default', () => {
    assertEqual([...resolveOutputs([m(0, 'a'), m(1, 'b')], A, {})], [[0, A], [1, A]]);
});
test('a monitor can have its own file', () => {
    assertEqual([...resolveOutputs([m(0, 'a'), m(1, 'b')], A, {b: B})], [[0, A], [1, B]]);
});
test('"none" leaves the monitor without output', () => {
    assertEqual([...resolveOutputs([m(0, 'a'), m(1, 'b')], A, {b: 'none'})], [[0, A]]);
});
test('the primary can be "none" too', () => {
    assertEqual([...resolveOutputs([m(0, 'a'), m(1, 'b')], A, {a: 'none'})], [[1, A]]);
});
test('an empty main video stops everything', () => {
    assertEqual([...resolveOutputs([m(0, 'a'), m(1, 'b')], '', {b: B})], []);
});
test('a single monitor ignores saved choices', () => {
    assertEqual([...resolveOutputs([m(0, 'a')], A, {a: 'none'})], [[0, A]]);
});
test('choices of absent monitors are ignored', () => {
    assertEqual([...resolveOutputs([m(0, 'a'), m(1, 'b')], A, {zz: B})], [[0, A], [1, A]]);
});
