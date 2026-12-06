import Gio from 'gi://Gio';
import Gst from 'gi://Gst?version=1.0';
import {test, assert, assertEqual} from '../harness.js';
import {glAvailable, makeGlClip, settle} from '../fixtures/gl.js';
import {asciiGeometry, ASCII_DEFAULTS, type AsciiSettings} from '../../src/common/ascii.js';
import {AsciiBin, ASCII_BLOOM_NAME, ASCII_SHADER_NAME, loadAsciiShader, type AsciiShaders}
    from '../../src/renderer/ascii-effect.js';
import {MissingElementError} from '../../src/renderer/sources/source.js';

const clipUri = (pattern: string, w = 64, h = 48): string =>
    Gio.File.new_for_path(makeGlClip(`${pattern}-${w}x${h}.webm`, 30, w, h, pattern)).get_uri();

function sinkSize(sink: Gst.Element): string {
    const s = sink.get_static_pad('sink')!.get_current_caps()?.get_structure(0);
    return s ? `${s.get_int('width')[1]}x${s.get_int('height')[1]}` : 'none';
}

function playbinWith(uri: string, sink: Gst.Element, shaders: AsciiShaders = loadAsciiShader()):
    {p: Gst.Element; ascii: AsciiBin} {
    const ascii = AsciiBin.create(sink, shaders);
    const p = Gst.ElementFactory.make('playbin', null)!;
    p.set_property('uri', uri);
    p.set_property('flags', 0x1); // video only
    p.set_property('video-sink', ascii.bin);
    return {p, ascii};
}

/** The first frame of a w×h clip of `pattern` through the ASCII chain at the same size, as RGBA bytes. */
function renderRgba(pattern: string, w: number, h: number, s: AsciiSettings, shaders = loadAsciiShader()): Uint8Array {
    const sink = Gst.parse_bin_from_description('gldownload ! appsink name=out caps=video/x-raw,format=RGBA', true);
    const {p, ascii} = playbinWith(clipUri(pattern, w, h), sink, shaders);
    try {
        ascii.setGeometry(asciiGeometry('fill', w, h, w, h, s.cellPx));
        ascii.setUniforms(s);
        p.set_state(Gst.State.PAUSED);
        assertEqual(settle(p), Gst.State.PAUSED);
        const appsink = sink.get_by_name('out')!;
        const sample = (appsink as unknown as {emit(signal: string): Gst.Sample | null}).emit('pull-preroll')!;
        const [ok, map] = sample.get_buffer()!.map(Gst.MapFlags.READ);
        assert(ok, 'map');
        const copy = new Uint8Array(map.data);
        sample.get_buffer()!.unmap(map);
        return copy;
    } finally {
        p.set_state(Gst.State.NULL);
    }
}

const lumaAt = (px: Uint8Array, w: number, x: number, y: number): number =>
    (px[(y * w + x) * 4] + px[(y * w + x) * 4 + 1] + px[(y * w + x) * 4 + 2]) / 3 / 255;

/** Counts of dark (< 0.1) and bright (> 0.6) pixels: letters on a background have many of both. */
function darkAndBright(px: Uint8Array, w: number, h: number): [number, number] {
    let dark = 0, bright = 0;
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const l = lumaAt(px, w, x, y);
            if (l < 0.1)
                dark++;
            else if (l > 0.6)
                bright++;
        }
    }
    return [dark, bright];
}

/** The generated glyph functions of the shader, as {name: number[][]} (one array of floats per glyph). */
function glyphTables(src: string): Record<string, number[][]> {
    const tables: Record<string, number[][]> = {};
    for (const name of ['glyphSmall', 'glyphLarge']) {
        const start = src.indexOf(`float ${name}(`);
        assert(start >= 0, `${name} present`);
        const body = src.slice(start, src.indexOf('\n}', start));
        tables[name] = body.split('\n').filter(l => l.trim().startsWith('if (')).map(l =>
            [...l.replace(/^\s*if \([^)]*\)/, '').matchAll(/return (\d+)\.0;/g)].map(m => Number(m[1])));
    }
    return tables;
}

test('loadAsciiShader reads the shipped shaders', () => {
    const {bloom, main: src} = loadAsciiShader();
    assert(bloom.includes('uniform float aspect;'), 'bloom pass aspect uniform');
    for (const u of ['cellw', 'cellh', 'bloom', 'dark'])
        assert(src.includes(`uniform float ${u};`), `${u} uniform`);
    assert(src.includes('floor(v_texcoord * res) + 0.5'), 'pixel-centre snap');
    assert(src.includes('// BEGIN GLYPHS') && src.includes('// END GLYPHS'), 'generated block markers');
});

test('glyph tables are well formed', () => {
    const tables = glyphTables(loadAsciiShader().main);
    for (const [name, pixelsPerFloat, floats] of [['glyphSmall', 12, 5], ['glyphLarge', 12, 20]] as const) {
        const glyphs = tables[name];
        assertEqual(glyphs.length, 20, `${name} glyph count`);
        let previous = -1;
        glyphs.forEach((parts, i) => {
            assertEqual(parts.length, floats, `${name} glyph ${i} parts`);
            let ink = 0;
            for (const n of parts) {
                assert(Number.isInteger(n) && n >= 0 && n < 2 ** 24, `${name} glyph ${i}: ${n} fits 24 bits`);
                for (let k = 0; k < pixelsPerFloat; k++)
                    ink += Math.floor(n / 4 ** k) % 4;
            }
            if (i === 0)
                assertEqual(ink, 0, `${name} starts with an empty glyph`);
            assert(ink >= previous, `${name} glyph ${i} has no less ink than the one before`);
            previous = ink;
        });
    }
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
        const g = asciiGeometry('fill', 64, 48, 128, 96, 10);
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
    const [dark, bright] = darkAndBright(renderRgba('white', 64, 48, {cellPx: 10, glow: 0, darkCharacters: true}), 64, 48);
    assert(dark > 64 && bright > 64, `glyphs on a background (dark=${dark}, bright=${bright})`);
});

test('large cells use the large glyph table and still draw characters', () => {
    if (!glAvailable())
        return;
    const [dark, bright] = darkAndBright(renderRgba('white', 128, 96, {cellPx: 24, glow: 0, darkCharacters: true}), 128, 96);
    assert(dark > 256 && bright > 256, `glyphs on a background (dark=${dark}, bright=${bright})`);
});

test('bloom lights the dark around a bright area', () => {
    if (!glAvailable())
        return;
    // pattern=bar: a white bar about 20 px wide on the left, black elsewhere.
    const w = 256, h = 96;
    const mean = (px: Uint8Array, x0: number, x1: number): number => {
        let sum = 0;
        for (let y = 0; y < h; y++)
            for (let x = x0; x < x1; x++)
                sum += lumaAt(px, w, x, y);
        return sum / ((x1 - x0) * h);
    };
    const withBloom = renderRgba('bar', w, h, {cellPx: 10, glow: 100, darkCharacters: false});
    const without = renderRgba('bar', w, h, {cellPx: 10, glow: 0, darkCharacters: false});
    const nearWith = mean(withBloom, 30, 48), nearWithout = mean(without, 30, 48);
    assert(nearWith > nearWithout + 0.01, `halo next to the bar (${nearWith} vs ${nearWithout})`);
    const farWith = mean(withBloom, 120, 256), farWithout = mean(without, 120, 256);
    assert(farWith < 0.02 && farWithout < 0.02, `black far from the bar (${farWith}, ${farWithout})`);
});

test('the shader reads the right grid texel when the size divides exactly into cells', () => {
    if (!glAvailable())
        return;
    // 1920/6 and 1080/10 are exact: a GPU may compute width / cellw through an approximate reciprocal and get
    // 319.99998, so a floor() there would see 319 cells and sample the wrong texels. The same shader with the
    // values compiled in as constants is the reference.
    const s: AsciiSettings = {cellPx: 10, glow: 50, darkCharacters: false};
    const shipped = loadAsciiShader();
    const constants = {...shipped, main: shipped.main
        .replace('uniform float cellw;', '#define cellw 6.0').replace('uniform float cellh;', '#define cellh 10.0')
        .replace('uniform float bloom;', '#define bloom 0.45').replace('uniform float dark;', '#define dark 0.0')};
    const viaUniforms = renderRgba('smpte', 1920, 1080, s);
    const reference = renderRgba('smpte', 1920, 1080, s, constants);
    let differing = 0;
    for (let i = 0; i < viaUniforms.length; i += 4) {
        if (Math.abs(viaUniforms[i] - reference[i]) + Math.abs(viaUniforms[i + 1] - reference[i + 1]) +
            Math.abs(viaUniforms[i + 2] - reference[i + 2]) > 24)
            differing++;
    }
    assert(differing < 1920 * 1080 / 1000, `${differing} pixels differ from the constant-compiled shader`);
});

test('AsciiBin.create throws MissingElementError for a missing GL element', () => {
    const sink = Gst.ElementFactory.make('fakesink', null)!;
    let err: unknown = null;
    try {
        AsciiBin.create(sink, {bloom: 'void main() {}', main: 'void main() {}'}, (name: string) => (name === 'glshader' ? null : Gst.ElementFactory.make(name, null)));
    } catch (e) {
        err = e;
    }
    assert(err instanceof MissingElementError, String(err));
    assertEqual((err as MissingElementError).element, 'glshader');
});

test('AsciiBin names its shader elements', () => {
    if (!glAvailable())
        return;
    const ascii = AsciiBin.create(Gst.ElementFactory.make('fakesink', null)!, loadAsciiShader());
    assert(ascii.bin.get_by_name(ASCII_SHADER_NAME) !== null);
    assert(ascii.bin.get_by_name(ASCII_BLOOM_NAME) !== null);
});

test('the bloom pass outputs twice the grid width: the grid, then the halo', () => {
    if (!glAvailable())
        return;
    const sink = Gst.ElementFactory.make('fakesink', null)!;
    const {p, ascii} = playbinWith(clipUri('white', 128, 96), sink);
    try {
        const g = asciiGeometry('fill', 128, 96, 128, 96, 10);
        ascii.setGeometry(g);
        ascii.setUniforms(ASCII_DEFAULTS);
        p.set_state(Gst.State.PAUSED);
        assertEqual(settle(p), Gst.State.PAUSED);
        const caps = ascii.bin.get_by_name(ASCII_BLOOM_NAME)!.get_static_pad('src')!.get_current_caps()!.get_structure(0);
        assertEqual(`${caps.get_int('width')[1]}x${caps.get_int('height')[1]}`, `${2 * g.gridW}x${g.gridH}`);
        assertEqual(sinkSize(sink), '128x96');
    } finally {
        p.set_state(Gst.State.NULL);
    }
});
