import GLib from 'gi://GLib';
import type {FitMode} from '../common/fit-mode.js';
import type {Logger} from '../common/log.js';
import {UNKNOWN_STATUS, type RendererStatus} from '../common/renderer-status.js';
import type {ShellCompat} from '../compat/index.js';
import {activeMonitors} from '../core/monitors.js';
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
    private soundMonitor = -1;
    private soundVolume = 0;
    private muted = false;
    private startNs: number | null = null;
    private status: RendererStatus = UNKNOWN_STATUS;
    private readonly positions = new Map<number, number>();
    private supervisor: Supervisor | null = null;
    private server: ControlServer | null = null;
    private videoUri = '';
    private _state: HostState = 'stopped';
    private watching = false;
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

    start(videoUri: string): void {
        if (this.supervisor?.running)
            return;
        this.videoUri = videoUri;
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
        if (!this.watching) {
            this.watching = true;
            this.compat.watchMonitors(() => this.guard('monitors-changed', () => {
                this.server?.setOutputs(this.monitorIndices().map(m => [m, this.videoUri, -1]));
            }));
        }
        supervisor.start();
    }

    /**
     * `startNs` only applies to the first spawn or load that follows (resume after an unlock); a respawn
     * after a crash starts the video from the beginning.
     */
    setVideo(videoUri: string, startNs?: number): void {
        if (videoUri === '') {
            this.stop();
            this.positions.clear();
            this.setStatus(UNKNOWN_STATUS);
            return;
        }
        if (videoUri !== this.videoUri) {
            this.positions.clear();
            this.setStatus(UNKNOWN_STATUS);
        }
        this.videoUri = videoUri;
        this.startNs = startNs ?? null;
        if (this._state === 'failed') {
            this.stop();
            this.start(videoUri);
        } else if (this.supervisor?.running && this.server)
            this.loadOn(this.server);
        else if (this.supervisor?.running)
            return; // between a crash and the restart: the next spawn loads this.videoUri
        else
            this.start(videoUri);
    }

    setFitMode(mode: FitMode): void {
        this.fitMode = mode;
        this.server?.setFitMode(mode);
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

    private monitorIndices(): number[] {
        return activeMonitors(this.compat.monitors(), this.compat.primaryMonitorIndex());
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
        server.setSound(this.soundMonitor, this.soundVolume);
        server.setMuted(this.muted);
        this.loadOn(server);
        this.startNs = null; // consumed: a later respawn starts from the beginning
        return proc;
    }

    private loadOn(server: ControlServer): void {
        const startNs = this.startNs !== null && this.startNs > 0 ? this.startNs : -1;
        server.setOutputs(this.monitorIndices().map(m => [m, this.videoUri, startNs]));
        this.startNs = null;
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
            onOutputFailed: (_monitor, message) => this.guard('onOutputFailed', () => {
                if (this.server !== server)
                    return;
                this._state = 'failed';
                this.log.error(`renderizador falhou: ${message}`);
                this.setStatus({...UNKNOWN_STATUS, state: 'error', message});
            }),
            onDecoder: (_monitor, factory, hardware) => this.guard('onDecoder', () => {
                if (this.server === server)
                    this.setStatus({...this.status, state: 'ok', decoder: factory, hardware, message: ''});
            }),
            onAudioTrack: (_monitor, present) => this.guard('onAudioTrack', () => {
                if (this.server === server)
                    this.setStatus({...this.status, audioTrack: present});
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
