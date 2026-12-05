import GdkPixbuf from 'gi://GdkPixbuf?version=2.0';
import {regionPlacement, type FrameLayout, type SpanRegion} from '../common/frames.js';
import type {FitMode} from '../common/fit-mode.js';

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

/** One region of a spanned frame: where it goes on the canvas and the PNG (at the video's own size) it shows. */
export interface CanvasPart { region: SpanRegion; png: Uint8Array }

function decodePng(png: Uint8Array): GdkPixbuf.Pixbuf {
    const loader = new GdkPixbuf.PixbufLoader();
    try {
        loader.write(png);
        loader.close();
    } catch (e) {
        try {
            loader.close();
        } catch {
            // already closed by the failed write
        }
        throw new CanvasError(`cannot decode frame: ${e instanceof Error ? e.message : String(e)}`);
    }
    const pixbuf = loader.get_pixbuf();
    if (!pixbuf)
        throw new CanvasError('no decoded frame');
    return pixbuf;
}

/**
 * Opaque black canvas with each part scaled into its region like the live window would show it (regionPlacement),
 * clipped to the region so a cropped video never spills onto the neighbouring monitor.
 */
export function composeRegions(canvasW: number, canvasH: number, parts: readonly CanvasPart[], fit: FitMode): Uint8Array {
    const canvas = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, false, 8, canvasW, canvasH);
    if (!canvas)
        throw new CanvasError('cannot allocate canvas');
    canvas.fill(0x000000ff);
    for (const {region: r, png} of parts) {
        const video = decodePng(png);
        const vw = video.get_width();
        const vh = video.get_height();
        const p = regionPlacement(fit, vw, vh, r.w, r.h);
        const left = Math.max(r.x + Math.max(0, p.x), 0);
        const top = Math.max(r.y + Math.max(0, p.y), 0);
        const right = Math.min(r.x + Math.min(r.w, p.x + Math.round(vw * p.scaleX)), canvasW);
        const bottom = Math.min(r.y + Math.min(r.h, p.y + Math.round(vh * p.scaleY)), canvasH);
        if (right > left && bottom > top) {
            video.composite(canvas, left, top, right - left, bottom - top, r.x + p.x, r.y + p.y, p.scaleX, p.scaleY,
                GdkPixbuf.InterpType.BILINEAR, 255);
        }
    }
    const [ok, bytes] = canvas.save_to_bufferv('png', [], []);
    if (!ok)
        throw new CanvasError('cannot encode canvas');
    return bytes;
}
