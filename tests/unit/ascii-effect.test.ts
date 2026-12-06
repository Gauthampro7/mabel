import Gio from 'gi://Gio';
import Gst from 'gi://Gst?version=1.0';
import {test, assert, assertEqual} from '../harness.js';
import {glAvailable, makeGlClip, settle} from '../fixtures/gl.js';
import {asciiGeometry, ASCII_DEFAULTS} from '../../src/common/ascii.js';
import {AsciiBin, ASCII_SHADER_NAME, loadAsciiShader} from '../../src/renderer/ascii-effect.js';
import {MissingElementError} from '../../src/renderer/sources/source.js';

const clipUri = (pattern: string): string => Gio.File.new_for_path(makeGlClip(`${pattern}.webm`, 30, 64, 48, pattern)).get_uri();

function sinkSize(sink: Gst.Element): string {
    const s = sink.get_static_pad('sink')!.get_current_caps()?.get_structure(0);
    return s ? `${s.get_int('width')[1]}x${s.get_int('height')[1]}` : 'none';
}

function playbinWith(uri: string, sink: Gst.Element): {p: Gst.Element; ascii: AsciiBin} {
    const ascii = AsciiBin.create(sink, loadAsciiShader());
    const p = Gst.ElementFactory.make('playbin', null)!;
    p.set_property('uri', uri);
    p.set_property('flags', 0x1); // video only
    p.set_property('video-sink', ascii.bin);
    return {p, ascii};
}

test('loadAsciiShader reads the shipped shader', () => {
    const src = loadAsciiShader();
    assert(src.includes('uniform float cell;'), 'cell uniform');
    assert(src.includes('uniform float glow;') && src.includes('uniform float dark;'), 'glow/dark uniforms');
    assert(src.includes('floor(v_texcoord * res) + 0.5'), 'pixel-centre snap');
});

test('AsciiBin renders at the geometry size after a READY cycle', () => {
    if (!glAvailable())
        return;
    const sink = Gst.ElementFactory.make('fakesink', null)!;
    const {p, ascii} = playbinWith(clipUri('white'), sink);
    try {
        p.set_state(Gst.State.PAUSED);
        assertEqual(settle(p), Gst.State.PAUSED);
        assertEqual(sinkSize(sink), '64x48', 'open caps pass the video size through');
        // stretch: fill never upscales (frameLayout), so the output would stay 64x48.
        const g = asciiGeometry('stretch', 64, 48, 128, 96, 8);
        ascii.setGeometry(g);
        ascii.setUniforms(ASCII_DEFAULTS);
        p.set_state(Gst.State.READY);
        p.set_state(Gst.State.PAUSED);
        assertEqual(settle(p), Gst.State.PAUSED);
        assertEqual(sinkSize(sink), '128x96');
    } finally {
        p.set_state(Gst.State.NULL);
    }
});

test('AsciiBin output is characters, not the flat video', () => {
    if (!glAvailable())
        return;
    const sink = Gst.parse_bin_from_description('gldownload ! appsink name=out caps=video/x-raw,format=RGBA', true);
    const {p, ascii} = playbinWith(clipUri('white'), sink);
    const appsink = sink.get_by_name('out')!;
    try {
        ascii.setGeometry(asciiGeometry('fill', 64, 48, 64, 48, 8));
        ascii.setUniforms({cellPx: 8, glow: 0, darkCharacters: true});
        p.set_state(Gst.State.PAUSED);
        assertEqual(settle(p), Gst.State.PAUSED);
        const sample = (appsink as unknown as {emit(signal: string): Gst.Sample | null}).emit('pull-preroll')!;
        const [ok, map] = sample.get_buffer()!.map(Gst.MapFlags.READ);
        assert(ok, 'map');
        let dark = 0, bright = 0;
        for (let i = 0; i < 64 * 48; i++) {
            const luma = (map.data[i * 4] + map.data[i * 4 + 1] + map.data[i * 4 + 2]) / 3 / 255;
            if (luma < 0.1)
                dark++;
            else if (luma > 0.6)
                bright++;
        }
        sample.get_buffer()!.unmap(map);
        assert(dark > 64 && bright > 64, `glyphs on a background (dark=${dark}, bright=${bright})`);
    } finally {
        p.set_state(Gst.State.NULL);
    }
});

test('AsciiBin.create throws MissingElementError for a missing GL element', () => {
    const sink = Gst.ElementFactory.make('fakesink', null)!;
    let err: unknown = null;
    try {
        AsciiBin.create(sink, 'void main() {}', (name: string) => (name === 'glshader' ? null : Gst.ElementFactory.make(name, null)));
    } catch (e) {
        err = e;
    }
    assert(err instanceof MissingElementError, String(err));
    assertEqual((err as MissingElementError).element, 'glshader');
});

test('AsciiBin names its shader element', () => {
    if (!glAvailable())
        return;
    const ascii = AsciiBin.create(Gst.ElementFactory.make('fakesink', null)!, loadAsciiShader());
    assert(ascii.bin.get_by_name(ASCII_SHADER_NAME) !== null);
});
