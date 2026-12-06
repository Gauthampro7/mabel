import Gst from 'gi://Gst?version=1.0';
import type Gdk from 'gi://Gdk?version=4.0';
import {isHardwareKlass, isVideoDecoderKlass} from '../../common/decoder.js';
import {asciiGeometry, type AsciiGeometry} from '../../common/ascii.js';
import {makeLogger} from '../../common/log.js';
import {AsciiBin, loadAsciiShader} from '../ascii-effect.js';
import {MissingElementError, type AsciiTarget, type Source, type SourceEvents} from './source.js';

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
    /** The real video sink; inside the ASCII bin while the effect is on. */
    private readonly plainSink: Gst.Element;
    /** ASCII effect state; geometry is null until the video size is known (first preroll of a load). */
    /** `videoSize`: the clip's size once its caps were seen; kept because READY clears them before a restart. */
    private ascii: {chain: AsciiBin; target: AsciiTarget; geometry: AsciiGeometry | null;
        videoSize: [number, number] | null} | null = null;
    /** The target whose effect failed; not retried until the settings or monitor change. */
    private failedTarget: string | null = null;

    constructor(
        private readonly events: SourceEvents,
        sinkFactory: () => Gst.Element | null = () => Gst.ElementFactory.make('gtk4paintablesink', null),
        private readonly audioSinkFactory: () => Gst.Element | null = () => Gst.ElementFactory.make('autoaudiosink', null),
        private readonly fallbackSinkFactory: () => Gst.Element | null = () => Gst.ElementFactory.make('fakesink', null),
        private readonly asciiBinFactory: (sink: Gst.Element) => AsciiBin = sink => AsciiBin.create(sink, loadAsciiShader()),
    ) {
        const sink = sinkFactory();
        if (!sink)
            throw new MissingElementError('gtk4paintablesink');
        const playbin = Gst.ElementFactory.make('playbin', null);
        if (!playbin)
            throw new MissingElementError('playbin');

        this.plainSink = sink;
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
                if (this.ascii?.chain.contains(msg.src)) {
                    this.effectFailed(err?.message ?? 'unknown ASCII effect error');
                    return;
                }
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
        this.startPipeline(uri, startNs, true);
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

    setAscii(target: AsciiTarget | null): void {
        if (this.disposed)
            return;
        if (target === null) {
            this.failedTarget = null;
            if (this.ascii)
                this.swapToPlainSink();
            return;
        }
        if (this.failedTarget === JSON.stringify(target))
            return;
        this.failedTarget = null;
        if (!this.ascii) {
            const at = this.currentPosition(); // before NULL: the position query fails afterwards
            let chain: AsciiBin;
            try {
                // Built around the real sink, so it must leave the playbin first (NULL, then unset).
                this.detachSink();
                chain = this.asciiBinFactory(this.plainSink);
            } catch (e) {
                this.pipeline.set_property('video-sink', this.plainSink);
                this.restart(at);
                this.failedTarget = JSON.stringify(target);
                this.events.onEffectFailed(e instanceof Error ? e.message : String(e));
                return;
            }
            chain.setUniforms(target.settings);
            this.ascii = {chain, target, geometry: null, videoSize: null};
            this.pipeline.set_property('video-sink', chain.bin);
            this.restart(at);
            return;
        }
        const old = this.ascii.target;
        this.ascii.target = target;
        this.ascii.chain.setUniforms(target.settings);
        const sized = old.settings.cellPx === target.settings.cellPx && old.monitorW === target.monitorW &&
            old.monitorH === target.monitorH && old.fit === target.fit;
        if (sized || this.ascii.geometry === null)
            return; // glow/dark only (live), or the first preroll still has to size the chain
        const at = this.currentPosition(); // before applyGeometry leaves the pipeline in READY
        if (this.applyGeometry())
            this.restart(at);
    }

    /** Back to the plain sink after the effect was on. */
    private swapToPlainSink(): void {
        const chain = this.ascii!.chain;
        this.ascii = null;
        const at = this.currentPosition();
        this.detachSink();
        chain.releaseSink();
        this.pipeline.set_property('video-sink', this.plainSink);
        this.restart(at);
    }

    /** NULL and no video sink: the current sink (plain or the ASCII bin) leaves the playbin. */
    private detachSink(): void {
        this.pipeline.set_state(Gst.State.NULL);
        // set_property() cannot take null for an object property in GJS; the property setter can.
        (this.pipeline as unknown as {video_sink: Gst.Element | null}).video_sink = null;
    }

    private effectFailed(message: string): void {
        if (!this.ascii)
            return;
        log.warn(`ASCII effect failed, playing the plain video: ${message}`);
        this.failedTarget = JSON.stringify(this.ascii.target);
        this.swapToPlainSink();
        this.events.onEffectFailed(message);
    }

    /**
     * Sizes the chain from the video size on its input; true when the geometry changed, and then the pipeline is left
     * in READY for the caller to prepare it again.
     */
    private applyGeometry(): boolean {
        if (!this.ascii)
            return false;
        const caps = this.ascii.chain.bin.get_static_pad('sink')?.get_current_caps()?.get_structure(0);
        const [okW, cw] = caps?.get_int('width') ?? [false, 0];
        const [okH, ch] = caps?.get_int('height') ?? [false, 0];
        if (okW && okH && cw > 0 && ch > 0)
            this.ascii.videoSize = [cw, ch];
        // A second change before the restart prerolled finds no caps (READY cleared them): use the size seen before.
        if (!this.ascii.videoSize)
            return false;
        const [w, h] = this.ascii.videoSize;
        const t = this.ascii.target;
        const g = asciiGeometry(t.fit, w, h, t.monitorW, t.monitorH, t.settings.cellPx);
        if (JSON.stringify(g) === JSON.stringify(this.ascii.geometry))
            return false;
        this.ascii.geometry = g;
        // READY first: a playing pipeline keeps pushing buffers, and one through the new caps would fail to negotiate
        // (glupload refuses a live size change), posting an error that lands after the restart.
        this.pipeline.set_state(Gst.State.READY);
        this.ascii.chain.setGeometry(g);
        log.info(`ASCII effect: video ${w}x${h} -> ${g.outW}x${g.outH}, grid ${g.gridW}x${g.gridH}`);
        return true;
    }

    /** Position to come back to after a reconfiguration. */
    private currentPosition(): number | undefined {
        return this.queryPosition() ?? this.lastPositionNs ?? this.startNs;
    }

    /**
     * Prepares the loaded clip again at `startNs`, keeping the play state: the GL chain only renegotiates its sizes
     * through READY (glupload refuses a live size change). No-op before the first load().
     */
    private restart(startNs: number | undefined): void {
        if (this.uri === '')
            return;
        const play = this.wantPlaying;
        this.startPipeline(this.uri, startNs);
        if (play)
            this.pipeline.set_state(Gst.State.PLAYING);
    }

    setVolume(linear: number): void {
        if (this.disposed)
            return;
        this.pipeline.set_property('volume', linear);
    }

    /** `newClip`: the video may have another size, so the ASCII chain opens its sizes to learn it again. */
    private startPipeline(uri: string, startNs?: number, newClip = false): void {
        this.uri = uri;
        this.prerolled = false;
        this.seeking = false;
        this.pendingPrerolled = false;
        this.resyncAfterSeek = false;
        this.lastPositionNs = undefined;
        this.startNs = startNs !== undefined && startNs > 0 ? startNs : undefined;
        // READY discards the previous preroll and any pending seek, so a new uri takes effect on a live pipeline.
        this.pipeline.set_state(Gst.State.READY);
        // Sizes fixed for the previous clip would scale this one into its shape; open caps are only safe in READY.
        if (newClip && this.ascii) {
            this.ascii.geometry = null;
            this.ascii.videoSize = null;
            this.ascii.chain.setGeometry(null);
        }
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
        // The ASCII chain went through with open sizes to learn the video size: size it and prepare again (the
        // start position, middle frame and onPrerolled then happen on that second preroll).
        if (this.ascii && this.ascii.geometry === null && this.applyGeometry()) {
            this.restart(this.startNs);
            return;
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
