import Gtk from 'gi://Gtk?version=4.0';
import type Gdk from 'gi://Gdk?version=4.0';
import cairo from 'cairo';
import type {FitMode} from '../common/fit-mode.js';

const CONTENT_FIT: Record<FitMode, Gtk.ContentFit> = {
    fill: Gtk.ContentFit.COVER,
    fit: Gtk.ContentFit.CONTAIN,
    stretch: Gtk.ContentFit.FILL,
    original: Gtk.ContentFit.SCALE_DOWN,
};

const offloadPolicy = (enabled: boolean): Gtk.GraphicsOffloadEnabled =>
    enabled ? Gtk.GraphicsOffloadEnabled.ENABLED : Gtk.GraphicsOffloadEnabled.DISABLED;

/** Undecorated, unfocusable, click-through window that shows one source's paintable. */
export class MonitorWindow {
    private readonly window: Gtk.ApplicationWindow;
    private readonly picture: Gtk.Picture;
    private readonly offload: Gtk.GraphicsOffload;
    private monitor: Gdk.Monitor | null = null;
    private monitorHandler = 0;

    constructor(app: Gtk.Application, monitorIndex: number, paintable: Gdk.Paintable | null, fit: FitMode,
        offload: boolean, private readonly onMonitorSize: (width: number, height: number) => void = () => {}) {
        this.picture = new Gtk.Picture({
            paintable,
            content_fit: CONTENT_FIT[fit],
            can_focus: false,
        });
        // GraphicsOffload lets GTK hand the video's DMA-BUF (VA-API) frames to the compositor as a
        // subsurface instead of compositing them itself. It only engages when GTK can pass the
        // buffer unmodified (dmabuf texture, nothing GTK must composite on top). With COVER the
        // crop should be expressed as a subsurface viewport (GTK >= 4.16); unverified here, so
        // the measured CPU decides. black_background (GTK >= 4.16) avoids bleed at the edges.
        this.offload = new Gtk.GraphicsOffload({
            child: this.picture,
            black_background: true,
            enabled: offloadPolicy(offload),
            can_focus: false,
            focusable: false,
        });
        this.window = new Gtk.ApplicationWindow({
            application: app,
            title: `mabel-monitor-${monitorIndex}`,
            decorated: false,
            default_width: 1280,
            default_height: 720,
            can_focus: false,
            focusable: false,
            child: this.offload,
        });
        // On every self-initiated relayout (e.g. the video's first frame changes the picture's
        // natural size) GtkWindow sizes itself as MAX(min size, MIN(current, configure bounds)),
        // and Mutter's bounds are the monitor's *work area*: the window would shrink by the top
        // panel's height. A minimum size equal to the monitor the window is on wins over the
        // bounds. (Gdk.Toplevel::compute-size cannot be handled from GJS: ToplevelSize is not
        // copyable.) Mutter only reports the monitor (wl_surface.enter) while the window is
        // visible, e.g. not while the overview hides it.
        this.window.connect('realize', () => {
            this.window.get_surface()?.connect('enter-monitor', (_s: Gdk.Surface, monitor: Gdk.Monitor) => {
                this.followMonitor(monitor);
            });
        });
        // Empty input region: clicks go through to whatever is below.
        this.window.connect('map', () => {
            this.window.get_surface()?.set_input_region(new cairo.Region());
        });
        this.window.present();
    }

    /** GraphicsOffload policy of this window (not proof that a frame was actually offloaded). */
    get offloadPolicy(): 'ENABLED' | 'DISABLED' {
        return this.offload.get_enabled() === Gtk.GraphicsOffloadEnabled.ENABLED ? 'ENABLED' : 'DISABLED';
    }

    setFit(fit: FitMode): void {
        this.picture.set_content_fit(CONTENT_FIT[fit]);
    }

    /** Takes effect on the next frame: GTK then composites the video itself (or hands it over again). */
    setOffload(enabled: boolean): void {
        this.offload.set_enabled(offloadPolicy(enabled));
    }

    destroy(): void {
        this.followMonitor(null);
        this.window.destroy();
    }

    private followMonitor(monitor: Gdk.Monitor | null): void {
        if (this.monitor && this.monitorHandler !== 0)
            this.monitor.disconnect(this.monitorHandler);
        this.monitor = monitor;
        this.monitorHandler = 0;
        if (!monitor)
            return;
        this.monitorHandler = monitor.connect('notify::geometry', () => this.fitMonitor());
        this.fitMonitor();
    }

    private fitMonitor(): void {
        if (!this.monitor)
            return;
        const geo = this.monitor.get_geometry();
        // The constraint goes on the window's direct child (the offload widget).
        this.offload.set_size_request(geo.width, geo.height);
        // Geometry is in logical pixels; effects drawn at screen resolution need the physical size.
        const scale = this.monitor.get_scale();
        this.onMonitorSize(Math.round(geo.width * scale), Math.round(geo.height * scale));
    }
}
