import {test, assert, assertEqual} from '../harness.js';
import {Fader} from '../../src/renderer/fader.js';

function rig() {
    const applied: number[] = [];
    let fn: (() => void) | null = null;
    let created = 0;
    const fader = new Fader(v => applied.push(v), (_ms, f) => {
        created++;
        fn = f;
        return () => { if (fn === f) fn = null; };
    });
    return {fader, applied, get active() { return fn !== null; }, get created() { return created; },
        step(n = 1) { for (let i = 0; i < n; i++) fn?.(); }};
}

test('fadeTo(1) from 0 takes 25 monotonic steps ending exactly at 1', () => {
    const r = rig(); let done = 0;
    r.fader.fadeTo(1, () => { done++; });
    assert(r.fader.fading);
    r.step(25);
    assertEqual(r.applied.length, 25);
    for (let i = 1; i < r.applied.length; i++)
        assert(r.applied[i] > r.applied[i - 1], `step ${i}`);
    assertEqual(r.applied[24], 1);
    assertEqual([done, r.active, r.fader.fading, r.fader.level], [1, false, false, 1]);
});
test('fadeTo(0.5) ends with apply(0.125)', () => {
    const r = rig();
    r.fader.fadeTo(0.5); r.step(25);
    assertEqual(r.applied[r.applied.length - 1], 0.125);
});
test('same target in flight keeps the timing and replaces onDone', () => {
    const r = rig(); const calls: string[] = [];
    r.fader.fadeTo(1, () => calls.push('a'));
    r.step(10);
    r.fader.fadeTo(1, () => calls.push('b'));
    r.step(14);
    assertEqual(calls, []);
    r.step(1);
    assertEqual([calls, r.applied.length, r.created], [['b'], 25, 1]);
});
test('a new target restarts from the current level without a jump; old onDone never runs', () => {
    const r = rig(); const calls: string[] = [];
    r.fader.fadeTo(1); r.step(10);
    // now level 0.4; head back to 0
    r.fader.fadeTo(0, () => calls.push('a'));
    r.step(10);
    r.fader.fadeTo(1);
    r.step(25);
    assertEqual(calls, []);
    for (let i = 1; i < r.applied.length; i++)
        assert(Math.abs(Math.cbrt(r.applied[i]) - Math.cbrt(r.applied[i - 1])) <= 1 / 25 + 1e-9, `jump at ${i}`);
    assertEqual(r.fader.level, 1);
});
test('fadeTo the current level while idle calls onDone synchronously and creates no timer', () => {
    const r = rig(); let done = 0;
    r.fader.fadeTo(0, () => { done++; });
    assertEqual([done, r.created, r.applied.length], [1, 0, 0]);
});
test('jump cancels the fade without onDone and applies now', () => {
    const r = rig(); let done = 0;
    r.fader.fadeTo(1, () => { done++; });
    r.step(5);
    r.fader.jump(0.3);
    assertEqual(r.applied[r.applied.length - 1], 0.3 ** 3);
    r.step(30);
    assertEqual([done, r.fader.fading, r.fader.level], [0, false, 0.3]);
});
test('dispose stops all apply calls', () => {
    const r = rig();
    r.fader.fadeTo(1); r.step(3);
    const n = r.applied.length;
    r.fader.dispose();
    r.step(5);
    r.fader.jump(0.5);
    r.fader.fadeTo(0);
    assertEqual(r.applied.length, n);
});
test('jump clamps to 0..1', () => {
    const r = rig();
    r.fader.jump(2);
    assertEqual(r.fader.level, 1);
    r.fader.jump(-1);
    assertEqual(r.fader.level, 0);
});
