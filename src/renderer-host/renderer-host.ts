import GLib from 'gi://GLib';
import {ASCII_DEFAULTS, type AsciiSettings} from '../common/ascii.js';
import type {FitMode} from '../common/fit-mode.js';
import type {Logger} from '../common/log.js';
import {UNKNOWN_STATUS, type RendererStatus} from '../common/renderer-status.js';
import type {ShellCompat} from '../compat/index.js';
import {RestartPolicy} from '../core/restart-policy.js';
import {glibScheduler, Supervisor, type Spawned} from '../core/supervisor.js';
import {ControlServer} from './control-server.js';

export type HostState = 'stopped' | 'starting' | 'running' | 'failed' | 'gave-up';

export interface RendererHostOptions {
    compat: ShellCompat;
    rendererMain: string;
    runtimeDir: string;
    log: Logger;
    onStatus?: (status: RendererStatus) => void;
}

/** Supervises the renderer process and its private control server (one server per spawn). */
export class RendererHost {
    private readonly compat: ShellCompat;
    private readonly rendererMain: string;
    private readonly runtimeDir: string;
    private readonly log: Logger;
    private readonly onStatus: (status: RendererStatus) => void;
    private fitMode: FitMode = 'fill';
    private offload = true;
    private asciiEnabled = false;
    private ascii: AsciiSettings = ASCII_DEFAULTS;
    private soundMonitor = -1;
    private soundVolume = 0;
    private muted = false;
    /** Start positions for the next send only (resume after an unlock); a respawn starts from the beginning. */
    private startNs = new Map<number, number>();
    private status: RendererStatus = UNKNOWN_STATUS;
    /** Monitor index → URI it shows; empty = no renderer. */
    private outputs = new Map<number, string>();
    private primary = 0;
    /** Last decoder and audio track each monitor reported, so the status follows the primary monitor. */
    private readonly decoders = new Map<number, {factory: string; hardware: boolean}>();
    private readonly audioTracks = new Map<number, boolean>();
    private failedMonitors: string[] = [];
    private readonly positions = new Map<number, number>();
    private supervisor: Supervisor | null = null;
    private server: ControlServer | null = null;
    private _state: HostState = 'stopped';
    private readonly playing = new Map<number, boolean>();

    constructor(opts: RendererHostOptions) {
        this.compat = opts.compat;
        this.rendererMain = opts.rendererMain;
        this.runtimeDir = opts.runtimeDir;
        this.log = opts.log;
        this.onStatus = opts.onStatus ?? (() => {});
    }

    get state(): HostState {
        return this._state;
    }

    private start(): void {
        if (this.supervisor?.running)
            return;
        this._state = 'starting';
        const supervisor = new Supervisor(
            () => this.spawn(),
            new RestartPolicy(),
            glibScheduler,
            () => GLib.get_monotonic_time() / 1000, // monotonic ms; the supervisor only compares differences
            {
                onSpawn: proc => this.guard('onSpawn', () => this.onSpawn(proc)),
                onExit: status => this.guard('onExit', () => {
                    this.log.warn(`renderizador encerrou inesperadamente (status ${status})`);
                    this.closeServer();
                    this._state = 'starting';
                }),
                onGiveUp: () => this.guard('onGiveUp', () => {
                    this.closeServer();
                    this._state = 'gave-up';
                    this.log.error('renderizador caiu 3 vezes em 60 s; desistindo');
                }),
            },
        );
        this.supervisor = supervisor;
        supervisor.start();
    }

    /**
     * The whole set of outputs (monitor index → video URI), resent to the renderer on every call; the renderer
     * reloads only the monitors whose URI changed. `startNs` (monitor → ns) only applies to the send that follows
     * (resume after an unlock); a respawn after a crash starts from the beginning. An empty map stops the renderer.
     * Every call clears the failed monitors: the renderer tries them again.
     */
    setOutputs(outputs: Map<number, string>, startNs?: Map<number, number>): void {
        for (const monitor of [...this.positions.keys()]) {
            if (outputs.get(monitor) !== this.outputs.get(monitor))
                this.positions.delete(monitor);
        }
        for (const monitor of [...this.decoders.keys(), ...this.audioTracks.keys()]) {
            if (outputs.get(monitor) !== this.outputs.get(monitor)) {
                this.decoders.delete(monitor);
                this.audioTracks.delete(monitor);
            }
        }
        const primaryChanged = outputs.get(this.primary) !== this.outputs.get(this.primary);
        this.outputs = new Map(outputs);
        this.startNs = new Map(startNs ?? []);
        this.failedMonitors = [];
        if (outputs.size === 0) {
            this.stop();
            this.setStatus(UNKNOWN_STATUS);
            return;
        }
        this.setStatus(primaryChanged ? {...UNKNOWN_STATUS, effectError: this.status.effectError}
            : {...this.status, failedMonitors: []});
        if (this._state === 'failed') {
            this.stop();
            this.start();
        } else if (this.supervisor?.running && this.server)
            this.loadOn(this.server);
        else if (this.supervisor?.running)
            return; // between a crash and the restart: the next spawn sends this.outputs
        else
            this.start();
    }

    /** Which monitor the status (decoder, audio track) describes. */
    setPrimary(index: number): void {
        if (index === this.primary)
            return;
        this.primary = index;
        this.refreshStatus();
    }

    setFitMode(mode: FitMode): void {
        this.fitMode = mode;
        this.server?.setFitMode(mode);
    }

    /** Whether the renderer hands video frames to the compositor (graphics offload); remembered across restarts. */
    setOffload(enabled: boolean): void {
        this.offload = enabled;
        this.server?.setOffload(enabled);
    }

    /** ASCII mode and its settings; remembered across restarts. A new setting clears the last effect error. */
    setAscii(enabled: boolean, settings: AsciiSettings): void {
        this.asciiEnabled = enabled;
        this.ascii = settings;
        this.setStatus({...this.status, effectError: ''});
        this.sendAscii(this.server);
    }

    private sendAscii(server: ControlServer | null): void {
        server?.setAscii(this.asciiEnabled, this.ascii.cellPx, this.ascii.glow, this.ascii.darkCharacters);
    }

    /** Which monitor plays the sound (-1 = none) and at what volume (0..1); remembered across restarts. */
    setSound(monitor: number, volume: number): void {
        this.soundMonitor = monitor;
        this.soundVolume = volume;
        this.server?.setSound(monitor, volume);
    }

    setMuted(muted: boolean): void {
        this.muted = muted;
        this.server?.setMuted(muted);
    }

    lastPosition(monitor: number): number | null {
        return this.positions.get(monitor) ?? null;
    }

    /** Remembers the pause per monitor (kept across stop/start and restarts) and forwards it if connected. */
    setPlaying(monitor: number, playing: boolean, restart = false): void {
        this.playing.set(monitor, playing);
        if (playing && restart)
            this.server?.seekStart(monitor);
        this.server?.setPlaying(monitor, playing);
    }

    /** Seeks the monitor's video back to the start (no-op while the renderer is not connected). */
    seekStart(monitor: number): void {
        this.server?.seekStart(monitor);
    }

    stop(): void {
        this.supervisor?.stop();
        this.supervisor = null;
        this.closeServer();
        this._state = 'stopped';
    }

    private spawn(): Spawned {
        let server: ControlServer;
        try {
            server = this.createServer();
        } catch (e) {
            this.log.error(`falha ao criar o servidor de controle: ${String(e)}`);
            throw e;
        }
        let proc: Spawned;
        try {
            proc = this.compat.spawnRenderer(['gjs', '-m', this.rendererMain, '--control', server.address]);
        } catch (e) {
            this.log.error(`falha ao lançar o renderizador: ${String(e)}`);
            server.close();
            throw e;
        }
        this.closeServer();
        this.server = server;
        this._state = 'starting';
        server.expectPeer(proc.pid);
        // Paused monitors first, so the renderer never shows a moving frame it was told to hold.
        for (const [monitor, playing] of this.playing) {
            if (!playing)
                server.setPlaying(monitor, false);
        }
        server.setFitMode(this.fitMode);
        server.setOffload(this.offload);
        this.sendAscii(server);
        server.setSound(this.soundMonitor, this.soundVolume);
        server.setMuted(this.muted);
        this.loadOn(server);
        return proc;
    }

    private loadOn(server: ControlServer): void {
        server.setOutputs([...this.outputs].map(([m, uri]) => {
            const ns = this.startNs.get(m);
            return [m, uri, ns !== undefined && ns > 0 ? ns : -1];
        }));
        this.startNs.clear();
    }

    /** Decoder and audio track of the primary monitor, keeping the state, message and failed monitors. */
    private refreshStatus(): void {
        if (this.status.state === 'error' || this.status.state === 'missing-gtk4paintablesink')
            return;
        const decoder = this.decoders.get(this.primary);
        const audioTrack = this.audioTracks.get(this.primary) ?? null;
        this.setStatus(decoder
            ? {...this.status, state: 'ok', decoder: decoder.factory, hardware: decoder.hardware, message: '', audioTrack}
            : {...this.status, state: 'unknown', decoder: '', hardware: null, audioTrack});
    }

    private setStatus(status: RendererStatus): void {
        if (JSON.stringify(status) === JSON.stringify(this.status))
            return;
        this.status = status;
        this.onStatus(status);
    }

    private createServer(): ControlServer {
        const server: ControlServer = ControlServer.create(this.runtimeDir, {
            onReady: () => this.guard('onReady', () => {
                if (this.server === server && this._state === 'starting')
                    this._state = 'running';
            }),
            onFailed: (code, message) => this.guard('onFailed', () => {
                if (this.server !== server)
                    return;
                this._state = 'failed';
                this.log.error(`renderizador falhou: ${code}: ${message}`);
                this.setStatus(code === 'missing-gtk4paintablesink'
                    ? {...UNKNOWN_STATUS, state: 'missing-gtk4paintablesink'}
                    : {...UNKNOWN_STATUS, state: 'error', message});
            }),
            onEffectFailed: (monitor, message) => this.guard('onEffectFailed', () => {
                if (this.server !== server)
                    return;
                this.log.warn(`efeito ASCII do monitor ${monitor} falhou: ${message}`);
                this.setStatus({...this.status, effectError: message});
            }),
            onOutputFailed: (monitor, message) => this.guard('onOutputFailed', () => {
                if (this.server !== server)
                    return;
                const name = this.compat.monitors().find(m => m.index === monitor)?.name || `#${monitor}`;
                this.log.warn(`vídeo do monitor ${monitor} falhou: ${message}`);
                this.positions.delete(monitor);
                // With one monitor playing, this is the whole video failing: the same error banner, with the
                // reason, as before there were several outputs.
                if (this.outputs.size === 1) {
                    this.setStatus({...UNKNOWN_STATUS, state: 'error', message});
                    return;
                }
                if (!this.failedMonitors.includes(name))
                    this.failedMonitors = [...this.failedMonitors, name];
                this.setStatus({...this.status, failedMonitors: this.failedMonitors});
            }),
            onDecoder: (monitor, factory, hardware) => this.guard('onDecoder', () => {
                if (this.server !== server)
                    return;
                this.decoders.set(monitor, {factory, hardware});
                if (monitor === this.primary)
                    this.refreshStatus();
            }),
            onAudioTrack: (monitor, present) => this.guard('onAudioTrack', () => {
                if (this.server !== server)
                    return;
                this.audioTracks.set(monitor, present);
                if (monitor === this.primary)
                    this.refreshStatus();
            }),
            onPosition: (monitor, ns) => this.guard('onPosition', () => {
                if (this.server === server)
                    this.positions.set(monitor, ns);
            }),
        }, this.log);
        return server;
    }

    private onSpawn(proc: Spawned): void {
        this.log.info(`renderizador iniciado, pid=${proc.pid}`);
    }

    private closeServer(): void {
        const server = this.server;
        this.server = null;
        server?.close();
    }

    private guard(what: string, fn: () => void): void {
        try {
            fn();
        } catch (e) {
            this.log.error(`${what} falhou: ${String(e)}`);
        }
    }
}
