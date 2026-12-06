import './init-display.js';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import System from 'system';
import {makeLogger} from '../common/log.js';
import {connectControl, type ControlService} from './control-service.js';
import {MonitorWindow} from './monitor-window.js';
import {Renderer} from './renderer.js';
import {VideoSource} from './sources/video.js';

const log = makeLogger('[mabel-renderer]');

function parseControlAddress(args: string[]): string | null {
    const i = args.indexOf('--control');
    return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

const address = parseControlAddress(System.programArgs);
if (address === null) {
    printerr('[mabel-renderer] usage: main.js --control <address>');
    System.exit(2);
} else {
    GLib.set_application_name('Mabel');
    const app = new Gtk.Application({
        application_id: 'io.github.mabel.Renderer',
        flags: Gio.ApplicationFlags.NON_UNIQUE,
    });
    let service: ControlService | null = null;
    let offloadPolicyLogged = false;
    // Calls can only arrive after connectControl resolves, so `service` is set by then.
    const renderer = new Renderer({
        makeSource: events => new VideoSource(events),
        makeWindow: (monitor, paintable, fit, offload, onMonitorSize) => {
            const window = new MonitorWindow(app, monitor, paintable, fit, offload, onMonitorSize);
            if (!offloadPolicyLogged) {
                offloadPolicyLogged = true;
                log.info(`graphics offload policy=${window.offloadPolicy} GDK_DEBUG=${GLib.getenv('GDK_DEBUG') ?? ''}`);
            }
            return window;
        },
        emitReady: () => service?.emitReady(),
        emitFailed: (code, message) => service?.emitFailed(code, message),
        emitOutputFailed: (monitor, message) => service?.emitOutputFailed(monitor, message),
        emitDecoder: (monitor, factory, hardware) => service?.emitDecoder(monitor, factory, hardware),
        emitPosition: (monitor, ns) => service?.emitPosition(monitor, ns),
        emitEffectFailed: (monitor, message) => log.warn(`ascii effect failed monitor=${monitor}: ${message}`),
        emitAudioTrack: (monitor, present) => service?.emitAudioTrack(monitor, present),
        log: message => log.info(message),
        every: (ms, fn) => {
            const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                fn();
                return GLib.SOURCE_CONTINUE;
            });
            return () => { GLib.source_remove(id); };
        },
    });
    let exitStatus = 0;

    app.connect('activate', () => {
        app.hold();
        connectControl(address, renderer, () => {
            renderer.quit();
            app.release();
            app.quit();
        }).then(s => {
            service = s;
            log.info('connected to control channel');
        }).catch((e: unknown) => {
            printerr(`[mabel-renderer] cannot connect to control channel: ${e instanceof Error ? e.message : String(e)}`);
            exitStatus = 1;
            renderer.quit();
            app.release();
            app.quit();
        });
    });

    app.run([System.programInvocationName]);
    System.exit(exitStatus);
}
