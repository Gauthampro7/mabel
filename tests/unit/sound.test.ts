import {test, assert, assertEqual} from '../harness.js';
import {soundOutput, shouldMute} from '../../src/core/sound.js';

test('soundOutput and shouldMute', () => {
    const on = {enabled: true, volumePercent: 50, muteWithOtherAudio: true};
    assertEqual(JSON.stringify(soundOutput(on, 1)), JSON.stringify({monitor: 1, volume: 0.5}));
    assertEqual(soundOutput({...on, enabled: false}, 1).monitor, -1);
    assertEqual(soundOutput({...on, volumePercent: 140}, 0).volume, 1);
    assertEqual(soundOutput({...on, volumePercent: -3}, 0).volume, 0);
    assertEqual(soundOutput({...on, volumePercent: NaN}, 0).volume, 0);
    assert(shouldMute(on, true));
    assert(!shouldMute(on, false));
    assert(!shouldMute({...on, muteWithOtherAudio: false}, true));
});
