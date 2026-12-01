import {test, assert, assertEqual, assertThrows} from '../harness.js';
import {Renderer, type RendererDeps} from '../../src/renderer/renderer.js';
import {FADE_STEP_MS} from '../../src/renderer/fader.js';
import type {FitMode} from '../../src/common/fit-mode.js';
import {MissingElementError, type Source, type SourceEvents} from '../../src/renderer/sources/source.js';

class FakeSource implements Source {
    readonly paintable = null;
    readonly calls: string[] = [];
    readonly loads: [string, number | undefined][] = [];
    pos: number | null = null;
    constructor(private readonly events: SourceEvents) {}
    load(uri: string, startNs?: number): void { this.calls.push('load'); this.loads.push([uri, startNs]); }
    seekStart(): void { this.calls.push('seekStart'); }
    position(): number | null { return this.pos; }
    decoder(factory: string, hardware: boolean): void { this.events.onDecoder(factory, hardware); }
    prerolled(): void { this.events.onPrerolled(); }
    play(): void { this.calls.push('play'); }
    pause(): void { this.calls.push('pause'); }
    readonly audio: boolean[] = [];
    readonly volumes: number[] = [];
    setAudio(on: boolean): void { this.audio.push(on); this.calls.push(`setAudio:${on}`); }
    setVolume(v: number): void { this.volumes.push(v); }
    track(present: boolean): void { this.events.onAudioTrack(present); }
    audioLost(): void { this.events.onAudioLost('sink died'); }
    dispose(): void { this.calls.push('dispose'); }
    fail(code: string, message: string): void { this.events.onError(code, message); }
}

function fakes(opts: {missingSink?: boolean; windowThrows?: boolean} = {}) {
    const sources: FakeSource[] = [];
    const windows: {monitor: number; fit: FitMode; destroyed: boolean; destroy(): void; setFit(f: FitMode): void}[] = [];
    const decoders: [string, boolean][] = [];
    const positions: [number, number][] = [];
    const timers: {ms: number; fn: () => void; cancelled: boolean}[] = [];
    const failed: [string, string][] = [];
    const tracks: boolean[] = [];
    const logs: string[] = [];
    const state = {ready: 0};
    const deps: RendererDeps = {
        makeSource: events => {
            if (opts.missingSink)
                throw new MissingElementError('gtk4paintablesink');
            const s = new FakeSource(events);
            sources.push(s);
            return s;
        },
        makeWindow: (monitor, _paintable, fit) => {
            if (opts.windowThrows)
                throw new Error('no display');
            const w = {monitor, fit, destroyed: false, destroy() { this.destroyed = true; },
                setFit(f: FitMode) { this.fit = f; }};
            windows.push(w);
            return w;
        },
        emitReady: () => { state.ready++; },
        emitFailed: (code, message) => { failed.push([code, message]); },
        emitDecoder: (factory, hardware) => { decoders.push([factory, hardware]); },
        emitPosition: (monitor, ns) => { positions.push([monitor, ns]); },
        emitAudioTrack: present => { tracks.push(present); },
        log: m => { logs.push(m); },
        every: (ms, fn) => {
            const t = {ms, fn, cancelled: false};
            timers.push(t);
            return () => { t.cancelled = true; };
        },
    };
    return {deps, sources, windows, failed, decoders, positions, timers, tracks, logs,
        tick(ms?: number) { for (const t of [...timers]) if (!t.cancelled && (ms === undefined || t.ms === ms)) t.fn(); },
        fade() { for (let i = 0; i < 25; i++) this.tick(FADE_STEP_MS); },
        get fadeTimers() { return timers.filter(t => !t.cancelled && t.ms === FADE_STEP_MS).length; },
        get ready() { return state.ready; }};
}

test('setMonitors then loadVideo creates one window per monitor and plays', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setMonitors([0]); r.loadVideo('file:///v.webm');
    assertEqual([f.windows.map(w => w.monitor), f.sources[0].calls, f.ready], [[0], ['load', 'play'], 1]);
});
test('a source error closes that window and reports Failed', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setMonitors([0]); r.loadVideo('file:///v.webm');
    f.sources[0].fail('gst-error', 'not found');
    assertEqual([f.windows[0].destroyed, f.failed], [true, [['gst-error', 'not found']]]);
});
test('missing sink reports the package name and creates nothing', () => {
    const f = fakes({missingSink: true}); const r = new Renderer(f.deps);
    r.setMonitors([0]); r.loadVideo('file:///v.webm');
    assertEqual([f.windows.length, f.failed[0][0]], [0, 'missing-gtk4paintablesink']);
    assert(f.failed[0][1].includes('gstreamer1-plugin-gtk4'));
});
test('switching monitors replaces windows', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setMonitors([0]); r.loadVideo('file:///v.webm'); r.setMonitors([1]);
    assertEqual([f.windows[0].destroyed, f.windows[1].monitor, f.sources[1].calls], [true, 1, ['load', 'play']]);
});
test('quit disposes everything and is idempotent', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setMonitors([0]); r.loadVideo('file:///v.webm'); r.quit(); r.quit();
    assertEqual([f.windows[0].destroyed, f.sources[0].calls.at(-1)], [true, 'dispose']);
});
test('setPlaying before setMonitors keeps the new output paused', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setPlaying(0, false); r.setMonitors([0]); r.loadVideo('file:///v.webm');
    assertEqual(f.sources[0].calls, ['load']);
});
test('loadVideo keeps paused monitors paused', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setMonitors([0]); r.setPlaying(0, false); r.loadVideo('file:///v.webm');
    assertEqual(f.sources[0].calls, ['pause', 'load']);
});
test('setPlaying true resumes', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setMonitors([0]); r.setPlaying(0, false); r.loadVideo('file:///v.webm'); r.setPlaying(0, true);
    assertEqual(f.sources[0].calls, ['pause', 'load', 'play']);
});
test('two monitors are independent', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setMonitors([0, 1]); r.setPlaying(1, false); r.loadVideo('file:///v.webm');
    assertEqual([f.sources[0].calls.includes('play'), f.sources[1].calls.includes('play')], [true, false]);
});
test('loadVideo before setMonitors loads when the output appears', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.loadVideo('file:///v.webm'); r.setMonitors([0]);
    assertEqual(f.sources[0].calls, ['load', 'play']);
});
test('calls after quit do nothing', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.quit(); r.setMonitors([0]); r.loadVideo('file:///v.webm'); r.setPlaying(0, true);
    assertEqual([f.sources.length, f.windows.length], [0, 0]);
});
test('missing sink reports Failed once', () => {
    const f = fakes({missingSink: true}); const r = new Renderer(f.deps);
    r.setMonitors([0]); r.setMonitors([0]); r.loadVideo('file:///v.webm');
    assertEqual(f.failed.length, 1);
});
test('unknown failure code becomes gst-error', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setMonitors([0]); r.loadVideo('file:///v.webm');
    f.sources[0].fail('weird', 'm');
    assertEqual(f.failed[0], ['gst-error', 'm']);
});
test('makeWindow that throws disposes the source', () => {
    const f = fakes({windowThrows: true}); const r = new Renderer(f.deps);
    assertThrows(() => r.setMonitors([0]));
    assert(f.sources[0].calls.includes('dispose'));
});

test('setFitMode before setMonitors makes the window start with that fit', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setFitMode('fit'); r.setMonitors([0]);
    assertEqual(f.windows[0].fit, 'fit');
});
test('setFitMode on an existing window changes it without recreating', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setMonitors([0]); r.loadVideo('file:///v.webm'); r.setFitMode('original');
    assertEqual([f.windows.length, f.windows[0].fit, f.windows[0].destroyed, f.sources.length], [1, 'original', false, 1]);
});
test('setFitMode with an unknown mode falls back to fill; nothing after quit', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setMonitors([0]); r.setFitMode('stretch'); r.setFitMode('bogus');
    assertEqual(f.windows[0].fit, 'fill');
    r.quit(); r.setFitMode('fit');
    assertEqual(f.windows[0].fit, 'fill');
});
test('the source decoder event is forwarded once', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setMonitors([0]); r.loadVideo('file:///v.webm');
    f.sources[0].decoder('vah264dec', true);
    assertEqual(f.decoders, [['vah264dec', true]]);
});
test('loadVideoAt passes the start position, also to outputs created later; loadVideo clears it', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setMonitors([0]); r.loadVideoAt('file:///v.webm', 5e9); r.setMonitors([0, 1]);
    assertEqual([f.sources[0].loads, f.sources[1].loads], [[['file:///v.webm', 5e9]], [['file:///v.webm', 5e9]]]);
    r.loadVideo('file:///v.webm'); r.setMonitors([0, 1, 2]);
    assertEqual([f.sources[0].loads[1], f.sources[2].loads[0]],
        [['file:///v.webm', undefined], ['file:///v.webm', undefined]]);
});
test('seekStart reaches only the given monitor', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setMonitors([0, 1]); r.loadVideo('file:///v.webm'); r.seekStart(0);
    assertEqual([f.sources[0].calls.includes('seekStart'), f.sources[1].calls.includes('seekStart')], [true, false]);
});
test('the 2000 ms timer emits positions for playing monitors with a position', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setMonitors([0, 1, 2]); r.loadVideo('file:///v.webm'); r.setPlaying(1, false);
    f.sources[0].pos = 7; f.sources[1].pos = 8; f.sources[2].pos = null;
    assertEqual(f.timers.map(t => t.ms), [2000]);
    f.positions.length = 0; // setPlaying(1,false) may have emitted already
    f.tick();
    assertEqual(f.positions, [[0, 7]]);
});
test('setPlaying false emits the position at once', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setMonitors([0]); r.loadVideo('file:///v.webm'); f.sources[0].pos = 42;
    r.setPlaying(0, false);
    assertEqual(f.positions, [[0, 42]]);
});
test('quit cancels the position timer', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setMonitors([0]); r.loadVideo('file:///v.webm'); r.quit();
    assert(f.timers.every(t => t.cancelled));
});

test('a monitor paused before SetMonitors still reports its position after the first preroll', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setPlaying(0, false); r.setFitMode('fill'); r.setMonitors([0]); r.loadVideoAt('file:///v.webm', 4_000_000_000);
    f.sources[0].pos = null;
    f.tick(); f.tick();
    assertEqual(f.positions, []);
    f.sources[0].pos = 4_000_000_000;
    f.sources[0].prerolled();
    f.tick(); f.tick();
    assertEqual(f.positions, [[0, 4_000_000_000]]);
});
test('a playing monitor also reports its position right after the preroll', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setMonitors([0]); r.loadVideo('file:///v.webm');
    f.sources[0].pos = 1_000_000_000;
    f.sources[0].prerolled();
    assertEqual(f.positions, [[0, 1_000_000_000]]);
});

// --- sound, mute and fades ---
const V = 'file:///v.webm';
const last = (a: number[]) => a[a.length - 1];
const count = (s: FakeSource, c: string) => s.calls.filter(x => x === c).length;

test('the sound monitor gets audio on, the others never; the volume fades up to the cubic level', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setSound(0, 0.5); r.setMonitors([0, 1]);
    assertEqual([f.sources[0].audio, f.sources[1].audio], [[true], []]);
    r.loadVideo(V); f.fade();
    assertEqual([last(f.sources[0].volumes), f.sources[1].volumes.every(v => v === 0)], [0.125, true]);
    assert(f.logs.some(l => l.startsWith('SetSound monitor=0 volume=0.5')), JSON.stringify(f.logs));
});
test('diagnostics: SetSound logs each output position; SetPlaying and SeekStart are logged with the position', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setMonitors([0, 1]); r.loadVideo(V);
    f.sources[0].pos = 20_512_000_000;
    r.setSound(0, 0.5);
    r.setPlaying(1, false);
    r.seekStart(0);
    const tail = f.logs.slice(-3);
    assertEqual(tail, [
        'SetSound monitor=0 volume=0.5 positions=0:20512ms,1:?',
        'SetPlaying monitor=1 playing=false position=?',
        'SeekStart monitor=0 position=20512ms',
    ]);
});
test('a new output starts at level 0: nothing above 0 before a fade', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setSound(0, 0.5); r.loadVideo(V); r.setMonitors([0]);
    assert(f.sources[0].volumes.length > 0 && f.sources[0].volumes.every(v => v === 0));
    f.tick(FADE_STEP_MS);
    assert(last(f.sources[0].volumes) > 0 && last(f.sources[0].volumes) < 0.125);
});
test('pausing with sound fades first and pauses once at the end, with one Position', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setSound(0, 0.5); r.setMonitors([0]); r.loadVideo(V); f.fade();
    f.sources[0].pos = 9; f.positions.length = 0;
    r.setPlaying(0, false);
    assertEqual([count(f.sources[0], 'pause'), f.positions], [0, []]);
    f.fade();
    assertEqual([count(f.sources[0], 'pause'), f.positions, last(f.sources[0].volumes)], [1, [[0, 9]], 0]);
    assertEqual(f.fadeTimers, 0);
});
test('pause then resume mid fade: no pause() after the newer play(), and no volume jump', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setSound(0, 0.5); r.setMonitors([0]); r.loadVideo(V); f.fade();
    const s = f.sources[0]; s.volumes.length = 0;
    r.setPlaying(0, false);
    for (let i = 0; i < 10; i++) f.tick(FADE_STEP_MS);
    r.setPlaying(0, true); f.fade();
    assertEqual(count(s, 'pause'), 0);
    assertEqual(f.positions.length, 0);
    assertEqual(last(s.volumes), 0.125);
    for (let i = 1; i < s.volumes.length; i++)
        assert(Math.abs(Math.cbrt(s.volumes[i]) - Math.cbrt(s.volumes[i - 1])) <= 0.5 / 25 + 1e-9);
});
test('a second setPlaying(false) during the pause fade does not restart it', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setSound(0, 0.5); r.setMonitors([0]); r.loadVideo(V); f.fade();
    r.setPlaying(0, false);
    for (let i = 0; i < 10; i++) f.tick(FADE_STEP_MS);
    r.setPlaying(0, false);
    for (let i = 0; i < 15; i++) f.tick(FADE_STEP_MS);
    assertEqual(count(f.sources[0], 'pause'), 1);
});
test('pausing with sound off, other monitor or muted pauses at once', () => {
    for (const setup of [(r: Renderer) => r.setSound(-1, 0.5), (r: Renderer) => r.setSound(1, 0.5),
        (r: Renderer) => { r.setSound(0, 0.5); r.setMuted(true); }]) {
        const f = fakes(); const r = new Renderer(f.deps);
        setup(r); r.setMonitors([0]); r.loadVideo(V); f.fade(); f.sources[0].pos = 5;
        r.setPlaying(0, false);
        assertEqual([count(f.sources[0], 'pause'), f.positions.length], [1, 1]);
    }
});
test('resuming a paused sound monitor plays at once and fades 0 to the target', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setSound(0, 0.5); r.setMonitors([0]); r.loadVideo(V); f.fade(); r.setPlaying(0, false); f.fade();
    const s = f.sources[0]; s.volumes.length = 0;
    r.setPlaying(0, true);
    assertEqual(count(s, 'play'), 2);
    f.fade();
    assertEqual([s.volumes[0] < 0.125, last(s.volumes)], [true, 0.125]);
});
test('setMuted fades to 0 without pausing and back up on unmute', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setSound(0, 0.5); r.setMonitors([0]); r.loadVideo(V); f.fade();
    r.setMuted(true); f.fade();
    assertEqual([last(f.sources[0].volumes), count(f.sources[0], 'pause')], [0, 0]);
    r.setMuted(false); f.fade();
    assertEqual(last(f.sources[0].volumes), 0.125);
    assert(f.logs.includes('SetMuted muted=true'));
});
test('setSound with only a new volume and a stopped fader jumps at once', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setSound(0, 0.5); r.setMonitors([0]); r.loadVideo(V); f.fade();
    const s = f.sources[0]; s.volumes.length = 0;
    r.setSound(0, 0.8);
    assertEqual([s.volumes, f.fadeTimers], [[0.8 ** 3], 0]);
});
test('leaving the sound monitor fades out and only then turns audio off', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setSound(0, 0.5); r.setMonitors([0]); r.loadVideo(V); f.fade();
    r.setSound(-1, 0.5);
    assertEqual(f.sources[0].audio, [true]);
    f.fade();
    assertEqual([f.sources[0].audio, last(f.sources[0].volumes)], [[true, false], 0]);
});
test('pausing while the audio-off fade runs still turns the audio off', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setSound(0, 0.5); r.setMonitors([0]); r.loadVideo(V); f.fade();
    r.setSound(-1, 0.5); f.tick(FADE_STEP_MS); r.setPlaying(0, false); f.fade();
    assertEqual([f.sources[0].audio, count(f.sources[0], 'pause')], [[true, false], 1]);
});
test('loadVideo with sound playing drops to 0 at once, then rises', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setSound(0, 0.5); r.setMonitors([0]); r.loadVideo(V); f.fade();
    const s = f.sources[0]; s.volumes.length = 0;
    r.loadVideo(V);
    assertEqual(s.volumes, [0]);
    f.fade();
    assertEqual(last(s.volumes), 0.125);
});
test('quit in the middle of a fade: no setVolume afterwards, no fade timer left', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setSound(0, 0.5); r.setMonitors([0]); r.loadVideo(V); f.tick(FADE_STEP_MS);
    const n = f.sources[0].volumes.length;
    r.quit(); f.fade();
    assertEqual([f.sources[0].volumes.length, f.fadeTimers], [n, 0]);
});
test('removing an output cuts its fade at once', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setSound(0, 0.5); r.setMonitors([0]); r.loadVideo(V); f.tick(FADE_STEP_MS);
    r.setMonitors([1]);
    assertEqual(f.fadeTimers, 0); // the old fade was cancelled; the new output is not the sound monitor
    const n = f.sources[0].volumes.length; f.fade();
    assertEqual(f.sources[0].volumes.length, n);
});
test('AudioTrack is forwarded; audio lost only logs and the output stays', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setMonitors([0]); r.loadVideo(V);
    f.sources[0].track(true); f.sources[0].audioLost();
    assertEqual([f.tracks, f.failed, f.windows[0].destroyed], [[true], [], false]);
});
test('a sound monitor that is not active gives audio to nobody until it appears', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setMonitors([0]); r.loadVideo(V); r.setSound(2, 0.5);
    assertEqual(f.sources[0].audio, []);
    r.setSound(0, 0.5); r.setMonitors([]); r.setMonitors([0]);
    assertEqual(f.sources[1].audio, [true]);
});
test('setSound sanitises the volume: NaN is 0, above 1 is 1', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setSound(0, NaN); r.setMonitors([0]); r.loadVideo(V); f.fade();
    assertEqual(last(f.sources[0].volumes), 0);
    r.setSound(0, 7); f.fade();
    assertEqual(last(f.sources[0].volumes), 1);
});
test('a second preroll in one load does not disturb the fade', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setSound(0, 0.5); r.setMonitors([0]); r.loadVideo(V); f.sources[0].prerolled(); f.sources[0].prerolled(); f.fade();
    assertEqual(last(f.sources[0].volumes), 0.125);
});
test('loadVideo while paused during the audio-off fade still turns the audio off', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setSound(0, 0.5); r.setMonitors([0]); r.loadVideo(V); f.fade();
    const s = f.sources[0];
    r.setSound(1, 0.5); f.tick(FADE_STEP_MS); f.tick(FADE_STEP_MS);
    r.setPlaying(0, false); f.tick(FADE_STEP_MS);
    const plays = count(s, 'play'), pauses = count(s, 'pause');
    r.loadVideo(V); f.fade();
    assertEqual([s.audio, count(s, 'play'), count(s, 'pause'), last(s.volumes)], [[true, false], plays, pauses, 0]);
});
test('loadVideo during a pause fade (still the sound monitor): stays paused, no late pause() after a newer play()', () => {
    const f = fakes(); const r = new Renderer(f.deps);
    r.setSound(0, 0.5); r.setMonitors([0]); r.loadVideo(V); f.fade();
    const s = f.sources[0];
    r.setPlaying(0, false); for (let i = 0; i < 5; i++) f.tick(FADE_STEP_MS);
    const plays = count(s, 'play');
    r.loadVideo(V); f.fade();
    assertEqual([count(s, 'play'), last(s.volumes)], [plays, 0]);
    r.setPlaying(0, true); f.fade();
    assertEqual([count(s, 'pause'), last(s.volumes)], [0, 0.125]);
});
