import {test, assertEqual} from '../harness.js';
import {parseFitMode} from '../../src/common/fit-mode.js';

test('parseFitMode accepts the four modes and falls back to fill', () => {
    for (const m of ['fill', 'fit', 'stretch', 'original'])
        assertEqual(parseFitMode(m), m);
    assertEqual(parseFitMode(''), 'fill');
    assertEqual(parseFitMode('FIT'), 'fill');
});
