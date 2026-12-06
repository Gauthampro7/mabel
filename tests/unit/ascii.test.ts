import {test, assert, assertEqual} from '../harness.js';
import {ASCII_DEFAULTS, ASCII_HALVINGS, asciiFrameTag, asciiGeometry, asciiUniforms, normalizeAscii}
    from '../../src/common/ascii.js';

test('normalizeAscii clamps and rounds', () => {
    assertEqual(JSON.stringify(normalizeAscii(2, 120, true)), JSON.stringify({cellPx: 4, glow: 100, darkCharacters: true}));
    assertEqual(JSON.stringify(normalizeAscii(40, -5, false)), JSON.stringify({cellPx: 32, glow: 0, darkCharacters: false}));
    assertEqual(JSON.stringify(normalizeAscii(7.6, 49.4, true)), JSON.stringify({cellPx: 8, glow: 49, darkCharacters: true}));
    assertEqual(JSON.stringify(normalizeAscii(NaN, NaN, true)), JSON.stringify(ASCII_DEFAULTS));
});

test('asciiGeometry fill 4K on 1080p', () => {
    assertEqual(JSON.stringify(asciiGeometry('fill', 3840, 2160, 1920, 1080, 8)), JSON.stringify({
        outW: 1920, outH: 1080, gridW: 240, gridH: 135, stages: [[1920, 1080], [960, 540], [480, 270], [240, 135]],
    }));
});

test('asciiGeometry 1080p video repeats the last stage', () => {
    const g = asciiGeometry('fill', 1920, 1080, 1920, 1080, 8);
    assertEqual(JSON.stringify(g.stages), JSON.stringify([[960, 540], [480, 270], [240, 135], [240, 135]]));
    assertEqual(g.stages.length, ASCII_HALVINGS);
});

test('asciiGeometry with a video smaller than the grid keeps the video size in every stage', () => {
    const g = asciiGeometry('stretch', 64, 48, 1920, 1080, 4);
    assertEqual(JSON.stringify(g.stages), JSON.stringify([[64, 48], [64, 48], [64, 48], [64, 48]]));
    assertEqual(g.gridW, 480);
});

test('asciiGeometry never returns zero', () => {
    const g = asciiGeometry('fill', 640, 360, 6, 3, 32);
    assert(g.gridW >= 1 && g.gridH >= 1, JSON.stringify(g));
    assert(g.outW >= 1 && g.outH >= 1, JSON.stringify(g));
    for (const [w, h] of g.stages)
        assert(w >= 1 && h >= 1, JSON.stringify(g));
});

test('asciiGeometry keeps letters screen-sized with fit on a portrait video', () => {
    const g = asciiGeometry('fit', 1080, 1920, 1920, 1080, 8);
    assertEqual([g.outW, g.outH, g.gridW, g.gridH].join(','), '608,1080,76,135');
});

test('asciiUniforms passes cell, glow / 25 and dark as floats', () => {
    const u = asciiUniforms({cellPx: 8, glow: 50, darkCharacters: false});
    assert(u.startsWith('uniforms, '), u);
    assert(u.includes('cell=(float)8'), u);
    assert(u.includes('glow=(float)2'), u);
    assert(u.includes('dark=(float)0'), u);
    assert(asciiUniforms({cellPx: 12, glow: 0, darkCharacters: true}).includes('dark=(float)1'));
});

test('asciiFrameTag is empty without ASCII and differs per setting', () => {
    assertEqual(asciiFrameTag(null), '');
    const tags = [
        asciiFrameTag({cellPx: 8, glow: 50, darkCharacters: true}),
        asciiFrameTag({cellPx: 9, glow: 50, darkCharacters: true}),
        asciiFrameTag({cellPx: 8, glow: 51, darkCharacters: true}),
        asciiFrameTag({cellPx: 8, glow: 50, darkCharacters: false}),
    ];
    assertEqual(new Set(tags).size, 4);
    assert(tags.every(t => t !== ''));
});
