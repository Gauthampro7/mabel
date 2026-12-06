import {normalizeAscii, type AsciiSettings} from '../common/ascii.js';
import {parseFitMode, type FitMode} from '../common/fit-mode.js';
import type Gdk from 'gi://Gdk?version=4.0';
import type {FailureCode, OutputSpec} from '../common/control-protocol.js';
import {Fader} from './fader.js';
import type {RendererControl} from './control-service.js';
import {MissingElementError, type AsciiTarget, type Source, type SourceEvents} from './sources/source.js';

export interface RendererDeps {
    makeSource(events: SourceEvents): Source;
    /** `onMonitorSize` gets the monitor's physical size (pixels) when the window learns it and on every change. */
    makeWindow(monitor: number, paintable: Gdk.Paintable | null, fit: FitMode, offload: boolean,
        onMonitorSize: (width: number, height: number) => void): RendererWindow;
    emitReady(): void;
    emitFailed(code: FailureCode, message: string): void;
    emitOutputFailed(monitor: number, message: string): void;
    emitDecoder(monitor: number, factory: string, hardware: boolean): void;
    emitPosition(monitor: number, ns: number): void;
    emitAudioTrack(monitor: number, present: boolean): void;
    /** The ASCII effect could not run on this monitor; its video keeps playing without it. */
    emitEffectFailed(monitor: number, message: string): void;
    /** Repeating timer; returns the cancel function. */
    every(ms: number, fn: () => void): () => void;
    /** Optional diagnostic line (the Shell integration probe reads it). */
    log?(message: string): void;
}

export interface RendererWindow {
    destroy(): void;
    setFit(fit: FitMode): void;
    setOffload(enabled: boolean): void;
}

interface Output {
    /** The video this output shows; a different URI for the same monitor reloads the source. */
    uri: string;
    source: Source;
    window: RendererWindow;
    fader: Fader;
    /** Audio branch currently on (stays on during the fade-out after leaving the sound monitor). */
    audioOn: boolean;
    /** pause() was issued and no play() since. */
    hardPaused: boolean;
    /** Physical size of the monitor, once the window knows it (the ASCII effect is sized from it). */
    monitorSize: [number, number] | null;
}

const POSITION_INTERVAL_MS = 2000;
const MISSING_SINK_HINT = 'instale gstreamer1-plugin-gtk4 (gst-plugins-rs)';

/** Diagnostic text for an output's position: `20512ms`, or `?` when unknown. */
function positionText(output: Output | undefined): string {
    const ns = output?.source.position() ?? null;
    return ns === null ? '?' : `${Math.round(ns / 1_000_000)}ms`;
}

/** Owns one (source, window) pair per active monitor. No GTK imports: testable without a display. */
export class Renderer implements RendererControl {
    private readonly outputs = new Map<number, Output>();
    private readySent = false;
    private quitting = false;
    private sinkMissing = false;
    private readonly paused = new Set<number>();
    private fit: FitMode = 'fill';
    private offload = true;
    private ascii: AsciiSettings | null = null;
    private soundMonitor = -1;
    private volume = 0;
    private muted = false;
    private readonly cancelTimer: () => void;

    constructor(private readonly deps: RendererDeps) {
        this.cancelTimer = deps.every(POSITION_INTERVAL_MS, () => this.emitPositions());
    }

    setFitMode(mode: string): void {
        if (this.quitting)
            return;
        this.fit = parseFitMode(mode);
        for (const output of this.outputs.values()) {
            output.window.setFit(this.fit);
            this.sendAscii(output);
        }
    }

    setAscii(enabled: boolean, cellPx: number, glow: number, darkCharacters: boolean): void {
        if (this.quitting)
            return;
        this.ascii = enabled ? normalizeAscii(cellPx, glow, darkCharacters) : null;
        const s = this.ascii;
        this.deps.log?.(s ? `SetAscii enabled=true cell=${s.cellPx} glow=${s.glow} dark=${s.darkCharacters}`
            : 'SetAscii enabled=false');
        for (const output of this.outputs.values())
            this.sendAscii(output);
    }

    /** The source's ASCII target: null with the effect off or before the monitor size is known. */
    private sendAscii(output: Output): void {
        const target: AsciiTarget | null = this.ascii && output.monitorSize
            ? {settings: this.ascii, monitorW: output.monitorSize[0], monitorH: output.monitorSize[1], fit: this.fit}
            : null;
        output.source.setAscii(target);
    }

    setOffload(enabled: boolean): void {
        if (this.quitting)
            return;
        this.deps.log?.(`SetOffload enabled=${enabled}`);
        this.offload = enabled;
        for (const output of this.outputs.values())
            output.window.setOffload(enabled);
    }

    seekStart(monitor: number): void {
        if (this.quitting)
            return;
        const output = this.outputs.get(monitor);
        this.deps.log?.(`SeekStart monitor=${monitor} position=${positionText(output)}`);
        output?.source.seekStart();
    }

    /**
     * The whole list of outputs: a monitor not listed loses its window, a new one gets a window and loads its
     * video, and one whose URI changed reloads (its startNs, if any, applies). Same URI on the same monitor keeps
     * the playing source untouched. A monitor whose source failed (window removed) is created again here.
     */
    setOutputs(outputs: OutputSpec[]): void {
        if (this.quitting || this.sinkMissing)
            return;
        const wanted = new Map<number, {uri: string; startNs: number | undefined}>();
        for (const [monitor, uri, startNs] of outputs) {
            if (uri !== '')
                wanted.set(monitor, {uri, startNs: startNs >= 0 ? startNs : undefined});
        }
        this.deps.log?.(`SetOutputs ${[...wanted].map(([m, w]) => (w.startNs === undefined ? `${m}` : `${m}@${w.startNs}`)).join(',')}`);
        for (const monitor of [...this.outputs.keys()]) {
            if (!wanted.has(monitor))
                this.removeOutput(monitor);
        }
        for (const [monitor, want] of wanted) {
            const output = this.outputs.get(monitor);
            if (!output) {
                if (!this.addOutput(monitor, want.uri, want.startNs))
                    return;
            } else if (output.uri !== want.uri) {
                output.uri = want.uri;
                this.startLoaded(monitor, output, want.startNs);
            }
        }
        this.maybeReady();
    }

    /** Loads the clip silently (level 0) and, when the monitor plays, starts it and fades the sound in. */
    private startLoaded(monitor: number, output: Output, startNs: number | undefined): void {
        this.deps.log?.(`Load monitor=${monitor}`);
        output.fader.jump(0);
        output.source.load(output.uri, startNs);
        if (this.paused.has(monitor)) {
            output.hardPaused = true;
            // Level is 0: this runs onFaded at once, so a pending audio-off still happens (without a second pause()).
            this.settle(monitor, output);
            return;
        }
        output.hardPaused = false;
        output.source.play();
        this.settle(monitor, output);
    }

    private targetOf(monitor: number): number {
        return monitor === this.soundMonitor && !this.paused.has(monitor) && !this.muted ? this.volume : 0;
    }

    /** Brings one output's audio and fade in line with the current state (sound monitor, volume, mute, play state). */
    private settle(monitor: number, output: Output): void {
        if (monitor === this.soundMonitor && !output.audioOn) {
            output.audioOn = true;
            output.source.setAudio(true);
        }
        output.fader.fadeTo(this.targetOf(monitor), () => this.onFaded(monitor, output));
    }

    /** Runs when a fade reaches its target; decides from the state of that moment, so a stale intent never fires. */
    private onFaded(monitor: number, output: Output): void {
        if (this.paused.has(monitor) && !output.hardPaused) {
            output.hardPaused = true;
            output.source.pause();
            this.emitPosition(monitor, output);
        }
        if (monitor !== this.soundMonitor && output.audioOn) {
            output.audioOn = false;
            output.source.setAudio(false);
        }
    }

    setSound(monitor: number, volume: number): void {
        if (this.quitting)
            return;
        const v = Number.isNaN(volume) ? 0 : Math.min(1, Math.max(0, volume));
        // Positions at the moment of the call: the sound turned on near the end of a clip once froze the video.
        const positions = [...this.outputs].map(([m, output]) => `${m}:${positionText(output)}`).join(',');
        this.deps.log?.(`SetSound monitor=${monitor} volume=${volume} positions=${positions}`);
        const monitorChanged = monitor !== this.soundMonitor;
        const volumeChanged = v !== this.volume;
        this.soundMonitor = monitor;
        this.volume = v;
        for (const [m, output] of this.outputs) {
            if (monitorChanged) {
                this.settle(m, output);
            } else if (volumeChanged) {
                const target = this.targetOf(m);
                if (output.fader.fading)
                    this.settle(m, output);
                else if (target !== output.fader.level)
                    output.fader.jump(target);
            }
        }
    }

    setMuted(muted: boolean): void {
        if (this.quitting)
            return;
        this.deps.log?.(`SetMuted muted=${muted}`);
        this.muted = muted;
        for (const [m, output] of this.outputs)
            this.settle(m, output);
    }

    private emitPositions(): void {
        if (this.quitting)
            return;
        for (const [monitor, output] of this.outputs) {
            if (!this.paused.has(monitor))
                this.emitPosition(monitor, output);
        }
    }

    private emitPosition(monitor: number, output: Output): void {
        const ns = output.source.position();
        if (ns !== null)
            this.deps.emitPosition(monitor, ns);
    }

    setPlaying(monitor: number, playing: boolean): void {
        if (this.quitting)
            return;
        if (playing)
            this.paused.delete(monitor);
        else
            this.paused.add(monitor);
        const output = this.outputs.get(monitor);
        this.deps.log?.(`SetPlaying monitor=${monitor} playing=${playing} position=${positionText(output)}`);
        if (!output)
            return;
        if (playing) {
            output.hardPaused = false;
            output.source.play();
        }
        // Pausing fades first (pause() + Position at the end of the fade); a play() cancels that fade's onDone.
        this.settle(monitor, output);
    }

    quit(): void {
        if (this.quitting)
            return;
        this.quitting = true;
        this.cancelTimer();
        for (const monitor of [...this.outputs.keys()])
            this.removeOutput(monitor);
    }

    /** Returns false when creation must stop (missing sink). */
    private addOutput(monitor: number, uri: string, startNs: number | undefined): boolean {
        let source: Source;
        try {
            source = this.deps.makeSource({
                onError: (_code, message) => this.onSourceError(monitor, message),
                onDecoder: (factory, hardware) => this.deps.emitDecoder(monitor, factory, hardware),
                onAudioTrack: present => this.deps.emitAudioTrack(monitor, present),
                onAudioLost: message => this.deps.log?.(`audio lost: ${message}`),
                onEffectFailed: message => {
                    this.deps.log?.(`ascii effect failed monitor=${monitor} ${message}`);
                    this.deps.emitEffectFailed(monitor, message);
                },
                // A paused monitor never ticks; this is the only way its position reaches the shell (lock resume).
                onPrerolled: () => {
                    const output = this.outputs.get(monitor);
                    if (output)
                        this.emitPosition(monitor, output);
                },
            });
        } catch (e) {
            if (e instanceof MissingElementError && e.element === 'gtk4paintablesink') {
                this.sinkMissing = true;
                this.deps.emitFailed('missing-gtk4paintablesink', MISSING_SINK_HINT);
                return false;
            }
            this.deps.emitFailed('gst-error', e instanceof Error ? e.message : String(e));
            return false;
        }
        let window: RendererWindow;
        // The window may learn the monitor size before this output exists (kept for it) or any time later.
        let earlySize: [number, number] | null = null;
        const onMonitorSize = (width: number, height: number): void => {
            const output = this.outputs.get(monitor);
            if (output?.source !== source) {
                earlySize = [width, height];
                return;
            }
            output.monitorSize = [width, height];
            this.sendAscii(output);
        };
        try {
            window = this.deps.makeWindow(monitor, source.paintable, this.fit, this.offload, onMonitorSize);
        } catch (e) {
            source.dispose();
            throw e;
        }
        const fader = new Fader(linear => source.setVolume(linear), this.deps.every);
        const output: Output = {uri, source, window, fader, audioOn: false, hardPaused: false, monitorSize: earlySize};
        this.outputs.set(monitor, output);
        if (this.ascii)
            this.sendAscii(output);
        fader.jump(0);
        if (monitor === this.soundMonitor) {
            output.audioOn = true;
            source.setAudio(true);
        }
        this.startLoaded(monitor, output, startNs);
        return true;
    }

    private removeOutput(monitor: number): void {
        const output = this.outputs.get(monitor);
        if (!output)
            return;
        this.outputs.delete(monitor);
        output.window.destroy();
        output.fader.dispose();
        output.source.dispose();
    }

    /** Only this monitor goes back to the still frame; the next setOutputs that lists it tries again. */
    private onSourceError(monitor: number, message: string): void {
        this.deps.emitOutputFailed(monitor, message);
        this.removeOutput(monitor);
    }

    private maybeReady(): void {
        if (this.readySent || this.outputs.size === 0)
            return;
        this.readySent = true;
        this.deps.emitReady();
    }
}
