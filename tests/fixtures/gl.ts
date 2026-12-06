import GLib from 'gi://GLib';
import Gst from 'gi://Gst?version=1.0';
import {tmpDir} from '../harness.js';

Gst.init(null as unknown as string[]);

let glCache: boolean | null = null;

/** Whether GStreamer GL works here (a container without a GPU or EGL has none): uploads one test frame. */
export function glAvailable(): boolean {
    if (glCache !== null)
        return glCache;
    let p: Gst.Element | null = null;
    try {
        p = Gst.parse_launch('videotestsrc num-buffers=1 ! glupload ! glcolorconvert ! gldownload ! fakesink');
        p.set_state(Gst.State.PLAYING);
        const msg = p.get_bus()!.timed_pop_filtered(5_000_000_000, Gst.MessageType.EOS | Gst.MessageType.ERROR);
        glCache = msg?.type === Gst.MessageType.EOS;
    } catch {
        glCache = false;
    } finally {
        p?.set_state(Gst.State.NULL);
    }
    if (!glCache)
        print('# SKIP GL tests: GStreamer GL is not available here');
    return glCache;
}

/** A vp8 clip of `frames` frames at w×h in `pattern` (videotestsrc pattern name). */
export function makeGlClip(name: string, frames: number, w: number, h: number, pattern = 'white'): string {
    const path = GLib.build_filenamev([tmpDir(), name]);
    const gen = Gst.parse_launch(`videotestsrc num-buffers=${frames} pattern=${pattern} ! ` +
        `video/x-raw,width=${w},height=${h},framerate=30/1 ! vp8enc ! webmmux ! filesink location="${path}"`);
    gen.set_state(Gst.State.PLAYING);
    const msg = gen.get_bus()!.timed_pop_filtered(10_000_000_000, Gst.MessageType.EOS | Gst.MessageType.ERROR);
    gen.set_state(Gst.State.NULL);
    if (msg?.type !== Gst.MessageType.EOS)
        throw new Error('failed to generate test clip');
    return path;
}

/** Blocks until the pipeline's pending state change completes (or 10 s). */
export function settle(p: Gst.Element): Gst.State {
    const [, state] = p.get_state(10_000_000_000);
    return state ?? Gst.State.VOID_PENDING;
}
