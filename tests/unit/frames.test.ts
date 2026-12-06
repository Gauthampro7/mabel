import {test, assert, assertEqual} from '../harness.js';
import {FRAME_NAME, frameFileName, frameLayout, isOwnFrame, coverSize, regionPlacement, spanFrameName, SNAPSHOT_EXIT} from '../../src/common/frames.js';
import type {FrameLayout} from '../../src/common/frames.js';

test('frameFileName is stable and depends on every input', () => {
    const base = frameFileName('file:///v.mp4', 100, 2000, 1920, 1080, 'fill');
    assert(/^frame-[0-9a-f]{16}\.png$/.test(base), base);
    assertEqual(frameFileName('file:///v.mp4', 100, 2000, 1920, 1080, 'fill'), base);
    const variants = [
        frameFileName('file:///w.mp4', 100, 2000, 1920, 1080, 'fill'),
        frameFileName('file:///v.mp4', 101, 2000, 1920, 1080, 'fill'),
        frameFileName('file:///v.mp4', 100, 2001, 1920, 1080, 'fill'),
        frameFileName('file:///v.mp4', 100, 2000, 1921, 1080, 'fill'),
        frameFileName('file:///v.mp4', 100, 2000, 1920, 1081, 'fill'),
    ];
    for (const v of variants)
        assert(v !== base, `variant equals base: ${v}`);
    assertEqual(new Set(variants).size, 5);
});

test('frameFileName differs for each fit mode', () => {
    const names = (['fill', 'fit', 'stretch', 'original'] as const)
        .map(f => frameFileName('file:///v.mp4', 100, 2000, 1920, 1080, f));
    assertEqual(new Set(names).size, 4);
});

const j = (l: FrameLayout): string => JSON.stringify(l);
test('frameLayout computes canvas, video size and offset per fit mode', () => {
    assertEqual(j(frameLayout('fit', 1920, 1080, 1920, 1200)), j({canvasW: 1920, canvasH: 1200, videoW: 1920, videoH: 1080, x: 0, y: 60}));
    assertEqual(j(frameLayout('fit', 3840, 2160, 1920, 1200)), j({canvasW: 1920, canvasH: 1200, videoW: 1920, videoH: 1080, x: 0, y: 60}));
    assertEqual(j(frameLayout('fit', 1080, 1080, 2560, 1440)), j({canvasW: 1920, canvasH: 1080, videoW: 1080, videoH: 1080, x: 420, y: 0}));
    assertEqual(j(frameLayout('original', 1280, 720, 1920, 1080)), j({canvasW: 1920, canvasH: 1080, videoW: 1280, videoH: 720, x: 320, y: 180}));
    assertEqual(j(frameLayout('original', 3840, 2160, 1920, 1200)), j({canvasW: 1920, canvasH: 1200, videoW: 1920, videoH: 1080, x: 0, y: 60}));
    assertEqual(j(frameLayout('stretch', 1080, 1080, 1920, 1080)), j({canvasW: 1920, canvasH: 1080, videoW: 1920, videoH: 1080, x: 0, y: 0}));
    assertEqual(j(frameLayout('fill', 1920, 1080, 1920, 1200)), j({canvasW: 1920, canvasH: 1080, videoW: 1920, videoH: 1080, x: 0, y: 0})); // coverSize never upscales
});

test('isOwnFrame accepts only a frame file directly in the cache dir', () => {
    assert(isOwnFrame('file:///c/mabel/frame-0123456789abcdef.png', '/c/mabel'));
    assert(isOwnFrame('file:///c/mabel/frame-0123456789abcdef.png', '/c/mabel/'));
    assert(!isOwnFrame('file:///c/mabel/sub/frame-0123456789abcdef.png', '/c/mabel'));
    assert(!isOwnFrame('file:///c/mabel/other-0123456789abcdef.png', '/c/mabel'));
    assert(!isOwnFrame('file:///c/mabel/frame-0123456789abcdef.png.tmp', '/c/mabel'));
    assert(!isOwnFrame('file:///c/mabel/.frame-0123456789abcdef.png.tmp', '/c/mabel'));
    assert(!isOwnFrame('file:///c/mabel2/frame-0123456789abcdef.png', '/c/mabel'));
    assert(!isOwnFrame('file:///c/mabel/../x/frame-0123456789abcdef.png', '/c/mabel'));
    assert(!isOwnFrame('http://c/mabel/frame-0123456789abcdef.png', '/c/mabel'));
    assert(!isOwnFrame('', '/c/mabel'));
});

test('isOwnFrame handles spaces and accents in the cache dir', () => {
    assert(isOwnFrame('file:///c/v%C3%ADdeo%20x/frame-0123456789abcdef.png', '/c/vídeo x'));
});

test('coverSize covers the target without upscaling', () => {
    assertEqual(coverSize(3840, 2160, 1920, 1080), [1920, 1080]);
    assertEqual(coverSize(2160, 2160, 1920, 1080), [1920, 1920]);
    assertEqual(coverSize(1280, 720, 1920, 1080), [1280, 720]);
    assertEqual(coverSize(1919, 1079, 1920, 1080), [1919, 1079]);
});

test('SNAPSHOT_EXIT values are the documented ones', () => {
    assertEqual({...SNAPSHOT_EXIT}, {OK: 0, USAGE: 2, MISSING_SINK: 3, FAILED: 4});
});

test('regionPlacement: fill covers and centers, fit letterboxes, stretch deforms, original is 1:1', () => {
    assertEqual(regionPlacement('fill', 100, 50, 50, 50), {scaleX: 1, scaleY: 1, x: -25, y: 0});
    assertEqual(regionPlacement('fit', 100, 50, 50, 50), {scaleX: 0.5, scaleY: 0.5, x: 0, y: 12});
    assertEqual(regionPlacement('stretch', 100, 50, 50, 50), {scaleX: 0.5, scaleY: 1, x: 0, y: 0});
    assertEqual(regionPlacement('original', 100, 50, 200, 100), {scaleX: 1, scaleY: 1, x: 50, y: 25});
});
test('spanFrameName is a frame name that changes with any part', () => {
    const a = spanFrameName(['r1', 'r2']);
    assert(/^frame-[0-9a-f]{16}\.png$/.test(a), a);
    assertEqual(spanFrameName(['r1', 'r2']), a);
    assert(spanFrameName(['r1', 'r3']) !== a && spanFrameName(['r1']) !== a && a !== frameFileName('r1', 0, 0, 0, 0, 'fill'));
});

test('frameFileName differs with an ascii tag', () => {
    const plain = frameFileName('file:///v.mp4', 100, 2000, 1920, 1080, 'fill');
    const a = frameFileName('file:///v.mp4', 100, 2000, 1920, 1080, 'fill', 'ascii 10 50 1');
    const b = frameFileName('file:///v.mp4', 100, 2000, 1920, 1080, 'fill', 'ascii 12 50 1');
    assert(a !== plain && b !== plain && a !== b, `${plain} ${a} ${b}`);
    assert(FRAME_NAME.test(a), a);
});

test('an empty ascii tag keeps the old name', () => {
    assertEqual(frameFileName('file:///v.mp4', 100, 2000, 1920, 1080, 'fill', ''),
        frameFileName('file:///v.mp4', 100, 2000, 1920, 1080, 'fill'));
});
