import GdkPixbuf from 'gi://GdkPixbuf?version=2.0';
import type {FrameLayout} from '../common/frames.js';

export class CanvasError extends Error {}

/**
 * Opaque black canvas with the scaled video PNG composited at (layout.x, layout.y); GdkPixbuf needs no display.
 * `composite` (not `copy_area`) blends over the black, so a video with real alpha still yields an opaque PNG.
 */
export function composeOnCanvas(videoPng: Uint8Array, layout: FrameLayout): Uint8Array {
    const loader = new GdkPixbuf.PixbufLoader();
    try {
        loader.write(videoPng);
        loader.close();
    } catch (e) {
        try {
            loader.close();
        } catch {
            // already closed by the failed write
        }
        throw new CanvasError(`cannot decode scaled frame: ${e instanceof Error ? e.message : String(e)}`);
    }
    const video = loader.get_pixbuf();
    if (!video)
        throw new CanvasError('no decoded frame');
    const canvas = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, layout.canvasW, layout.canvasH);
    if (!canvas)
        throw new CanvasError('cannot allocate canvas');
    canvas.fill(0x000000ff);
    const w = Math.min(layout.videoW, video.get_width());
    const h = Math.min(layout.videoH, video.get_height());
    video.composite(canvas, layout.x, layout.y, w, h, layout.x, layout.y, 1, 1, GdkPixbuf.InterpType.NEAREST, 255);
    const [ok, bytes] = canvas.save_to_bufferv('png', [], []);
    if (!ok)
        throw new CanvasError('cannot encode canvas');
    return bytes;
}
