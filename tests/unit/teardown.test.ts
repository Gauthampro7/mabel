import {test, assertEqual} from '../harness.js';
import {runTeardown} from '../../src/core/teardown.js';

test('a throwing step is logged and later steps still run, in order', () => {
    const calls: string[] = [];
    const errors: string[] = [];
    const log = {info: () => {}, warn: () => {}, error: (m: string) => { errors.push(m); }};
    runTeardown([
        ['host', () => { calls.push('host'); throw new Error('boom'); }],
        ['wallpaper', () => { calls.push('wallpaper'); }],
        ['compat', () => { calls.push('compat'); }],
    ], log);
    assertEqual(calls, ['host', 'wallpaper', 'compat']);
    assertEqual(errors.length, 1);
    assertEqual(errors[0]!.includes('host') && errors[0]!.includes('boom'), true);
});
