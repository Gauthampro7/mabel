import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Gst from 'gi://Gst?version=1.0';
import {test, assert, assertEqual, assertThrows, waitFor, tmpDir} from '../harness.js';
import {VideoSource} from '../../src/renderer/sources/video.js';
import {MissingElementError, type SourceEvents} from '../../src/renderer/sources/source.js';

const noErrors: SourceEvents = {onError: () => {}, onDecoder: () => {}, onAudioTrack: () => {}, onAudioLost: () => {}, onPrerolled: () => {}, onEffectFailed: () => {}};
const fakeSink = (): Gst.Element | null => {
    const sink = Gst.ElementFactory.make('fakesink', null);
    sink?.set_property('sync', true);
    return sink;
};
const stateOf = (s: VideoSource): Gst.State => s.pipeline.get_state(0)[1] ?? Gst.State.VOID_PENDING;

function makeClip(frames: number, name: string, audio = false): string {
    const path = GLib.build_filenamev([tmpDir(), name]);
    const desc = audio
        ? `webmmux name=m ! filesink location=${path} ` +
          `videotestsrc num-buffers=${frames} ! video/x-raw,width=64,height=64,framerate=30/1 ! vp8enc ! m. ` +
          `audiotestsrc wave=silence num-buffers=${Math.ceil(frames * 48000 / 30 / 1024)} ! ` +
          `audio/x-raw,rate=48000,channels=2 ! audioconvert ! vorbisenc ! m.`
        : `videotestsrc num-buffers=${frames} ! video/x-raw,width=64,height=64,framerate=30/1 ! ` +
          `vp8enc ! webmmux ! filesink location=${path}`;
    const gen = Gst.parse_launch(desc) as Gst.Pipeline;
    const bus = gen.get_bus()!;
    gen.set_state(Gst.State.PLAYING);
    const msg = bus.timed_pop_filtered(10_000_000_000,
        Gst.MessageType.EOS | Gst.MessageType.ERROR);
    gen.set_state(Gst.State.NULL);
    if (!msg || msg.type !== Gst.MessageType.EOS)
        throw new Error('failed to generate test clip');
    return path;
}

const clipUri = Gio.File.new_for_path(makeClip(30, 'clip.webm')).get_uri();
const longClipUri = Gio.File.new_for_path(makeClip(60, 'long.webm')).get_uri();
const soundClipUri = Gio.File.new_for_path(makeClip(60, 'sound.webm', true)).get_uri();
const shortClipUri = Gio.File.new_for_path(makeClip(10, 'short.webm')).get_uri();
const positionMs = (s: VideoSource): number => {
    const [ok, pos] = s.pipeline.query_position(Gst.Format.TIME);
    return ok ? pos / 1_000_000 : -1;
};

test('throws MissingElementError when sink is unavailable', () => {
    assertThrows(() => new VideoSource(noErrors, () => null), MissingElementError);
});

test('paintable is null for a sink without one', () => {
    const s = new VideoSource(noErrors, fakeSink);
    assert(s.paintable === null);
    s.dispose();
});

test('plays and pauses a clip', async () => {
    const s = new VideoSource(noErrors, fakeSink);
    s.load(clipUri);
    s.play();
    await waitFor(() => stateOf(s) === Gst.State.PLAYING, 3000);
    s.pause();
    await waitFor(() => stateOf(s) === Gst.State.PAUSED, 3000);
    s.dispose();
});

test('loops at end of stream', async () => {
    const s = new VideoSource(noErrors, fakeSink);
    s.load(shortClipUri);
    s.play();
    await waitFor(() => s.loops >= 2, 8000);
    // The flushing seek makes the state change async; it must settle back to PLAYING.
    await waitFor(() => stateOf(s) === Gst.State.PLAYING, 3000);
    s.dispose();
});

test('load reports gst-error for a missing file', async () => {
    const errors: string[] = [];
    const s = new VideoSource({onError: c => errors.push(c), onDecoder: () => {}, onAudioTrack: () => {}, onAudioLost: () => {}, onPrerolled: () => {}, onEffectFailed: () => {}}, fakeSink);
    s.load('file:///nonexistent/mabel.webm');
    s.play();
    await waitFor(() => errors.length > 0, 3000);
    assertEqual(errors, ['gst-error']);
    s.dispose();
});

test('dispose is idempotent and leaves the pipeline in NULL', () => {
    const s = new VideoSource(noErrors, fakeSink);
    s.load(clipUri);
    s.dispose();
    s.dispose();
    assertEqual(stateOf(s), Gst.State.NULL);
});

test('flags start as video, native video and soft volume, without audio', () => {
    const s = new VideoSource(noErrors, fakeSink);
    assertEqual((s.pipeline as unknown as {flags: number}).flags, 0x51);
    s.dispose();
});

test('pause reaches PAUSED', async () => {
    const s = new VideoSource(noErrors, fakeSink);
    s.load(clipUri);
    s.play();
    await waitFor(() => stateOf(s) === Gst.State.PLAYING, 3000);
    s.pause();
    await waitFor(() => stateOf(s) === Gst.State.PAUSED, 3000);
    assertEqual(stateOf(s), Gst.State.PAUSED);
    s.dispose();
});

test('a source loaded paused shows the middle frame', async () => {
    const s = new VideoSource(noErrors, fakeSink);
    s.load(clipUri);
    await waitFor(() => Math.abs(positionMs(s) - 500) <= 34, 5000);
    assertEqual(stateOf(s), Gst.State.PAUSED);
    s.dispose();
});

test('a source played right away does not seek to the middle', async () => {
    const s = new VideoSource(noErrors, fakeSink);
    s.load(clipUri);
    s.play();
    await waitFor(() => stateOf(s) === Gst.State.PLAYING, 3000);
    // Give a wrongful middle seek time to land, then check the clip is still in its first half.
    const until = GLib.get_monotonic_time() + 250_000;
    await waitFor(() => GLib.get_monotonic_time() > until, 3000);
    const pos = positionMs(s);
    assert(pos >= 0 && pos < 450, `position ${pos} ms`);
    s.dispose();
});

test('load, play and pause in the same tick show the middle frame', async () => {
    const s = new VideoSource(noErrors, fakeSink);
    s.load(clipUri);
    s.play();
    s.play();
    s.pause();
    await waitFor(() => Math.abs(positionMs(s) - 500) <= 34, 5000);
    assertEqual(stateOf(s), Gst.State.PAUSED);
    s.dispose();
});

test('pausing a playing video does not jump to the middle', async () => {
    const s = new VideoSource(noErrors, fakeSink);
    s.load(longClipUri);
    s.play();
    await waitFor(() => positionMs(s) > 100, 5000);
    s.pause();
    await waitFor(() => stateOf(s) === Gst.State.PAUSED, 3000);
    const at = positionMs(s);
    const until = GLib.get_monotonic_time() + 300_000;
    await waitFor(() => GLib.get_monotonic_time() > until, 3000);
    const after = positionMs(s);
    assert(after < 600 && Math.abs(after - at) <= 60, `paused at ${at} ms, now ${after} ms`);
    s.dispose();
});

test('an error leaves the pipeline in NULL', async () => {
    let done = false;
    const s = new VideoSource({onError: () => { done = true; }, onDecoder: () => {}, onAudioTrack: () => {}, onAudioLost: () => {}, onPrerolled: () => {}, onEffectFailed: () => {}}, fakeSink);
    s.load('file:///nonexistent/mabel.webm');
    await waitFor(() => done, 3000);
    assertEqual(stateOf(s), Gst.State.NULL);
    s.dispose();
});

test('calls after dispose are ignored', () => {
    const s = new VideoSource(noErrors, fakeSink);
    s.dispose();
    s.load(clipUri);
    s.play();
    s.pause();
    assertEqual(stateOf(s), Gst.State.NULL);
});

test('load switches to a new uri on a live pipeline', async () => {
    const s = new VideoSource(noErrors, fakeSink);
    s.load(shortClipUri);
    s.play();
    await waitFor(() => stateOf(s) === Gst.State.PLAYING, 3000);
    s.load(longClipUri);
    await waitFor(() => stateOf(s) === Gst.State.PAUSED, 3000);
    await waitFor(() => {
        const [ok, d] = s.pipeline.query_duration(Gst.Format.TIME);
        return ok && Math.abs(d / 1_000_000 - 2000) < 100;
    }, 3000);
    assertEqual((s.pipeline as unknown as {currentUri: string}).currentUri, longClipUri);
    s.dispose();
});

test('a new load while paused seeks to the middle of the new clip', async () => {
    const s = new VideoSource(noErrors, fakeSink);
    s.load(shortClipUri);
    await waitFor(() => Math.abs(positionMs(s) - 167) <= 34, 5000);
    s.load(longClipUri);
    await waitFor(() => Math.abs(positionMs(s) - 1000) <= 34, 5000);
    s.dispose();
});

test('onDecoder fires once per load with a non-empty name', async () => {
    const seen: [string, boolean][] = [];
    const s = new VideoSource({onError: () => {}, onDecoder: (f, h) => seen.push([f, h]), onAudioTrack: () => {}, onAudioLost: () => {}, onPrerolled: () => {}, onEffectFailed: () => {}}, fakeSink);
    s.load(clipUri);
    await waitFor(() => seen.length > 0, 5000);
    s.play();
    await waitFor(() => stateOf(s) === Gst.State.PLAYING, 3000);
    assertEqual(seen.length, 1);
    assert(seen[0][0].length > 0 && typeof seen[0][1] === 'boolean', JSON.stringify(seen));
    s.load(clipUri);
    await waitFor(() => seen.length === 2, 5000);
    s.dispose();
});

test('load with a start position prerolls there, not in the middle', async () => {
    // 0.4 s into a 2 s clip: the middle (1 s) is far outside the accepted window.
    const s = new VideoSource(noErrors, fakeSink);
    s.load(longClipUri, 400_000_000);
    await waitFor(() => positionMs(s) >= 250 && positionMs(s) <= 550, 5000);
    const until = GLib.get_monotonic_time() + 300_000;
    await waitFor(() => GLib.get_monotonic_time() > until, 3000);
    const pos = positionMs(s);
    assert(pos >= 250 && pos <= 550, `position ${pos} ms`);
    assertEqual(stateOf(s), Gst.State.PAUSED);
    s.dispose();
});

test('seekStart on a playing source returns to the start', async () => {
    const s = new VideoSource(noErrors, fakeSink);
    s.load(longClipUri);
    s.play();
    await waitFor(() => positionMs(s) > 700, 5000);
    s.seekStart();
    await waitFor(() => positionMs(s) >= 0 && positionMs(s) < 500, 3000);
    s.dispose();
});

test('position is null before preroll and a number after', async () => {
    const s = new VideoSource(noErrors, fakeSink);
    assert(s.position() === null);
    s.load(clipUri);
    await waitFor(() => s.position() !== null, 5000);
    assert(typeof s.position() === 'number');
    s.dispose();
});

test('onPrerolled fires once per load, after the seek, with the position at the destination', async () => {
    const seen: (number | null)[] = [];
    let src: VideoSource | null = null;
    const s = new VideoSource({onError: () => {}, onDecoder: () => {},
        onAudioTrack: () => {}, onAudioLost: () => {}, onPrerolled: () => seen.push(src?.position() ?? null), onEffectFailed: () => {}}, fakeSink);
    src = s;
    s.load(longClipUri, 400_000_000);
    await waitFor(() => seen.length > 0, 5000);
    const until = GLib.get_monotonic_time() + 500_000;
    await waitFor(() => GLib.get_monotonic_time() > until, 3000);
    assertEqual(seen.length, 1);
    const at = seen[0] ?? -1;
    assert(at >= 250_000_000 && at <= 550_000_000, `position at the event ${at} ns`);
    s.load(longClipUri);
    await waitFor(() => seen.length === 2, 5000);
    const mid = seen[1] ?? -1;
    assert(mid >= 800_000_000 && mid <= 1_200_000_000, `middle position at the event ${mid} ns`);
    s.dispose();
});

// ---- sound ----
type Flagged = {flags: number; volume: number};
const flagsOf = (s: VideoSource): number => (s.pipeline as unknown as Flagged).flags;
const silentSink = (): Gst.Element => {
    const sink = Gst.ElementFactory.make('fakesink', null)!;
    sink.set_property('sync', true);
    sink.set_property('enable-last-sample', true);
    return sink;
};
const lastSample = (sink: Gst.Element): unknown => (sink as unknown as {last_sample: unknown}).last_sample;
const wait = (ms: number): Promise<void> => {
    const until = GLib.get_monotonic_time() + ms * 1000;
    return waitFor(() => GLib.get_monotonic_time() > until, ms + 3000);
};

test('onAudioTrack reports the track once per load, true with sound and false without', async () => {
    const seen: boolean[] = [];
    const s = new VideoSource({...noErrors, onAudioTrack: p => seen.push(p)}, fakeSink, silentSink);
    s.load(soundClipUri);
    await waitFor(() => seen.length > 0, 5000);
    s.play();
    await wait(300);
    assertEqual(seen, [true]);
    s.load(clipUri);
    await waitFor(() => seen.length === 2, 5000);
    await wait(200);
    assertEqual(seen, [true, false]);
    s.dispose();
});

test('setAudio toggles the audio flag live; audio reaches the audio sink and video keeps advancing', async () => {
    const sink = silentSink();
    const s = new VideoSource(noErrors, fakeSink, () => sink);
    assertEqual(flagsOf(s) & 0x12, 0x10);
    s.load(soundClipUri);
    s.setAudio(true);
    assert((flagsOf(s) & 0x2) !== 0, 'audio flag on');
    s.play();
    await wait(500);
    assert(lastSample(sink) !== null, 'audio sink received a sample');
    s.setAudio(false);
    // The audio branch of a live pipeline stays (see setAudio): the caller silences it by volume.
    assert((flagsOf(s) & 0x2) !== 0, 'audio flag stays on while the pipeline lives');
    const at = positionMs(s);
    await wait(300);
    assert(positionMs(s) > at, 'position still grows');
    s.load(soundClipUri);
    assertEqual(flagsOf(s) & 0x2, 0);
    s.setAudio(true);
    assert((flagsOf(s) & 0x2) !== 0, 'audio flag can be turned on again');
    s.dispose();
});

test('setVolume sets the pipeline volume', () => {
    const s = new VideoSource(noErrors, fakeSink, silentSink);
    s.setVolume(0.3);
    assert(Math.abs((s.pipeline as unknown as Flagged).volume - 0.3) < 1e-6);
    s.dispose();
});

// ---- turning the sound on near the end of an mp4 whose audio is shorter than the video ----
// qtdemux reads the whole file ahead of playback and sends EOS on the (unlinked, discarded) audio stream long
// before the video ends. Linking the audio chain after that leaves the new audio sink waiting for data that never
// comes: the pipeline sticks in PAUSED pending PLAYING. A webm clip does not reproduce it (matroskademux holds the EOS).
const hasElement = (n: string): boolean => Gst.ElementFactory.find(n) !== null;
const hasMp4Encoders = ['x264enc', 'opusenc', 'mp4mux', 'opusdec'].every(hasElement)
    && ['avdec_h264', 'openh264dec'].some(hasElement);

/** 4 s of H.264 video with 1 s of Opus audio. */
function makeShortAudioMp4(): string {
    const path = GLib.build_filenamev([tmpDir(), 'short-audio.mp4']);
    const gen = Gst.parse_launch(`mp4mux name=m ! filesink location=${path} ` +
        'videotestsrc num-buffers=120 ! video/x-raw,width=64,height=64,framerate=30/1 ! x264enc ! m. ' +
        'audiotestsrc wave=silence num-buffers=47 ! audio/x-raw,rate=48000,channels=2 ! audioconvert ! opusenc ! m.') as Gst.Pipeline;
    gen.set_state(Gst.State.PLAYING);
    const msg = gen.get_bus()!.timed_pop_filtered(10_000_000_000, Gst.MessageType.EOS | Gst.MessageType.ERROR);
    gen.set_state(Gst.State.NULL);
    if (!msg || msg.type !== Gst.MessageType.EOS)
        throw new Error('failed to generate the mp4 test clip');
    return Gio.File.new_for_path(path).get_uri();
}

const shortAudioMp4Uri = hasMp4Encoders ? makeShortAudioMp4() : '';
const skipNoMp4 = (): boolean => {
    if (!hasMp4Encoders)
        print('# skip: x264enc, opusenc, mp4mux, opusdec or an H.264 software decoder missing');
    return !hasMp4Encoders;
};

/** Plays the mp4 with the sound off and waits until the audio EOS is long gone (2.5 s into the 4 s clip). */
async function playPastAudioEnd(s: VideoSource): Promise<number> {
    s.load(shortAudioMp4Uri);
    s.setVolume(0);
    s.play();
    await waitFor(() => positionMs(s) >= 2500, 6000);
    return positionMs(s);
}

const stateNames = (s: VideoSource): string => {
    const [, cur, pending] = s.pipeline.get_state(0);
    return `${Gst.Element.state_get_name(cur ?? Gst.State.VOID_PENDING)}/${Gst.Element.state_get_name(pending ?? Gst.State.VOID_PENDING)}`;
};

/**
 * True when the playing source reaches the end of the 4 s clip and loops within `ms`. A frozen pipeline still
 * advances a few hundred ms (queued frames) before it stops, so a small position change proves nothing.
 */
async function loopsWithin(s: VideoSource, ms: number): Promise<boolean> {
    const loops = s.loops;
    try {
        await waitFor(() => s.loops > loops, ms);
        return true;
    } catch {
        return false;
    }
}

/** Counts seek_simple calls on the pipeline (an own property shadows the GObject method). */
function countSeeks(s: VideoSource): number[] {
    const targets: number[] = [];
    const p = s.pipeline as unknown as {seek_simple(f: Gst.Format, fl: Gst.SeekFlags, ns: number): boolean};
    const orig = p.seek_simple.bind(p);
    p.seek_simple = (f, fl, ns) => {
        targets.push(ns);
        return orig(f, fl, ns);
    };
    return targets;
}

test('turning the sound on near the end of an mp4 with short audio does not freeze the video', async () => {
    if (skipNoMp4())
        return;
    const s = new VideoSource(noErrors, fakeSink, silentSink);
    const at = await playPastAudioEnd(s);
    s.setAudio(true);
    const ok = await loopsWithin(s, 3000);
    assert(ok, `frozen after setAudio(true) at ${at} ms: position ${positionMs(s)} ms, loops ${s.loops}, ` +
        `state ${stateNames(s)}`);
    s.dispose();
});

test('the resync seek keeps the position (no jump back to the start)', async () => {
    if (skipNoMp4())
        return;
    const s = new VideoSource(noErrors, fakeSink, silentSink);
    const seeks = countSeeks(s);
    const at = await playPastAudioEnd(s);
    s.setAudio(true);
    assertEqual(seeks.length, 1, 'one seek');
    const target = seeks[0] / 1_000_000;
    assert(target >= at - 50 && target <= at + 300, `seek target ${target} ms, position before ${at} ms`);
    s.dispose();
});

test('setAudio(true) twice seeks once; setAudio(false) then true on a live pipeline never seeks again', async () => {
    if (skipNoMp4())
        return;
    const s = new VideoSource(noErrors, fakeSink, silentSink);
    const seeks = countSeeks(s);
    await playPastAudioEnd(s);
    s.setAudio(true);
    s.setAudio(true);
    await wait(300);
    s.setAudio(false);
    s.setAudio(true);
    assertEqual(seeks.length, 1, 'seeks');
    s.dispose();
});

test('the sound turned on while paused past the audio end: stays paused, then plays', async () => {
    if (skipNoMp4())
        return;
    const s = new VideoSource(noErrors, fakeSink, silentSink);
    await playPastAudioEnd(s);
    s.pause();
    await waitFor(() => stateOf(s) === Gst.State.PAUSED, 3000);
    const at = positionMs(s);
    s.setAudio(true);
    await wait(500);
    assertEqual(stateNames(s), 'PAUSED/VOID_PENDING', 'state after setAudio while paused');
    // While paused past the audio end, the position query is unreliable (observed: twice the real value once the
    // audio sink prerolled on EOS); what matters is where playback resumes.
    s.play();
    await waitFor(() => stateOf(s) === Gst.State.PLAYING, 3000);
    const resumed = positionMs(s);
    assert(resumed >= at - 60 && resumed <= at + 400, `paused at ${at} ms, resumed at ${resumed} ms`);
    assert(await loopsWithin(s, 3000), `frozen after play(): position ${positionMs(s)} ms, loops ${s.loops}`);
    s.dispose();
});

test('the sound turned on during the first preroll seek keeps that seek (start position) and plays', async () => {
    if (skipNoMp4())
        return;
    const s = new VideoSource(noErrors, fakeSink, silentSink);
    const seeks = countSeeks(s);
    // Start at 3 s: past the audio end, where a lost EOS would freeze the video.
    s.load(shortAudioMp4Uri, 3_000_000_000);
    s.setVolume(0);
    await waitFor(() => seeks.length > 0, 5000);
    s.setAudio(true);
    await waitFor(() => stateOf(s) === Gst.State.PAUSED && positionMs(s) >= 2900, 5000);
    assertEqual(seeks[0], 3_000_000_000, 'first seek target');
    assert(seeks.every(ns => ns >= 2_900_000_000), `seek targets ${JSON.stringify(seeks)}`);
    s.play();
    assert(await loopsWithin(s, 3000), `frozen after play(): position ${positionMs(s)} ms, loops ${s.loops}`);
    s.dispose();
});

test('the sound turned on during the middle-frame seek keeps the middle frame and plays', async () => {
    if (skipNoMp4())
        return;
    const s = new VideoSource(noErrors, fakeSink, silentSink);
    const seeks = countSeeks(s);
    // Loaded paused: the first preroll seeks to the middle (2 s), past the 1 s audio.
    s.load(shortAudioMp4Uri);
    s.setVolume(0);
    await waitFor(() => seeks.length > 0, 5000);
    s.setAudio(true);
    await wait(500);
    assert(seeks.every(ns => Math.abs(ns - 2_000_000_000) <= 50_000_000), `seek targets ${JSON.stringify(seeks)}`);
    s.play();
    await waitFor(() => stateOf(s) === Gst.State.PLAYING, 3000);
    const resumed = positionMs(s);
    assert(resumed >= 1950 && resumed <= 2400, `resumed at ${resumed} ms`);
    assert(await loopsWithin(s, 3000), `frozen after play(): position ${positionMs(s)} ms, loops ${s.loops}`);
    s.dispose();
});

const hasAlsa = Gst.ElementFactory.find('alsasink') !== null;
test('an audio sink error falls back to silence: onAudioLost once, no onError, the video plays on', async () => {
    if (!hasAlsa)
        return;
    const lost: string[] = [];
    const errors: string[] = [];
    let made = 0;
    const factory = (): Gst.Element => {
        made++;
        const el = Gst.ElementFactory.make('alsasink', null)!;
        el.set_property('device', 'mabel-nonexistent');
        return el;
    };
    const s = new VideoSource({...noErrors, onError: c => errors.push(c), onAudioLost: m => lost.push(m)}, fakeSink, factory);
    s.setAudio(true);
    s.load(soundClipUri);
    s.play();
    await waitFor(() => positionMs(s) > 500, 3000);
    await wait(200);
    assertEqual([lost.length, errors], [1, []]);
    assertEqual(flagsOf(s) & 0x2, 0);
    const before = made;
    s.load(soundClipUri);
    assertEqual(made, before + 1);
    s.dispose();
});

test('an error from the fallback sink after a failure does not loop: onAudioLost once, then a normal onError', async () => {
    const lost: string[] = [];
    const errors: string[] = [];
    let fallback: Gst.Element | null = null;
    const failing = (): Gst.Element => {
        const el = Gst.ElementFactory.make('fakesink', null)!;
        el.set_property('state-error', 2); // fail on READY -> PAUSED
        return el;
    };
    const s = new VideoSource({...noErrors, onError: c => errors.push(c), onAudioLost: m => lost.push(m)},
        fakeSink, failing, () => (fallback = silentSink()));
    s.setAudio(true);
    s.load(soundClipUri);
    s.play();
    await waitFor(() => lost.length === 1 && fallback !== null, 3000);
    await waitFor(() => positionMs(s) > 100, 3000);
    // The silent fallback itself reports an error (e.g. an element failing mid-stream).
    const err = GLib.Error.new_literal(Gst.StreamError.quark(), Gst.StreamError.FAILED, 'fallback broke');
    s.pipeline.get_bus()!.post(Gst.Message.new_error(fallback!, err, 'debug'));
    await waitFor(() => errors.length > 0, 3000);
    await wait(300);
    assertEqual([lost.length, errors], [1, ['gst-error']]);
    s.dispose();
});
