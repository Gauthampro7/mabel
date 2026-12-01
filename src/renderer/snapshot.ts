import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gst from 'gi://Gst?version=1.0';
import GstVideo from 'gi://GstVideo?version=1.0';
import System from 'system';
import {FIT_MODES} from '../common/fit-mode.js';
import type {FitMode} from '../common/fit-mode.js';
import {composeOnCanvas} from './frame-canvas.js';
import {frameFileName, frameLayout, SNAPSHOT_EXIT} from '../common/frames.js';

// Short-lived helper: extracts the middle frame of a video as a PNG into --out-dir and prints its path.
// It runs without a display (no GTK/GDK) and only makes synchronous calls on the main thread; nothing
// here is a callback from a GStreamer streaming thread.
//
// Usage: gjs -m snapshot.js --uri <uri> --width <w> --height <h> --fit <mode> --out-dir <dir>

const TAG = '[mabel-snapshot]';
const STATE_TIMEOUT = 10 * Number(Gst.SECOND);
const CONVERT_TIMEOUT = 10 * Number(Gst.SECOND);

class SnapshotError extends Error {}

interface Args {
    uri: string;
    width: number;
    height: number;
    fit: FitMode;
    outDir: string;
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
    return {uri, width, height, fit: fit as FitMode, outDir};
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

function toPng(sample: Gst.Sample, targetW: number, targetH: number, fit: FitMode): Uint8Array {
    const structure = sample.get_caps()?.get_structure(0);
    const [okW, videoW] = structure?.get_int('width') ?? [false, 0];
    const [okH, videoH] = structure?.get_int('height') ?? [false, 0];
    if (!okW || !okH || videoW <= 0 || videoH <= 0)
        throw new SnapshotError('frame has no size');
    const layout = frameLayout(fit, videoW, videoH, targetW, targetH);
    if (fit === 'fill' || fit === 'stretch')
        return convertToPng(sample, layout.canvasW, layout.canvasH);
    return composeOnCanvas(convertToPng(sample, layout.videoW, layout.videoH), layout);
}

function run(args: Args): string {
    const info = Gio.File.new_for_uri(args.uri).query_info('time::modified,standard::size',
        Gio.FileQueryInfoFlags.NONE, null);
    const name = frameFileName(args.uri, info.get_attribute_uint64('time::modified'), info.get_size(),
        args.width, args.height, args.fit);
    const target = GLib.build_filenamev([args.outDir, name]);
    if (GLib.file_test(target, GLib.FileTest.IS_REGULAR))
        return target;

    GLib.mkdir_with_parents(args.outDir, 0o700);
    const tmp = GLib.build_filenamev([args.outDir, `.${name}.tmp`]);
    try {
        const png = toPng(pullFrame(args.uri), args.width, args.height, args.fit);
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
    const args = parseArgs(System.programArgs);
    if (!args) {
        printerr(`${TAG} usage: snapshot.js --uri <uri> --width <w> --height <h> --fit <mode> --out-dir <dir>`);
        return SNAPSHOT_EXIT.USAGE;
    }
    Gst.init([]);
    // Without gtk4paintablesink Mabel cannot play video, so it must leave the user's wallpaper
    // untouched. Exit 3 tells the caller not to replace it with a frame. A missing appsink is a plain failure (4).
    if (!Gst.ElementFactory.find('gtk4paintablesink')) {
        printerr(`${TAG} missing GStreamer element: gtk4paintablesink`);
        return SNAPSHOT_EXIT.MISSING_SINK;
    }
    try {
        print(run(args));
        return SNAPSHOT_EXIT.OK;
    } catch (e) {
        printerr(`${TAG} ${e instanceof Error ? e.message : String(e)}`);
        return SNAPSHOT_EXIT.FAILED;
    }
}

System.exit(main());
