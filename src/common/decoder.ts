/** True for GStreamer element klasses of video decoders (e.g. 'Codec/Decoder/Video/Hardware'). */
export function isVideoDecoderKlass(klass: string): boolean {
    const seg = klass.split('/');
    for (let i = 0; i + 1 < seg.length; i++) {
        if (seg[i] === 'Decoder' && seg[i + 1] === 'Video')
            return true;
    }
    return false;
}

/** True when the klass carries the exact 'Hardware' segment. */
export function isHardwareKlass(klass: string): boolean {
    return klass.split('/').includes('Hardware');
}
