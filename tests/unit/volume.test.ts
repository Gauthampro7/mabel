import {test, assertEqual} from '../harness.js';
import {clampVolume, parseVolumeInput} from '../../src/core/volume.js';

test('clampVolume limits to 0..100 and rounds', () => {
    assertEqual(clampVolume(65), 65);
    assertEqual(clampVolume(-3), 0);
    assertEqual(clampVolume(140), 100);
    assertEqual(clampVolume(NaN), 0);
    assertEqual(clampVolume(49.6), 50);
});

test('parseVolumeInput accepts spaces and a trailing %', () => {
    assertEqual(parseVolumeInput(' 65 '), 65);
    assertEqual(parseVolumeInput('65%'), 65);
    assertEqual(parseVolumeInput('140'), 100);
    assertEqual(parseVolumeInput('-5'), 0);
    assertEqual(parseVolumeInput('6.5'), 7);
    assertEqual(parseVolumeInput(''), null);
    assertEqual(parseVolumeInput('abc'), null);
    assertEqual(parseVolumeInput('6a'), null);
});
