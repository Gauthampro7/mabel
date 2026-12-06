import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Workspace from 'resource:///org/gnome/shell/ui/workspace.js';
import type {Logger} from '../../common/log.js';

export interface LiveOverviewMode {
    rounded: boolean;
}

// Shell 51 internals of ui/workspace.js WorkspaceBackground: the native background lives in _backgroundGroup and
// is drawn by _bgManager.backgroundActor, whose content clips itself to a rounded rectangle.
interface BackgroundManagerLike {
    backgroundActor: Meta.BackgroundActor;
    connect(signal: string, cb: () => void): number;
    disconnect(id: number): void;
}
interface WorkspaceBackgroundLike extends Clutter.Actor {
    _bgManager: BackgroundManagerLike | null;
    _backgroundGroup: Clutter.Actor;
    _monitorIndex: number;
    _workarea: {x: number; y: number; width: number; height: number};
}

/** True when the Shell has the structure the live overview relies on. */
export function liveOverviewSupported(): boolean {
    const content = Meta.BackgroundContent as unknown as {prototype?: object} | undefined;
    return typeof Workspace.WorkspaceBackground === 'function' && content?.prototype !== undefined &&
        'rounded_clip_radius' in content.prototype;
}

// Same coverage as the rounded clip of MetaBackgroundContent (Mutter 51), computed like Mutter does: in monitor
// pixels, with the bounds and radius of the native background, so the corners match the native ones.
// Clutter's offscreen texture for the effect is the allocation plus 3 px and starts 2 px before the actor; the
// texture coordinates span all of it.
const OFFSCREEN_ORIGIN = 2;

const DECLARATIONS = `
uniform sampler2D tex;
uniform vec2 tex_size;
uniform float origin;
uniform vec2 monitor_scale;
uniform vec4 bounds;
uniform float clip_radius;

float rounded_rect_coverage (vec2 p)
{
  float center_x = clamp (p.x, bounds.x + clip_radius, bounds.z - clip_radius);
  float center_y = clamp (p.y, bounds.y + clip_radius, bounds.w - clip_radius);
  vec2 delta = p - vec2 (center_x, center_y);
  float dist_squared = dot (delta, delta);
  float outer_radius = clip_radius + 0.5;
  if (dist_squared >= outer_radius * outer_radius)
    return 0.0;
  float inner_radius = clip_radius - 0.5;
  if (dist_squared <= inner_radius * inner_radius)
    return 1.0;
  return outer_radius - sqrt (dist_squared);
}
`;
const SOURCE = `
vec2 p = (cogl_tex_coord_in[0].xy * tex_size - vec2 (origin)) / monitor_scale;
cogl_color_out = cogl_color_in * texture2D (tex, cogl_tex_coord_in[0].xy) * rounded_rect_coverage (p);
`;

const RoundedCornersEffect = GObject.registerClass(
class RoundedCornersEffect extends Clutter.ShaderEffect {
    private bg: WorkspaceBackgroundLike | null = null;

    setBackground(bg: WorkspaceBackgroundLike): void {
        this.bg = bg;
    }

    override vfunc_get_static_snippet(): Cogl.Snippet {
        const snippet = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, DECLARATIONS, null);
        snippet.set_replace(SOURCE);
        return snippet;
    }

    override vfunc_paint_target(node: Clutter.PaintNode, ctx: Clutter.PaintContext): void {
        const bg = this.bg;
        const actor = this.get_actor();
        const monitor = bg ? global.display.get_monitor_geometry(bg._monitorIndex) : null;
        if (bg?._bgManager && actor && monitor) {
            // Allocation units: the offscreen texture follows the allocation, not the transformed size.
            const texture = this.get_texture();
            const area = bg._workarea;
            this.set_uniform_float('tex_size', 2, texture ? [texture.get_width(), texture.get_height()]
                : [actor.width + 3, actor.height + 3]);
            this.set_uniform_float('origin', 1, [OFFSCREEN_ORIGIN]);
            this.set_uniform_float('monitor_scale', 2, [actor.width / monitor.width, actor.height / monitor.height]);
            this.set_uniform_float('bounds', 4, [area.x - monitor.x, area.y - monitor.y,
                area.x - monitor.x + area.width, area.y - monitor.y + area.height]);
            // Read every frame: the Shell animates the radius while the overview opens and closes.
            this.set_uniform_float('clip_radius', 1,
                [bg._bgManager.backgroundActor.content.rounded_clip_radius]);
        }
        super.vfunc_paint_target(node, ctx);
    }
});

interface Entry {
    clone: Clutter.Clone;
    native: Meta.BackgroundActor;
    manager: BackgroundManagerLike;
    changedId: number;
    alive: {clone: boolean; native: boolean};
}

/**
 * Shows a live copy of the renderer window on the overview's workspace backgrounds. Only a Clutter.Clone of the
 * existing window actor: nothing is decoded in the Shell, and the window itself stays out of the overview.
 */
export class LiveOverview {
    private mode: LiveOverviewMode | null = null;
    private entries: Entry[] = [];
    private originalInit: ((...args: unknown[]) => void) | null = null;
    private patchedInit: ((...args: unknown[]) => void) | null = null;

    constructor(private readonly log: Logger,
        private readonly rendererActor: (monitor: number) => Clutter.Actor | null) {}

    setMode(mode: LiveOverviewMode | null): void {
        this.mode = mode;
        if (mode !== null)
            this.watchNewBackgrounds();
        this.refresh();
    }

    /**
     * The overview builds new workspace backgrounds without emitting 'showing' (touchpad swipes, a new dynamic
     * workspace, the startup animation), and a swipe from the desktop builds them just before 'showing'. Each one
     * gets its clone right in its constructor: it is painted on the next frame, and a clone added later (even one
     * idle away) leaves the still frame visible for a few frames, seen as a flash at the start of every swipe.
     */
    private watchNewBackgrounds(): void {
        if (this.originalInit)
            return;
        const proto = Workspace.WorkspaceBackground.prototype as unknown as {_init: (...args: unknown[]) => void};
        const original = proto._init;
        const born = (bg: WorkspaceBackgroundLike): void => this.attachNew(bg);
        const patched = function (this: WorkspaceBackgroundLike, ...args: unknown[]): void {
            original.apply(this, args);
            born(this);
        };
        proto._init = patched;
        this.originalInit = original;
        this.patchedInit = patched;
    }

    /** Runs inside the Shell's constructor of a background: must not throw. */
    private attachNew(bg: WorkspaceBackgroundLike): void {
        try {
            if (this.mode === null || !bg._bgManager)
                return;
            const source = this.rendererActor(bg._monitorIndex);
            if (source)
                this.attach(bg, bg._bgManager, source, this.mode);
        } catch (e) {
            this.log.warn(`live overview: clone for a new background failed: ${String(e)}`);
        }
    }

    /** Removes every clone and adds them again when the mode is on and the overview is visible. */
    refresh(): void {
        this.clear();
        if (this.mode === null || !Main.overview.visible)
            return;
        for (const bg of this.backgrounds()) {
            const source = this.rendererActor(bg._monitorIndex);
            if (source && bg._bgManager)
                this.attach(bg, bg._bgManager, source, this.mode);
        }
    }

    destroy(): void {
        this.mode = null;
        const proto = Workspace.WorkspaceBackground.prototype as unknown as {_init: (...args: unknown[]) => void};
        // Restore only our own wrapper: another extension may have wrapped it after us.
        if (this.originalInit && proto._init === this.patchedInit)
            proto._init = this.originalInit;
        else if (this.originalInit)
            this.log.warn('live overview: WorkspaceBackground._init was wrapped again; leaving it');
        this.originalInit = null;
        this.patchedInit = null;
        this.clear();
    }

    private backgrounds(): WorkspaceBackgroundLike[] {
        const out: WorkspaceBackgroundLike[] = [];
        const walk = (a: Clutter.Actor): void => {
            if (a instanceof Workspace.WorkspaceBackground)
                out.push(a as unknown as WorkspaceBackgroundLike);
            else
                a.get_children().forEach(walk);
        };
        // The primary's backgrounds live under Main.overview._overview; each secondary monitor's view (and its
        // background) is added to layoutManager.overviewGroup instead.
        const roots = [(Main.overview as unknown as {_overview?: Clutter.Actor})._overview,
            (Main.layoutManager as unknown as {overviewGroup?: Clutter.Actor}).overviewGroup];
        for (const root of roots) {
            if (root)
                walk(root);
        }
        return [...new Set(out)];
    }

    private attach(bg: WorkspaceBackgroundLike, manager: BackgroundManagerLike, source: Clutter.Actor,
        mode: LiveOverviewMode): void {
        const native = manager.backgroundActor;
        const clone = new Clutter.Clone({source});
        // A fixed tiny request keeps the clone out of the layout; the constraint gives it the native size.
        clone.set_size(1, 1);
        clone.add_constraint(new Clutter.BindConstraint({source: native, coordinate: Clutter.BindCoordinate.ALL}));
        if (mode.rounded) {
            const effect = new RoundedCornersEffect();
            effect.setBackground(bg);
            clone.add_effect(effect);
        }
        bg._backgroundGroup.insert_child_above(clone, native);
        // The native still frame would bleed through the antialiased edge of the clone's corners.
        native.opacity = 0;
        const alive = {clone: true, native: true};
        // The Shell destroys the backgrounds when the overview closes, the native actor before the clone.
        clone.connect('destroy', () => { alive.clone = false; });
        native.connect('destroy', () => { alive.native = false; });
        const entry: Entry = {clone, native, manager, changedId: 0, alive};
        // The manager swaps in a new background actor when the wallpaper changes and fades the old one out:
        // leave the old one hidden.
        entry.changedId = manager.connect('changed', () => {
            alive.native = false;
            this.refresh();
        });
        this.entries.push(entry);
    }

    private clear(): void {
        const entries = this.entries;
        this.entries = [];
        for (const e of entries) {
            try {
                e.manager.disconnect(e.changedId);
            } catch (err) {
                this.log.warn(`live overview: disconnect failed: ${String(err)}`);
            }
            if (e.alive.native)
                e.native.opacity = 255;
            if (e.alive.clone)
                e.clone.destroy();
        }
    }
}
