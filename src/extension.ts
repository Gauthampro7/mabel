import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import {makeLogger} from './common/log.js';
import {selectCompat, shellVersion, type PanelButton, type PanelPlacement, type ShellCompat} from './compat/index.js';
import type {Logger} from './common/log.js';
import {runTeardown} from './core/teardown.js';
import {setCatalog} from './common/i18n.js';
import {applyLanguage} from './common/i18n-files.js';
import {BackgroundKeeper} from './core/background.js';
import {isOwnFrame} from './common/frames.js';
import {StaticWallpaper, gjsFrameRunner, type FrameRequest, type SpanFrameRequest} from './wallpaper/static-wallpaper.js';
import {desktopBackground, savedBackgroundStore} from './wallpaper/gsettings.js';
import {PlaybackPolicy, parseWindowPauseMode, parseBatteryPauseMode, type PausePrefs} from './core/pause-policy.js';
import {resolveOutputs, stillPlan, type MonitorChoices} from './core/monitors.js';
import {clampVolume} from './core/volume.js';
import {Debouncer} from './core/debounce.js';
import {glibScheduler} from './core/supervisor.js';
import {watchBatteryLevel, watchOnBattery} from './power/upower.js';
import {watchPowerSaver} from './power/power-profile.js';
import {normalizeAscii, type AsciiSettings} from './common/ascii.js';
import {parseFitMode} from './common/fit-mode.js';
import {toStatusRecord} from './common/renderer-status.js';
import {ResumeClock, parseResumeMode} from './core/resume-clock.js';
import {soundOutput, shouldMute, type SoundPrefs} from './core/sound.js';
import {watchOtherAudio} from './media/other-audio.js';
import {RendererHost} from './renderer-host/renderer-host.js';

/**
 * Set by a disable() caused by the screen lock and read by the next enable(), per monitor id: each video goes on
 * from where it was. Any other disable() clears it, so a manual disable/enable never resumes from a stale spot.
 */
type LockResume = Record<string, {uri: string; positionNs: number; pausedAtMs: number}>;
let lockResume: LockResume | null = null;

/**
 * Manual pause carried over a lock-caused disable()/enable(): data only, like lockResume. Cleared by
 * any other disable(), so a pause never outlives a manual disable/enable.
 */
let manualPauseKept = false;

const nowMs = (): number => GLib.get_real_time() / 1000;

export default class MabelExtension extends Extension {
    private compat: ShellCompat | null = null;
    private host: RendererHost | null = null;
    private settings: ReturnType<Extension['getSettings']> | null = null;
    private wallpaper: StaticWallpaper | null = null;
    private settingsHandlers: number[] = [];
    private asciiDebouncers: Debouncer[] = [];
    private policy: PlaybackPolicy | null = null;
    private clock: ResumeClock | null = null;
    private stopBattery: (() => void) | null = null;
    private stopBatteryLevel: (() => void) | null = null;
    private stopPowerSaver: (() => void) | null = null;
    private stopOtherAudio: (() => void) | null = null;
    private panelButton: PanelButton | null = null;

    enable(): void {
        const log = makeLogger('[mabel]');
        const compat = selectCompat(shellVersion(), log);
        const missing = compat.missingApis();
        if (missing.length > 0) {
            compat.destroy();
            throw new Error(`[mabel] APIs do Shell ausentes: ${missing.join(', ')}`);
        }
        this.compat = compat;
        try {
            this.host = new RendererHost({
                compat,
                rendererMain: `${this.path}/renderer/main.js`,
                runtimeDir: `${GLib.get_user_runtime_dir()}/mabel`,
                log,
                onStatus: status => this.settings?.set_value('renderer-status',
                    new GLib.Variant('a{ss}', toStatusRecord(status))),
            });
            const settings = this.getSettings();
            this.settings = settings;
            applyLanguage(this.dir.get_child('po'), settings.get_string('language'));
            const cacheDir = `${GLib.get_user_cache_dir()}/mabel`;
            GLib.mkdir_with_parents(cacheDir, 0o700);
            const wallpaper = new StaticWallpaper({
                runner: gjsFrameRunner(`${this.path}/renderer/snapshot.js`, cacheDir),
                keeper: new BackgroundKeeper(
                    desktopBackground(new Gio.Settings({schema_id: 'org.gnome.desktop.background'})),
                    savedBackgroundStore(settings),
                    uri => isOwnFrame(uri, cacheDir)),
                cacheDir,
                log,
            });
            this.wallpaper = wallpaper;
            const readPrefs = (): PausePrefs => ({
                windows: parseWindowPauseMode(settings.get_string('pause-on-windows')),
                // Without live overview support the overview shows the still frame: pause instead of decoding unseen.
                inOverview: settings.get_boolean('pause-in-overview') || !compat.liveOverviewSupported(),
                onBattery: settings.get_boolean('pause-on-battery'),
                batteryMode: parseBatteryPauseMode(settings.get_string('battery-pause-mode')),
                batteryThreshold: settings.get_int('battery-threshold'),
                onPowerSaver: settings.get_boolean('pause-on-power-saver'),
            });
            const clock = new ResumeClock(nowMs);
            this.clock = clock;
            const readResume = (): void => clock.setMode(parseResumeMode(settings.get_string('resume-mode')),
                settings.get_int('restart-after-minutes'));
            readResume();
            const policy = new PlaybackPolicy(readPrefs(), (m, playing) => {
                if (playing) {
                    this.host?.setPlaying(m, true, clock.resumed(m));
                } else {
                    clock.paused(m);
                    this.host?.setPlaying(m, false);
                }
            });
            this.policy = policy;
            const readChoices = (): MonitorChoices => {
                const raw = settings.get_value('monitor-videos').deepUnpack() as Record<string, unknown>;
                return Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === 'string'));
            };
            // Monitor index → URI it shows; recomputed on every change (indices move when monitors come and go).
            const currentOutputs = (): Map<number, string> =>
                resolveOutputs(compat.monitors(), settings.get_string('video-uri'), readChoices(), compat.primaryMonitorIndex());
            const syncMonitors = (): void => policy.setMonitors([...currentOutputs().keys()]);
            /**
             * The still frame request for the current monitors: one frame at the primary's physical size when every
             * monitor shows the same video, else one frame spanning them all, each monitor with its own video.
             */
            const readAsciiSettings = (): AsciiSettings => normalizeAscii(settings.get_int('ascii-cell-size'),
                settings.get_int('ascii-glow'), settings.get_boolean('ascii-dark-characters'));
            /** The ASCII settings, or null with ASCII mode off. */
            const readAscii = (): AsciiSettings | null => settings.get_boolean('ascii-mode') ? readAsciiSettings() : null;
            const stillRequest = (uri: string): FrameRequest | SpanFrameRequest | null => {
                const fit = parseFitMode(settings.get_string('fit-mode'));
                const monitors = compat.monitors();
                const plan = stillPlan(monitors, currentOutputs(), uri);
                if (plan.kind === 'span')
                    return {canvasW: plan.canvasW, canvasH: plan.canvasH, regions: plan.regions, fallbackUri: uri, fit,
                        ascii: readAscii()};
                const primary = monitors.find(mon => mon.index === compat.primaryMonitorIndex());
                if (!primary)
                    return null;
                return {videoUri: plan.uri, width: Math.round(primary.width * primary.scale),
                    height: Math.round(primary.height * primary.scale), fit, ascii: readAscii()};
            };
            const showFrame = (uri: string): void => {
                const req = stillRequest(uri);
                if (req)
                    wallpaper.show(req);
            };
            /** Sends the outputs (startNs: resume positions after an unlock) and shows the matching still frame. */
            const applyVideo = (startNs?: Map<number, number>): void => {
                const uri = settings.get_string('video-uri');
                this.host?.setPrimary(compat.primaryMonitorIndex());
                this.host?.setOutputs(currentOutputs(), startNs);
                if (uri === '') {
                    wallpaper.restore();
                    return;
                }
                showFrame(uri);
            };
            // The pause policy first: a monitor that appears is told whether to play before its video loads.
            for (const key of ['video-uri', 'monitor-videos']) {
                this.settingsHandlers.push(settings.connect(`changed::${key}`, () => {
                    syncMonitors();
                    applyVideo();
                }));
            }
            for (const key of ['pause-on-windows', 'pause-in-overview', 'pause-on-battery', 'battery-pause-mode',
                'battery-threshold', 'pause-on-power-saver'])
                this.settingsHandlers.push(settings.connect(`changed::${key}`, () => policy.setPrefs(readPrefs())));
            const applyLive = (): void => compat.setLiveOverview(readPrefs().inOverview ? null
                : {rounded: settings.get_boolean('overview-rounded-corners')});
            for (const key of ['pause-in-overview', 'overview-rounded-corners'])
                this.settingsHandlers.push(settings.connect(`changed::${key}`, applyLive));
            if (!compat.liveOverviewSupported())
                log.warn('live overview unavailable in this Shell; the overview shows the still frame');
            for (const key of ['resume-mode', 'restart-after-minutes'])
                this.settingsHandlers.push(settings.connect(`changed::${key}`, readResume));
            this.settingsHandlers.push(settings.connect('changed::fit-mode', () => {
                this.host?.setFitMode(parseFitMode(settings.get_string('fit-mode')));
                const uri = settings.get_string('video-uri');
                if (uri !== '')
                    showFrame(uri);
            }));
            this.host.setFitMode(parseFitMode(settings.get_string('fit-mode')));
            const applyOffload = (): void => this.host?.setOffload(settings.get_boolean('graphics-offload'));
            this.settingsHandlers.push(settings.connect('changed::graphics-offload', applyOffload));
            applyOffload();
            // A new cell size restarts the video and every setting makes a new still frame: while a slider is dragged
            // each step would do both, so they wait for the slider to rest. Glow and dark characters apply live.
            let appliedCell = settings.get_int('ascii-cell-size');
            const applyAscii = (): void => this.host?.setAscii(settings.get_boolean('ascii-mode'),
                {...readAsciiSettings(), cellPx: normalizeAscii(appliedCell, 0, false).cellPx});
            const asciiFrame = (): void => {
                const uri = settings.get_string('video-uri');
                if (uri !== '')
                    showFrame(uri);
            };
            this.asciiDebouncers = [new Debouncer(glibScheduler, 300), new Debouncer(glibScheduler, 500)];
            const [cellDebounce, frameDebounce] = this.asciiDebouncers;
            this.settingsHandlers.push(settings.connect('changed::ascii-mode', () => {
                cellDebounce.cancel();
                frameDebounce.cancel();
                appliedCell = settings.get_int('ascii-cell-size');
                applyAscii();
                asciiFrame();
            }));
            this.settingsHandlers.push(settings.connect('changed::ascii-cell-size', () => cellDebounce.call(() => {
                appliedCell = settings.get_int('ascii-cell-size');
                applyAscii();
            })));
            for (const key of ['ascii-cell-size', 'ascii-glow', 'ascii-dark-characters'])
                this.settingsHandlers.push(settings.connect(`changed::${key}`, () => frameDebounce.call(asciiFrame)));
            for (const key of ['ascii-glow', 'ascii-dark-characters'])
                this.settingsHandlers.push(settings.connect(`changed::${key}`, applyAscii));
            applyAscii();
            // Every start (login, unlock, manual enable) is silent unless the user opted in, so the sound never
            // plays by surprise. Written before any sound handler and the first applySound(): the renderer never
            // gets the sound on, and an already silent start writes nothing.
            if (!settings.get_boolean('sound-at-session-start') && settings.get_boolean('sound-enabled'))
                settings.set_boolean('sound-enabled', false);
            const readSound = (): SoundPrefs => ({
                enabled: settings.get_boolean('sound-enabled'),
                volumePercent: settings.get_int('sound-volume'),
                muteWithOtherAudio: settings.get_boolean('mute-with-other-audio'),
                muteInOverview: settings.get_boolean('mute-in-overview'),
            });
            let otherAudio = false;
            let overviewVisible = false;
            const applyMute = (prefs = readSound()): void =>
                this.host?.setMuted(shouldMute(prefs, otherAudio, overviewVisible));
            const applySound = (): void => {
                const prefs = readSound();
                const out = soundOutput(prefs, compat.primaryMonitorIndex());
                this.host?.setSound(out.monitor, out.volume);
                applyMute(prefs);
            };
            // The MPRIS observer only lives while it can matter (sound on and muting enabled).
            const syncOtherAudioWatch = (): void => {
                const prefs = readSound();
                const want = prefs.enabled && prefs.muteWithOtherAudio;
                if (want && !this.stopOtherAudio) {
                    this.stopOtherAudio = watchOtherAudio(playing => {
                        // Runs inside a D-Bus signal callback with no try/catch around it: must not throw.
                        try {
                            otherAudio = playing;
                            applySound();
                        } catch (e) {
                            log.error(`other-audio: ${String(e)}`);
                        }
                    }, log);
                } else if (!want && this.stopOtherAudio) {
                    this.stopOtherAudio();
                    this.stopOtherAudio = null;
                    otherAudio = false;
                }
            };
            for (const key of ['sound-enabled', 'sound-volume', 'mute-with-other-audio', 'mute-in-overview']) {
                this.settingsHandlers.push(settings.connect(`changed::${key}`, () => {
                    syncOtherAudioWatch();
                    applySound();
                }));
            }
            syncOtherAudioWatch();
            applySound();
            const placement = (): PanelPlacement => {
                const box = settings.get_string('panel-button-box');
                return {
                    box: box === 'left' || box === 'center' ? box : 'right',
                    edge: settings.get_string('panel-button-edge') === 'end' ? 'end' : 'start',
                };
            };
            const syncSound = (): void => {
                this.panelButton?.setSoundEnabled(settings.get_boolean('sound-enabled'));
                this.panelButton?.setVolume(settings.get_int('sound-volume'));
            };
            const syncPanelButton = (): void => {
                const want = settings.get_boolean('show-panel-button');
                if (want && !this.panelButton) {
                    const button = compat.addPanelButton({
                        onTogglePause: () => {
                            policy.setManualPause(!policy.manualPause);
                            this.panelButton?.setPaused(policy.manualPause);
                        },
                        onRestart: () => {
                            // Always resumes: undoes the manual pause only; other rules keep pausing.
                            policy.setManualPause(false);
                            this.panelButton?.setPaused(false);
                            for (const m of currentOutputs().keys())
                                this.host?.seekStart(m);
                        },
                        onToggleSound: () => settings.set_boolean('sound-enabled', !settings.get_boolean('sound-enabled')),
                        onSetVolume: p => settings.set_int('sound-volume', clampVolume(p)),
                        onPreferences: () => this.openPreferences(),
                    }, placement());
                    button.setCanPause(settings.get_string('video-uri') !== '');
                    button.setPaused(policy.manualPause);
                    this.panelButton = button;
                    syncSound();
                } else if (!want) {
                    this.panelButton?.destroy();
                    this.panelButton = null;
                    // The button is the only way to resume: without it the pause would be stuck.
                    policy.setManualPause(false);
                }
            };
            this.settingsHandlers.push(settings.connect('changed::show-panel-button', syncPanelButton));
            this.settingsHandlers.push(settings.connect('changed::sound-enabled', syncSound));
            this.settingsHandlers.push(settings.connect('changed::sound-volume', syncSound));
            // Moving the button recreates it; the manual pause lives in the policy, so it is kept.
            const movePanelButton = (): void => {
                if (!this.panelButton)
                    return;
                this.panelButton.destroy();
                this.panelButton = null;
                syncPanelButton();
            };
            // A new language: rebuilding the button relabels every item (and keeps the manual pause, as above).
            this.settingsHandlers.push(settings.connect('changed::language', () => {
                applyLanguage(this.dir.get_child('po'), settings.get_string('language'));
                movePanelButton();
            }));
            this.settingsHandlers.push(settings.connect('changed::panel-button-box', movePanelButton));
            this.settingsHandlers.push(settings.connect('changed::panel-button-edge', movePanelButton));
            this.settingsHandlers.push(settings.connect('changed::video-uri',
                () => this.panelButton?.setCanPause(settings.get_string('video-uri') !== '')));
            // Applied before syncMonitors(): the first flush then already carries the pause, and the renderer is
            // born paused (same reason as the ResumeClock order below).
            const keptPause = manualPauseKept;
            manualPauseKept = false;
            if (settings.get_boolean('show-panel-button'))
                policy.setManualPause(keptPause);
            syncPanelButton();
            // Coming back from the lock screen: the previous renderer's position is carried over.
            const resume = lockResume;
            lockResume = null;
            // Each monitor that shows the same video as before the lock resumes from its own position, unless it was
            // paused for longer than the resume rule allows (then it starts over).
            const resumeNs = new Map<number, number>();
            if (resume !== null) {
                const outputs = currentOutputs();
                for (const mon of compat.monitors()) {
                    const entry = resume[mon.id];
                    if (mon.id === '' || !entry || outputs.get(mon.index) !== entry.uri)
                        continue;
                    clock.paused(mon.index, entry.pausedAtMs);
                    if (!clock.wouldRestart(mon.index))
                        resumeNs.set(mon.index, entry.positionNs);
                }
            }
            // Observers first: setWindows/setOverview do not flush while no monitor is active, so the first
            // send() already carries the real state and cannot consume the lock-time pause by mistake.
            compat.watchWindows(windows => policy.setWindows(windows));
            compat.watchOverview(visible => {
                policy.setOverview(visible);
                overviewVisible = visible;
                applyMute();
            });
            applyLive();
            // Pause is wired before the video: the host then already holds playing=false when it spawns the
            // renderer, which is sent before LoadVideo and makes it rest on the middle frame.
            syncMonitors();
            let lastStill = JSON.stringify(stillRequest(settings.get_string('video-uri')));
            compat.watchMonitors(() => {
                syncMonitors();
                this.host?.setPrimary(compat.primaryMonitorIndex());
                this.host?.setOutputs(currentOutputs());
                applySound(); // the primary monitor (the one with the sound) may have changed
                // A new resolution or layout needs a new still frame.
                const uri = settings.get_string('video-uri');
                const still = JSON.stringify(stillRequest(uri));
                if (still !== lastStill && uri !== '')
                    showFrame(uri);
                lastStill = still;
            });
            this.stopBattery = watchOnBattery(onBattery => policy.setOnBattery(onBattery), log);
            this.stopBatteryLevel = watchBatteryLevel(percent => policy.setBatteryLevel(percent), log);
            this.stopPowerSaver = watchPowerSaver(active => policy.setPowerSaver(active), log);
            applyVideo(resumeNs);
        } catch (e) {
            this.cleanup(false, log);
            throw e;
        }
    }

    disable(): void {
        // Read before any teardown: the lock screen keeps Mabel's frame.
        const locked = this.compat?.isLocked() ?? false;
        lockResume = null;
        manualPauseKept = locked && (this.policy?.manualPause ?? false);
        if (locked && this.compat && this.host && this.settings) {
            const monitors = this.compat.monitors();
            const choices = this.settings.get_value('monitor-videos').deepUnpack() as MonitorChoices;
            const resume: LockResume = {};
            for (const [index, uri] of resolveOutputs(monitors, this.settings.get_string('video-uri'), choices,
                this.compat.primaryMonitorIndex())) {
                const id = monitors.find(m => m.index === index)?.id ?? '';
                const positionNs = this.host.lastPosition(index);
                if (id !== '' && positionNs !== null)
                    resume[id] = {uri, positionNs, pausedAtMs: this.clock?.pausedSince(index) ?? nowMs()};
            }
            lockResume = Object.keys(resume).length > 0 ? resume : null;
        }
        this.cleanup(locked);
    }

    private cleanup(locked: boolean, log: Logger = makeLogger('[mabel]')): void {
        const {host, settings, wallpaper, compat, stopBattery, stopBatteryLevel, stopPowerSaver, stopOtherAudio, panelButton} = this;
        const handlers = this.settingsHandlers;
        this.settingsHandlers = [];
        for (const d of this.asciiDebouncers)
            d.cancel();
        this.asciiDebouncers = [];
        this.policy = null;
        this.clock = null;
        this.stopBattery = null;
        this.stopBatteryLevel = null;
        this.stopPowerSaver = null;
        this.stopOtherAudio = null;
        this.panelButton = null;
        this.host = null;
        this.settings = null;
        this.wallpaper = null;
        this.compat = null;
        runTeardown([
            ['battery.stop', () => stopBattery?.()],
            ['battery-level.stop', () => stopBatteryLevel?.()],
            ['power-saver.stop', () => stopPowerSaver?.()],
            ['other-audio.stop', () => stopOtherAudio?.()],
            ['host.stop', () => host?.stop()],
            ['status.reset', () => settings?.reset('renderer-status')],
            ['wallpaper', () => (locked ? wallpaper?.detach() : wallpaper?.restore())],
            ['settings.disconnect', () => {
                for (const id of handlers)
                    settings?.disconnect(id);
            }],
            ['panel-button.destroy', () => panelButton?.destroy()],
            ['compat.destroy', () => compat?.destroy()],
            ['language.reset', () => setCatalog(null)],
        ], log);
    }
}
