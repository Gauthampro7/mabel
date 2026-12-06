import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gst from 'gi://Gst?version=1.0';
import GstVideo from 'gi://GstVideo?version=1.0';
import System from 'system';
import {asciiFrameTag, asciiGeometry, normalizeAscii, type AsciiGeometry, type AsciiSettings} from '../common/ascii.js';
import {FIT_MODES} from '../common/fit-mode.js';
import type {FitMode} from '../common/fit-mode.js';
import {AsciiBin, loadAsciiShader} from './ascii-effect.js';
import {composeOnCanvas, composeRegions, type CanvasPart} from './frame-canvas.js';
import {frameFileName, frameLayout, spanFrameName, SNAPSHOT_EXIT, type SpanRegion} from '../common/frames.js';

// Short-lived helper: extracts the middle frame of a video as a PNG into --out-dir and prints its path.
// It runs without a display (no GTK/GDK) and only makes synchronous calls on the main thread; nothing
// here is a callback from a GStreamer streaming thread.
//
// Usage: gjs -m snapshot.js --uri <uri> --width <w> --height <h> --fit <mode> --out-dir <dir>
//    or: gjs -m snapshot.js --canvas <w>x<h> --region <x>,<y>,<w>,<h> <uri> [--region …] --fallback <uri>
//                           --fit <mode> --out-dir <dir>   (one frame spanning every monitor)
// Both forms accept --ascii <cellPx>,<glow>,<0|1>: the frame goes through the ASCII effect (GL without a display);
// if GL fails, the plain frame is written under its plain name and the reason goes to stderr.

const TAG = '[mabel-snapshot]';
const STATE_TIMEOUT = 10 * Number(Gst.SECOND);
const CONVERT_TIMEOUT = 10 * Number(Gst.SECOND);

class SnapshotError extends Error {}
/** The ASCII effect could not run (GL missing or failing); the plain frame is used instead. */
class AsciiEffectError extends Error {}

/** `--ascii <cellPx>,<glow>,<0|1>`: undefined when absent, null when malformed. */
function parseAscii(argv: string[]): AsciiSettings | null | undefined {
    const i = argv.indexOf('--ascii');
    if (i < 0)
        return undefined;
    const m = /^(\d+),(\d+),([01])$/.exec(argv[i + 1] ?? '');
    return m ? normalizeAscii(Number(m[1]), Number(m[2]), m[3] === '1') : null;
}

interface Args {
    uri: string;
    width: number;
    height: number;
    fit: FitMode;
    outDir: string;
    ascii: AsciiSettings | null;
}

function parseArgs(argv: string[]): Args | null {
    const value = (name: string): string | null => {
        const i = argv.indexOf(name);
        return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
    };
    const uri = value('--uri');
    const outDir = value('--out-dir');
    const width = Number(value('--width'));
    const height = Number(value('--height'));
    const fit = value('--fit');
    if (!uri || !outDir || !fit || !(FIT_MODES as readonly string[]).includes(fit) || !Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0)
        return null;
    const ascii = parseAscii(argv);
    if (ascii === null)
        return null;
    return {uri, width, height, fit: fit as FitMode, outDir, ascii: ascii ?? null};
}

interface SpanArgs {
    canvasW: number;
    canvasH: number;
    regions: SpanRegion[];
    fallback: string;
    fit: FitMode;
    outDir: string;
    ascii: AsciiSettings | null;
}

const MAX_CANVAS_SIDE = 8192;

function parseSpanArgs(argv: string[]): SpanArgs | null {
    const value = (name: string): string | null => {
        const i = argv.indexOf(name);
        return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
    };
    const canvas = /^(\d+)x(\d+)$/.exec(value('--canvas') ?? '');
    const fallback = value('--fallback');
    const outDir = value('--out-dir');
    const fit = value('--fit');
    if (!canvas || !fallback || !outDir || !fit || !(FIT_MODES as readonly string[]).includes(fit))
        return null;
    const canvasW = Number(canvas[1]);
    const canvasH = Number(canvas[2]);
    if (canvasW <= 0 || canvasH <= 0 || canvasW > MAX_CANVAS_SIDE || canvasH > MAX_CANVAS_SIDE)
        return null;
    const regions: SpanRegion[] = [];
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] !== '--region')
            continue;
        const rect = /^(\d+),(\d+),(\d+),(\d+)$/.exec(argv[i + 1] ?? '');
        const uri = argv[i + 2];
        if (!rect || !uri)
            return null;
        const [x, y, w, h] = rect.slice(1).map(Number);
        if (w <= 0 || h <= 0)
            return null;
        regions.push({x, y, w, h, uri});
    }
    const ascii = parseAscii(argv);
    if (regions.length === 0 || ascii === null)
        return null;
    return {canvasW, canvasH, regions, fallback, fit: fit as FitMode, outDir, ascii: ascii ?? null};
}

/** Fail with SnapshotError if the pipeline posted an error (checked after every state change). */
function throwIfBusError(pipeline: Gst.Element): void {
    const msg = pipeline.get_bus()?.pop_filtered(Gst.MessageType.ERROR) ?? null;
    if (msg) {
        const [err] = msg.parse_error();
        throw new SnapshotError(`pipeline error: ${err?.message}`);
    }
}

function settle(pipeline: Gst.Element, what: string): void {
    const [ret] = pipeline.get_state(STATE_TIMEOUT);
    throwIfBusError(pipeline);
    if (ret !== Gst.StateChangeReturn.SUCCESS)
        throw new SnapshotError(`${what}: state change did not complete`);
}

function pullFrame(uri: string): Gst.Sample {
    // The URI is set as a property, never interpolated into the launch string.
    const pipeline = Gst.parse_launch('uridecodebin name=src ! video/x-raw ! appsink name=sink sync=false') as Gst.Pipeline;
    try {
        pipeline.get_by_name('src')!.set_property('uri', uri);
        const sink = pipeline.get_by_name('sink')!;
        pipeline.set_state(Gst.State.PAUSED);
        settle(pipeline, 'preroll');
        const [haveDuration, duration] = pipeline.query_duration(Gst.Format.TIME);
        if (haveDuration && duration > 0) {
            if (!pipeline.seek_simple(Gst.Format.TIME, Gst.SeekFlags.FLUSH | Gst.SeekFlags.ACCURATE,
                Math.floor(duration / 2)))
                throw new SnapshotError('seek failed');
            settle(pipeline, 'seek');
        }
        const sample = (sink as unknown as {emit(signal: string): Gst.Sample | null}).emit('pull-preroll');
        if (!sample)
            throw new SnapshotError('no frame available');
        return sample;
    } finally {
        pipeline.set_state(Gst.State.NULL);
    }
}

function convertToPng(sample: Gst.Sample, w: number, h: number): Uint8Array {
    const png = GstVideo.video_convert_sample(sample, Gst.Caps.from_string(`image/png,width=${w},height=${h}`)!,
        CONVERT_TIMEOUT);
    const buffer = png?.get_buffer();
    if (!buffer)
        throw new SnapshotError('PNG conversion failed');
    const [mapped, map] = buffer.map(Gst.MapFlags.READ);
    if (!mapped)
        throw new SnapshotError('cannot map PNG buffer');
    try {
        return new Uint8Array(map.data); // copy before unmapping
    } finally {
        buffer.unmap(map);
    }
}

function frameSize(sample: Gst.Sample): [number, number] {
    const structure = sample.get_caps()?.get_structure(0);
    const [okW, videoW] = structure?.get_int('width') ?? [false, 0];
    const [okH, videoH] = structure?.get_int('height') ?? [false, 0];
    if (!okW || !okH || videoW <= 0 || videoH <= 0)
        throw new SnapshotError('frame has no size');
    return [videoW, videoH];
}

/**
 * The frame turned into ASCII at its on-screen size, through the same GL chain as the live video (AsciiBin):
 * appsrc ! AsciiBin(gldownload ! RGBA ! appsink). Throws AsciiEffectError when GL fails.
 */
export function asciiSample(sample: Gst.Sample, g: AsciiGeometry, s: AsciiSettings): Gst.Sample {
    const pipeline = new Gst.Pipeline({name: 'mabel-ascii-still'});
    try {
        const src = Gst.ElementFactory.make('appsrc', null);
        const download = Gst.ElementFactory.make('gldownload', null);
        const rgba = Gst.ElementFactory.make('capsfilter', null);
        const sink = Gst.ElementFactory.make('appsink', null);
        if (!src || !download || !rgba || !sink)
            throw new AsciiEffectError('missing GStreamer element (appsrc, gldownload or appsink)');
        src.set_property('caps', sample.get_caps());
        src.set_property('format', Gst.Format.TIME);
        rgba.set_property('caps', Gst.Caps.from_string('video/x-raw,format=RGBA'));
        sink.set_property('sync', false);
        const tail = new Gst.Bin({name: 'mabel-ascii-still-tail'});
        for (const e of [download, rgba, sink])
            tail.add(e);
        download.link(rgba);
        rgba.link(sink);
        tail.add_pad(Gst.GhostPad.new('sink', download.get_static_pad('sink')!));
        let ascii: AsciiBin;
        try {
            ascii = AsciiBin.create(tail, loadAsciiShader());
        } catch (e) {
            throw new AsciiEffectError(e instanceof Error ? e.message : String(e));
        }
        ascii.setGeometry(g);
        ascii.setUniforms(s);
        pipeline.add(src);
        pipeline.add(ascii.bin);
        if (!src.link(ascii.bin))
            throw new AsciiEffectError('cannot link the frame to the ASCII chain');
        pipeline.set_state(Gst.State.PLAYING);
        const emitter = (o: Gst.Element) => o as unknown as {emit(signal: string, ...args: unknown[]): unknown};
        emitter(src).emit('push-sample', sample);
        emitter(src).emit('end-of-stream');
        // Wait on the appsink itself (an appsrc pipeline need not post EOS on the bus), checking for errors in
        // short steps so a GL failure ends the wait at once instead of at the timeout.
        const step = 100 * Number(Gst.MSECOND);
        for (let waited = 0; waited < CONVERT_TIMEOUT; waited += step) {
            const err = pipeline.get_bus()!.pop_filtered(Gst.MessageType.ERROR);
            if (err)
                throw new AsciiEffectError(err.parse_error()[0]?.message ?? 'pipeline error');
            const out = emitter(sink).emit('try-pull-sample', step) as Gst.Sample | null;
            if (out)
                return out;
        }
        throw new AsciiEffectError('no frame came out');
    } finally {
        pipeline.set_state(Gst.State.NULL);
    }
}

/** The frame as it would appear in ASCII on a target of targetW×targetH (or unchanged without ASCII). */
function maybeAscii(sample: Gst.Sample, ascii: AsciiSettings | null, fit: FitMode, targetW: number,
    targetH: number): Gst.Sample {
    if (!ascii)
        return sample;
    const [videoW, videoH] = frameSize(sample);
    return asciiSample(sample, asciiGeometry(fit, videoW, videoH, targetW, targetH, ascii.cellPx), ascii);
}

function toPng(sample: Gst.Sample, targetW: number, targetH: number, fit: FitMode): Uint8Array {
    const [videoW, videoH] = frameSize(sample);
    const layout = frameLayout(fit, videoW, videoH, targetW, targetH);
    if (fit === 'fill' || fit === 'stretch')
        return convertToPng(sample, layout.canvasW, layout.canvasH);
    return composeOnCanvas(convertToPng(sample, layout.videoW, layout.videoH), layout);
}

function run(args: Args): string {
    const info = Gio.File.new_for_uri(args.uri).query_info('time::modified,standard::size',
        Gio.FileQueryInfoFlags.NONE, null);
    const name = frameFileName(args.uri, info.get_attribute_uint64('time::modified'), info.get_size(),
        args.width, args.height, args.fit, asciiFrameTag(args.ascii));
    return writeFrame(args.outDir, name, () => toPng(maybeAscii(pullFrame(args.uri), args.ascii, args.fit,
        args.width, args.height), args.width, args.height, args.fit));
}

/** Runs with ASCII; if the effect fails, prints why and makes the plain frame (under its plain name) instead. */
function withAsciiFallback<T extends {ascii: AsciiSettings | null}>(args: T, make: (a: T) => string): string {
    try {
        return make(args);
    } catch (e) {
        if (!(e instanceof AsciiEffectError))
            throw e;
        printerr(`${TAG} ASCII effect failed, writing the plain frame: ${e.message}`);
        return make({...args, ascii: null});
    }
}

/** Identity of a video file for the cache name: URI, mtime and size (a missing file has its own key). */
function fileKey(uri: string): string {
    try {
        const info = Gio.File.new_for_uri(uri).query_info('time::modified,standard::size', Gio.FileQueryInfoFlags.NONE, null);
        return `${uri}\n${info.get_attribute_uint64('time::modified')}\n${info.get_size()}`;
    } catch {
        return `${uri}\nmissing`;
    }
}

/** The middle frame of `uri` as a PNG at the video's own size, or in ASCII at its size on a w×h region. */
function nativePng(uri: string, ascii: AsciiSettings | null, fit: FitMode, w: number, h: number): Uint8Array {
    const sample = maybeAscii(pullFrame(uri), ascii, fit, w, h);
    const [videoW, videoH] = frameSize(sample);
    return convertToPng(sample, videoW, videoH);
}

function runSpan(args: SpanArgs): string {
    const tag = asciiFrameTag(args.ascii);
    const name = spanFrameName([`${args.canvasW}x${args.canvasH}`, args.fit, `fallback ${fileKey(args.fallback)}`,
        ...args.regions.map(r => `${r.x},${r.y},${r.w},${r.h}\n${fileKey(r.uri)}`), ...tag === '' ? [] : [tag]]);
    return writeFrame(args.outDir, name, () => {
        // Each video is decoded once even if several monitors show it (in ASCII, once per region size: the letters
        // follow the screen); a video that fails (moved, unreadable) shows the fallback (the main video) in its
        // region, and only a failing fallback fails the whole frame. A failing ASCII effect fails the whole frame
        // so the caller can make the plain one.
        const frames = new Map<string, Uint8Array | null>();
        const frameOf = (uri: string, region: SpanRegion): Uint8Array | null => {
            const key = args.ascii ? `${uri}\n${region.w}x${region.h}` : uri;
            if (!frames.has(key)) {
                try {
                    frames.set(key, nativePng(uri, args.ascii, args.fit, region.w, region.h));
                } catch (e) {
                    if (e instanceof AsciiEffectError)
                        throw e;
                    printerr(`${TAG} region video failed, using the fallback: ${e instanceof Error ? e.message : String(e)}`);
                    frames.set(key, null);
                }
            }
            return frames.get(key) ?? null;
        };
        const parts: CanvasPart[] = args.regions.map(region => {
            const png = frameOf(region.uri, region) ?? frameOf(args.fallback, region);
            if (!png)
                throw new SnapshotError('the fallback video failed too');
            return {region, png};
        });
        return composeRegions(args.canvasW, args.canvasH, parts, args.fit);
    });
}

/** Writes the PNG made by `make` as `name` in outDir (temp file + rename) unless it is already cached. */
function writeFrame(outDir: string, name: string, make: () => Uint8Array): string {
    const target = GLib.build_filenamev([outDir, name]);
    if (GLib.file_test(target, GLib.FileTest.IS_REGULAR))
        return target;

    GLib.mkdir_with_parents(outDir, 0o700);
    const tmp = GLib.build_filenamev([outDir, `.${name}.tmp`]);
    try {
        const png = make();
        GLib.file_set_contents(tmp, png);
        Gio.File.new_for_path(tmp).move(Gio.File.new_for_path(target), Gio.FileCopyFlags.OVERWRITE, null, null);
    } catch (e) {
        try {
            Gio.File.new_for_path(tmp).delete(null);
        } catch {
            // no tmp file to remove
        }
        throw e;
    }
    return target;
}

function main(): number {
    const span = System.programArgs.includes('--canvas') ? parseSpanArgs(System.programArgs) : null;
    const args = span ? null : parseArgs(System.programArgs);
    if (!args && !span) {
        printerr(`${TAG} usage: snapshot.js --uri <uri> --width <w> --height <h> --fit <mode> --out-dir <dir>`);
        return SNAPSHOT_EXIT.USAGE;
    }
    // GL without a display: this helper has no window and may run where no compositor is reachable.
    if ((span ?? args)!.ascii)
        GLib.setenv('GST_GL_WINDOW', 'surfaceless', false);
    Gst.init([]);
    // Without gtk4paintablesink Mabel cannot play video, so it must leave the user's wallpaper
    // untouched. Exit 3 tells the caller not to replace it with a frame. A missing appsink is a plain failure (4).
    if (!Gst.ElementFactory.find('gtk4paintablesink')) {
        printerr(`${TAG} missing GStreamer element: gtk4paintablesink`);
        return SNAPSHOT_EXIT.MISSING_SINK;
    }
    try {
        print(span ? withAsciiFallback(span, runSpan) : withAsciiFallback(args!, run));
        return SNAPSHOT_EXIT.OK;
    } catch (e) {
        printerr(`${TAG} ${e instanceof Error ? e.message : String(e)}`);
        return SNAPSHOT_EXIT.FAILED;
    }
}

System.exit(main());
