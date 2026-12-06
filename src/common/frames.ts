import GLib from 'gi://GLib';
import type {FitMode} from './fit-mode.js';

/** Exit codes of the snapshot helper (renderer/snapshot.js). */
export const SNAPSHOT_EXIT = {OK: 0, USAGE: 2, MISSING_SINK: 3, FAILED: 4} as const;

export const FRAME_NAME = /^frame-[0-9a-f]{16}\.png$/;
/** Temp file the helper writes before renaming it to the frame (`.${frameName}.tmp`); orphaned if it dies midway. */
export const FRAME_TMP_NAME = /^\.frame-[0-9a-f]{16}\.png\.tmp$/;

/**
 * Cache file name of the frame for this video, target size and fit mode; changes if any input changes.
 * `asciiTag` (asciiFrameTag) names the ASCII settings; '' keeps the name of the plain frame.
 */
export function frameFileName(uri: string, mtimeSec: number, size: number, width: number, height: number,
    fit: FitMode, asciiTag = ''): string {
    const key = `${uri}\n${mtimeSec}\n${size}\n${width}x${height}\n${fit}${asciiTag === '' ? '' : `\n${asciiTag}`}`;
    return `frame-${GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, key, -1)!.slice(0, 16)}.png`;
}

/** True only for the file:// URI of a Mabel frame placed directly in cacheDir. */
export function isOwnFrame(uri: string, cacheDir: string): boolean {
    if (!uri.startsWith('file://'))
        return false;
    let path: string;
    try {
        [path] = GLib.filename_from_uri(uri);
    } catch {
        return false;
    }
    const dir = cacheDir.length > 1 ? cacheDir.replace(/\/+$/, '') : cacheDir;
    return GLib.path_get_dirname(path) === dir && FRAME_NAME.test(GLib.path_get_basename(path));
}

/** Smallest size that covers the target keeping the video aspect ratio, never upscaling. */
export function coverSize(videoW: number, videoH: number, targetW: number, targetH: number): [number, number] {
    const scale = Math.min(1, Math.max(targetW / videoW, targetH / videoH));
    return [Math.round(videoW * scale), Math.round(videoH * scale)];
}

/** Where the scaled video sits on the PNG canvas (all sizes in pixels). */
export interface FrameLayout { canvasW: number; canvasH: number; videoW: number; videoH: number; x: number; y: number }

/**
 * Canvas and video size for a fit mode. `fill` is the cover crop of today (the wallpaper crops the rest),
 * `stretch` deforms to the target, `fit` letterboxes at the largest size that fits (never upscaling the
 * video: the canvas shrinks instead, so the wallpaper scales it up), `original` is 1 video px per target px.
 */
export function frameLayout(fit: FitMode, videoW: number, videoH: number, targetW: number, targetH: number): FrameLayout {
    if (fit === 'fill') {
        const [w, h] = coverSize(videoW, videoH, targetW, targetH);
        return {canvasW: w, canvasH: h, videoW: w, videoH: h, x: 0, y: 0};
    }
    if (fit === 'stretch')
        return {canvasW: targetW, canvasH: targetH, videoW: targetW, videoH: targetH, x: 0, y: 0};
    const f = Math.min(targetW / videoW, targetH / videoH);
    const s = Math.min(1, f);
    const vw = Math.round(videoW * s);
    const vh = Math.round(videoH * s);
    const cw = fit === 'fit' ? Math.round(targetW * s / f) : targetW;
    const ch = fit === 'fit' ? Math.round(targetH * s / f) : targetH;
    return {canvasW: cw, canvasH: ch, videoW: vw, videoH: vh, x: Math.floor((cw - vw) / 2), y: Math.floor((ch - vh) / 2)};
}

/** One monitor's part of a spanned still frame, in canvas pixels, and the video it shows. */
export interface SpanRegion { x: number; y: number; w: number; h: number; uri: string }

/**
 * How a video of vw×vh goes into a region of w×h: scale per axis and the top-left of the scaled video relative to
 * the region (negative when it is cropped). The region is filled exactly like the live window would: `fill` covers
 * and crops the edges, `fit` letterboxes, `stretch` deforms, `original` keeps 1:1 and centers.
 */
export function regionPlacement(fit: FitMode, vw: number, vh: number, w: number, h: number):
    {scaleX: number; scaleY: number; x: number; y: number} {
    let sx: number;
    let sy: number;
    if (fit === 'stretch') {
        sx = w / vw;
        sy = h / vh;
    } else {
        const s = fit === 'fill' ? Math.max(w / vw, h / vh) : fit === 'fit' ? Math.min(w / vw, h / vh) : 1;
        sx = s;
        sy = s;
    }
    return {scaleX: sx, scaleY: sy, x: Math.floor((w - vw * sx) / 2), y: Math.floor((h - vh * sy) / 2)};
}

/** Cache file name of a spanned still frame; `parts` describe every input (videos, regions, canvas, fit). */
export function spanFrameName(parts: readonly string[]): string {
    const key = `span\n${parts.join('\n\n')}`;
    return `frame-${GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, key, -1)!.slice(0, 16)}.png`;
}
