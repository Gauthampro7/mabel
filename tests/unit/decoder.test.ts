import {test, assert} from '../harness.js';
import {isVideoDecoderKlass, isHardwareKlass} from '../../src/common/decoder.js';

test('decoder klass classification', () => {
    assert(isVideoDecoderKlass('Codec/Decoder/Video/Hardware'));
    assert(isVideoDecoderKlass('Codec/Decoder/Video'));
    assert(isVideoDecoderKlass('Decoder/Video'));
    assert(!isVideoDecoderKlass('Generic/Bin/Decoder'));
    assert(!isVideoDecoderKlass('Codec/Decoder/Audio'));
    assert(isHardwareKlass('Codec/Decoder/Video/Hardware'));
    assert(!isHardwareKlass('Codec/Decoder/Video'));
    assert(!isHardwareKlass('Codec/Decoder/Video/HardwareX'));
});
