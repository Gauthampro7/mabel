import Gst from 'gi://Gst?version=1.0';
import type Gdk from 'gi://Gdk?version=4.0';
import {isHardwareKlass, isVideoDecoderKlass} from '../../common/decoder.js';
import {makeLogger} from '../../common/log.js';
import {MissingElementError, type Source, type SourceEvents} from './source.js';

Gst.init(null as unknown as string[]); // typings reject null, GJS requires it

const log = makeLogger('[mabel-renderer]');

// playbin flags: GST_PLAY_FLAG_VIDEO (0x1) | GST_PLAY_FLAG_NATIVE_VIDEO (0x40) | GST_PLAY_FLAG_SOFT_VOLUME (0x10).
// SOFT_VOLUME makes the volume a pipeline element (never the per-application system volume).
// GST_PLAY_FLAG_AUDIO (0x2) is added live while the sound is on.
const PLAYBIN_FLAGS = 0x1 | 0x40 | 0x10;
const FLAG_AUDIO = 0x2;

/**
 * Looping video source: playbin -> video sink (gtk4paintablesink by default).
 * Only main-thread bus signals are used; GJS blocks callbacks from streaming threads.
 */
export class VideoSource implements Source {
    readonly pipeline: Gst.Element;
    readonly paintable: Gdk.Paintable | null;
    loops = 0;

    private readonly bus: Gst.Bus;
    private readonly handlerIds: number[] = [];
    private disposed = false;
    private wantPlaying = false;
    private prerolled = false;
    private seeking = false;
    private startNs: number | undefined;
    private uri = '';
    private audioEnabled = false;
    /** The audio flag currently set on the playbin. */
    private audioFlagOn = false;
    /** The audio sink failed in this load(): audio stays off (silent sink) until the next load(). */
    private audioFailed = false;
    /** onDecoder/onAudioTrack already fired for this load() (a recovery reload must not repeat them). */
    private reported = false;
    private audioSink: Gst.Element;
    /** The first preroll of this load() triggered a seek; onPrerolled fires when that seek completes. */
    private pendingPrerolled = false;
    /** The sound was turned on while the first preroll seek was pending: resync once it lands. */
    private resyncAfterSeek = false;
    /** Last position a query returned in this load(); the fallback when a query fails. */
    private lastPositionNs: number | undefined;

    constructor(
        private readonly events: SourceEvents,
        sinkFactory: () => Gst.Element | null = () => Gst.ElementFactory.make('gtk4paintablesink', null),
        private readonly audioSinkFactory: () => Gst.Element | null = () => Gst.ElementFactory.make('autoaudiosink', null),
        private readonly fallbackSinkFactory: () => Gst.Element | null = () => Gst.ElementFactory.make('fakesink', null),
    ) {
        const sink = sinkFactory();
        if (!sink)
            throw new MissingElementError('gtk4paintablesink');
        const playbin = Gst.ElementFactory.make('playbin', null);
        if (!playbin)
            throw new MissingElementError('playbin');

        playbin.set_property('video-sink', sink);
        playbin.set_property('flags', PLAYBIN_FLAGS);
        this.pipeline = playbin;
        this.audioSink = this.makeAudioSink();
        playbin.set_property('audio-sink', this.audioSink);
        this.paintable = 'paintable' in sink
            ? (sink as Gst.Element & {paintable: Gdk.Paintable}).paintable
            : null;

        this.bus = playbin.get_bus()!;
        this.bus.add_signal_watch();
        this.handlerIds.push(
            this.bus.connect('message::eos', () => this.onEos()),
            this.bus.connect('message::async-done', () => this.onAsyncDone()),
            this.bus.connect('message::error', (_bus: Gst.Bus, msg: Gst.Message) => {
                const [err] = msg.parse_error();
                if (!this.audioFailed && this.isFromAudioSink(msg)) {
                    this.recoverFromAudioError(err?.message ?? 'unknown audio error');
                    return;
                }
                this.pipeline.set_state(Gst.State.NULL);
                this.events.onError('gst-error', err?.message ?? 'unknown GStreamer error');
            }),
        );
    }

    load(uri: string, startNs?: number): void {
        if (this.disposed)
            return;
        this.wantPlaying = false;
        this.reported = false;
        if (this.audioFailed)
            this.retryAudio();
        this.startPipeline(uri, startNs);
    }

    setAudio(enabled: boolean): void {
        if (this.disposed)
            return;
        this.audioEnabled = enabled;
        // Never take the audio away from a live pipeline: removing a real audio sink (pulsesink, the pipeline
        // clock provider) posts CLOCK_LOST and leaves the pipeline in PLAYING with a frozen position.
        // The caller fades the volume to 0 instead; the flag goes off at the next load().
        if (!enabled && this.audioFlagOn)
            return;
        const wasOn = this.audioFlagOn;
        // Read before the flag changes: the reconfiguration it triggers can make the query fail.
        const at = this.queryPosition();
        this.applyFlags();
        if (!wasOn && this.audioFlagOn)
            this.resyncAudio(at);
    }

    /**
     * The audio branch was just linked on a live pipeline. The demuxer may have sent the audio EOS long ago
     * (mp4: qtdemux reads ahead and the audio ended before the video), and while the flag was off that EOS was
     * dropped: the new audio sink would wait forever for a first buffer and the pipeline sticks in PAUSED pending
     * PLAYING. A flushing seek to the current position makes the demuxer resend the audio (or its EOS).
     * The seek keeps the play state (a paused pipeline prerolls again, paused).
     */
    private resyncAudio(at: number | null): void {
        if (!this.prerolled)
            return; // Nothing streamed yet; the first preroll (and its own seek, if any) links the audio in time.
        if (this.seeking) {
            // Never replace a pending middle-frame/start seek: repeat it once that seek lands.
            this.resyncAfterSeek = true;
            return;
        }
        const ns = at ?? this.lastPositionNs ?? this.startNs;
        if (ns === undefined) {
            log.info('sound on: position unknown, no resync seek');
            return;
        }
        log.info(`sound on: resync seek to ${Math.round(ns / 1_000_000)} ms`);
        if (!this.pipeline.seek_simple(Gst.Format.TIME, Gst.SeekFlags.FLUSH | Gst.SeekFlags.ACCURATE, ns))
            log.warn('resync seek after turning the sound on failed');
    }

    setVolume(linear: number): void {
        if (this.disposed)
            return;
        this.pipeline.set_property('volume', linear);
    }

    private startPipeline(uri: string, startNs?: number): void {
        this.uri = uri;
        this.prerolled = false;
        this.seeking = false;
        this.pendingPrerolled = false;
        this.resyncAfterSeek = false;
        this.lastPositionNs = undefined;
        this.startNs = startNs !== undefined && startNs > 0 ? startNs : undefined;
        // READY discards the previous preroll and any pending seek, so a new uri takes effect on a live pipeline.
        this.pipeline.set_state(Gst.State.READY);
        this.applyFlags();
        this.pipeline.set_property('uri', uri);
        this.pipeline.set_state(Gst.State.PAUSED);
    }

    /** A new load() gets a fresh audio sink after a failure; a recovery reload keeps the silent one. */
    private retryAudio(): void {
        this.audioFailed = false;
        this.audioSink = this.makeAudioSink();
        this.pipeline.set_property('audio-sink', this.audioSink);
    }

    private makeAudioSink(): Gst.Element {
        return this.audioSinkFactory() ?? Gst.ElementFactory.make('fakesink', null)!;
    }

    private applyFlags(): void {
        const audio = this.audioEnabled && !this.audioFailed;
        this.audioFlagOn = audio;
        this.pipeline.set_property('flags', audio ? PLAYBIN_FLAGS | FLAG_AUDIO : PLAYBIN_FLAGS);
    }

    private isFromAudioSink(msg: Gst.Message): boolean {
        let el = msg.src as Gst.Object | null;
        while (el) {
            if (el === this.audioSink)
                return true;
            el = el.get_parent();
        }
        return false;
    }

    /** Audio failed (device busy, no server...): fall back to a silent sink, keep the video playing from where it was. */
    private recoverFromAudioError(message: string): void {
        const play = this.wantPlaying;
        const [ok, pos] = this.pipeline.query_position(Gst.Format.TIME);
        const at = ok && pos > 0 ? pos : this.startNs;
        this.pipeline.set_state(Gst.State.NULL);
        this.audioFailed = true;
        this.audioSink = this.fallbackSinkFactory() ?? Gst.ElementFactory.make('fakesink', null)!;
        this.pipeline.set_property('audio-sink', this.audioSink);
        this.events.onAudioLost(message);
        this.startPipeline(this.uri, at);
        if (play)
            this.play();
    }

    seekStart(): void {
        if (this.disposed)
            return;
        const ok = this.pipeline.seek_simple(Gst.Format.TIME, Gst.SeekFlags.FLUSH | Gst.SeekFlags.KEY_UNIT, 0);
        if (!ok)
            log.warn('seek to start failed');
    }

    position(): number | null {
        if (this.disposed || !this.prerolled)
            return null;
        return this.queryPosition();
    }

    /** Current position of a prerolled pipeline (remembered as the fallback), or null. */
    private queryPosition(): number | null {
        if (!this.prerolled)
            return null;
        const [ok, pos] = this.pipeline.query_position(Gst.Format.TIME);
        if (!ok || pos < 0)
            return null;
        this.lastPositionNs = pos;
        return pos;
    }

    play(): void {
        if (this.disposed)
            return;
        this.wantPlaying = true;
        this.pipeline.set_state(Gst.State.PLAYING);
    }

    pause(): void {
        if (this.disposed)
            return;
        this.wantPlaying = false;
        this.pipeline.set_state(Gst.State.PAUSED);
    }

    dispose(): void {
        if (this.disposed)
            return;
        this.disposed = true;
        for (const id of this.handlerIds)
            this.bus.disconnect(id);
        this.handlerIds.length = 0;
        this.bus.remove_signal_watch();
        this.pipeline.set_state(Gst.State.NULL);
    }

    /**
     * First preroll after load(): if the last intent is "paused", show the middle frame (videos often fade
     * in from black; it is also the frame the static wallpaper uses). Decided once per load(), whether or
     * not it seeks: later async-done messages (the seek itself, PLAYING -> PAUSED) must never seek.
     */
    private onAsyncDone(): void {
        if (this.seeking) {
            this.seeking = false;
            if (this.pendingPrerolled) {
                this.pendingPrerolled = false;
                this.events.onPrerolled();
            }
            if (this.resyncAfterSeek) {
                this.resyncAfterSeek = false;
                this.resyncAudio(this.queryPosition());
            }
            return;
        }
        if (this.prerolled)
            return;
        this.prerolled = true;
        if (!this.reported) {
            this.reported = true;
            this.reportDecoder();
            this.events.onAudioTrack((this.pipeline as unknown as {n_audio: number}).n_audio > 0);
        }
        if (this.startNs !== undefined) {
            // A requested start position replaces the middle-frame seek, playing or paused.
            this.seekAfterPreroll(this.startNs);
            return;
        }
        if (this.wantPlaying) {
            this.events.onPrerolled();
            return;
        }
        const [ok, duration] = this.pipeline.query_duration(Gst.Format.TIME);
        if (!ok || duration <= 0) {
            this.events.onPrerolled();
            return;
        }
        this.seekAfterPreroll(Math.floor(duration / 2));
    }

    /** Seeks to `ns`; onPrerolled fires when it completes (at once when the seek could not start). */
    private seekAfterPreroll(ns: number): void {
        this.seeking = this.pipeline.seek_simple(Gst.Format.TIME, Gst.SeekFlags.FLUSH | Gst.SeekFlags.ACCURATE, ns);
        if (this.seeking)
            this.pendingPrerolled = true;
        else
            this.events.onPrerolled();
    }

    /** Reports the first video decoder in the pipeline. Runs on the bus handler (main thread). */
    private reportDecoder(): void {
        const it = this.pipeline instanceof Gst.Bin ? this.pipeline.iterate_recurse() : null;
        if (!it)
            return;
        for (;;) {
            const [res, el] = it.next();
            if (res !== Gst.IteratorResult.OK)
                return;
            const factory = (el as Gst.Element | null)?.get_factory();
            const klass = factory?.get_metadata('klass');
            if (factory && klass && isVideoDecoderKlass(klass)) {
                this.events.onDecoder(factory.get_name() ?? '', isHardwareKlass(klass));
                return;
            }
        }
    }

    private onEos(): void {
        this.loops++;
        const ok = this.pipeline.seek_simple(Gst.Format.TIME, Gst.SeekFlags.FLUSH | Gst.SeekFlags.KEY_UNIT, 0);
        if (!ok)
            log.warn('seek to start after EOS failed; the video will stay frozen');
    }
}
