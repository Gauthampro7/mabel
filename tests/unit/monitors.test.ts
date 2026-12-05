import {test, assert, assertEqual} from '../harness.js';
import {resolveOutputs, stillPlan} from '../../src/core/monitors.js';

const m = (index: number, id = `id${index}`) =>
    ({index, id, name: `Monitor ${index}`, x: index * 1920, y: 0, width: 1920, height: 1080, scale: 1});
const A = 'file:///a.mp4';
const B = 'file:///b.mp4';

test('every monitor plays the main video by default', () => {
    assertEqual([...resolveOutputs([m(0, 'a'), m(1, 'b')], A, {}, 0)], [[0, A], [1, A]]);
});
test('a monitor can have its own file', () => {
    assertEqual([...resolveOutputs([m(0, 'a'), m(1, 'b')], A, {b: B}, 0)], [[0, A], [1, B]]);
});
test('"none" leaves the monitor without output', () => {
    assertEqual([...resolveOutputs([m(0, 'a'), m(1, 'b')], A, {b: 'none'}, 0)], [[0, A]]);
});
test('the primary always plays the main video, whatever was saved for it', () => {
    assertEqual([...resolveOutputs([m(0, 'a'), m(1, 'b')], A, {a: 'none'}, 0)], [[0, A], [1, A]]);
    assertEqual([...resolveOutputs([m(0, 'a'), m(1, 'b')], A, {a: B}, 0)], [[0, A], [1, A]]);
});
test('a saved choice applies again once its monitor is no longer the primary', () => {
    assertEqual([...resolveOutputs([m(0, 'a'), m(1, 'b')], A, {a: 'none', b: B}, 1)], [[1, A]]);
});
test('an empty main video stops everything', () => {
    assertEqual([...resolveOutputs([m(0, 'a'), m(1, 'b')], '', {b: B}, 0)], []);
});
test('a single monitor ignores saved choices', () => {
    assertEqual([...resolveOutputs([m(0, 'a')], A, {a: 'none'}, 0)], [[0, A]]);
});
test('choices of absent monitors are ignored', () => {
    assertEqual([...resolveOutputs([m(0, 'a'), m(1, 'b')], A, {zz: B}, 0)], [[0, A], [1, A]]);
});

const mon = (index: number, x: number, y: number, width: number, height: number, scale = 1) =>
    ({index, id: `id${index}`, name: '', x, y, width, height, scale});

test('stillPlan is single when every monitor shows the same file, "none" counting as the main video', () => {
    const mons = [mon(0, 0, 0, 1920, 1080), mon(1, 1920, 0, 1280, 1024)];
    assertEqual(stillPlan(mons, new Map([[0, A], [1, A]]), A), {kind: 'single', uri: A});
    assertEqual(stillPlan(mons, new Map([[0, A]]), A), {kind: 'single', uri: A});
    assertEqual(stillPlan(mons, new Map([[1, A]]), A), {kind: 'single', uri: A});
});
test('stillPlan spans the logical layout when the files differ; a monitor without output shows the main video', () => {
    const mons = [mon(0, 0, 0, 1920, 1080), mon(1, 1920, 0, 1280, 1024)];
    assertEqual(stillPlan(mons, new Map([[0, A], [1, B]]), A), {kind: 'span', canvasW: 3200, canvasH: 1080, regions: [
        {x: 0, y: 0, w: 1920, h: 1080, uri: A}, {x: 1920, y: 0, w: 1280, h: 1024, uri: B}]});
    assertEqual(stillPlan(mons, new Map([[1, B]]), A).kind, 'span');
});
test('stillPlan scales the canvas by the largest monitor scale', () => {
    const mons = [mon(0, 0, 0, 1280, 720, 2), mon(1, 1280, 0, 1920, 1080, 1)];
    assertEqual(stillPlan(mons, new Map([[0, A], [1, B]]), A), {kind: 'span', canvasW: 6400, canvasH: 2160, regions: [
        {x: 0, y: 0, w: 2560, h: 1440, uri: A}, {x: 2560, y: 0, w: 3840, h: 2160, uri: B}]});
});
test('stillPlan keeps the canvas within 8192 pixels on each side', () => {
    const mons = [mon(0, 0, 0, 3840, 2160, 2), mon(1, 3840, 0, 3840, 2160, 2)];
    const plan = stillPlan(mons, new Map([[0, A], [1, B]]), A);
    assert(plan.kind === 'span' && plan.canvasW <= 8192 && plan.canvasH <= 8192, JSON.stringify(plan));
    assertEqual(plan.kind === 'span' ? plan.regions[1].x : -1, 4096);
});
