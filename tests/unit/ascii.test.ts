import {test, assert, assertEqual} from '../harness.js';
import {ASCII_DEFAULTS, ASCII_HALVINGS, asciiBloomUniforms, asciiCellWidth, asciiFrameTag, asciiGeometry, asciiScreenSize,
    asciiUniforms, normalizeAscii} from '../../src/common/ascii.js';

const json = (v: unknown): string => JSON.stringify(v);

test('normalizeAscii clamps and rounds', () => {
    assertEqual(json(normalizeAscii(2, 120, true)), json({cellPx: 6, glow: 100, darkCharacters: true}));
    assertEqual(json(normalizeAscii(40, -5, false)), json({cellPx: 32, glow: 0, darkCharacters: false}));
    assertEqual(json(normalizeAscii(9.6, 49.4, true)), json({cellPx: 10, glow: 49, darkCharacters: true}));
    assertEqual(json(normalizeAscii(NaN, NaN, false)), json(ASCII_DEFAULTS));
    assertEqual(json(ASCII_DEFAULTS), json({cellPx: 10, glow: 50, darkCharacters: false}));
});

test('asciiCellWidth is 0.6 of the height, rounded', () => {
    assertEqual([10, 6, 16, 32].map(asciiCellWidth).join(','), '6,4,10,19');
});

test('asciiScreenSize upscales a small video', () => {
    assertEqual(json(asciiScreenSize('fill', 1920, 1080, 3840, 2160)), json([3840, 2160]));
    assertEqual(json(asciiScreenSize('fit', 1080, 1920, 1920, 1080)), json([608, 1080]));
    assertEqual(json(asciiScreenSize('original', 1280, 720, 1920, 1080)), json([1280, 720]));
    assertEqual(json(asciiScreenSize('stretch', 640, 480, 1920, 1080)), json([1920, 1080]));
});

test('asciiScreenSize original keeps a video larger than the monitor at 1:1 (finer letters once scaled down)', () => {
    assertEqual(json(asciiScreenSize('original', 3840, 2160, 1920, 1080)), json([3840, 2160]));
});

test('asciiGeometry fill 4K on 1080p', () => {
    assertEqual(json(asciiGeometry('fill', 3840, 2160, 1920, 1080, 10)), json({
        outW: 1920, outH: 1080, gridW: 320, gridH: 108, stages: [[1920, 1080], [960, 540], [480, 270], [480, 270]],
    }));
});

test('asciiGeometry 1080p video on a 4K monitor keeps screen-sized letters', () => {
    const g = asciiGeometry('fill', 1920, 1080, 3840, 2160, 10);
    assertEqual([g.outW, g.outH, g.gridW, g.gridH].join(','), '3840,2160,640,216');
    assertEqual(g.stages.length, ASCII_HALVINGS);
});

test('asciiGeometry never returns zero', () => {
    const g = asciiGeometry('fill', 640, 360, 6, 3, 32);
    assert(g.gridW >= 1 && g.gridH >= 1, json(g));
    assert(g.outW >= 1 && g.outH >= 1, json(g));
    for (const [w, h] of g.stages)
        assert(w >= 1 && h >= 1, json(g));
});

test('asciiUniforms passes the cell, the bloom strength and dark as floats', () => {
    const u = asciiUniforms({cellPx: 10, glow: 50, darkCharacters: false});
    assert(u.startsWith('uniforms, '), u);
    for (const part of ['cellw=(float)6', 'cellh=(float)10', 'bloom=(float)0.45', 'dark=(float)0'])
        assert(u.includes(part), `${part} in ${u}`);
    assert(asciiUniforms({cellPx: 10, glow: 0, darkCharacters: true}).includes('bloom=(float)0,'));
    assert(asciiUniforms({cellPx: 10, glow: 0, darkCharacters: true}).includes('dark=(float)1'));
});

test('asciiBloomUniforms passes the cell aspect for the halo weights', () => {
    assertEqual(asciiBloomUniforms({cellPx: 10, glow: 50, darkCharacters: true}), 'uniforms, aspect=(float)0.6');
    assertEqual(asciiBloomUniforms({cellPx: 32, glow: 50, darkCharacters: true}), `uniforms, aspect=(float)${19 / 32}`);
});

test('asciiFrameTag is empty without ASCII and differs per setting', () => {
    assertEqual(asciiFrameTag(null), '');
    const tags = [
        asciiFrameTag({cellPx: 10, glow: 50, darkCharacters: true}),
        asciiFrameTag({cellPx: 11, glow: 50, darkCharacters: true}),
        asciiFrameTag({cellPx: 10, glow: 51, darkCharacters: true}),
        asciiFrameTag({cellPx: 10, glow: 50, darkCharacters: false}),
    ];
    assertEqual(new Set(tags).size, 4);
    assert(tags.every(t => t !== ''));
});
