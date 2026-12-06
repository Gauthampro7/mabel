import type {FitMode} from './fit-mode.js';
/**
 * User settings of the ASCII effect. `cellPx` is the cell height in physical screen pixels (the width is 0.6 of it,
 * like a terminal cell); `glow` is 0..100, the strength of the halo under bright letters (0 = no halo).
 */
export interface AsciiSettings { cellPx: number; glow: number; darkCharacters: boolean }

export const ASCII_CELL_MIN = 6;
export const ASCII_CELL_MAX = 32;
/** Fixed number of halving stages in the GL chain; unused stages repeat the previous size (passthrough). */
export const ASCII_HALVINGS = 4;
export const ASCII_DEFAULTS: AsciiSettings = {cellPx: 10, glow: 50, darkCharacters: false};

/** Cell width for a cell height: monospace glyphs are about 0.6 as wide as they are tall. */
export function asciiCellWidth(cellPx: number): number {
    return Math.round(0.6 * cellPx);
}

/**
 * Size the video has on screen for a fit mode, in monitor pixels. Unlike frameLayout this upscales a video smaller
 * than the monitor: the effect is drawn at screen size so a cell is always `cellPx` screen pixels tall. `original`
 * keeps 1:1 even for a video larger than the monitor: the window then scales it down, so the letters come out finer
 * than `cellPx` (finer than the setting allows), a look worth keeping at the cost of drawing more pixels.
 */
export function asciiScreenSize(fit: FitMode, videoW: number, videoH: number, monW: number, monH: number):
    [number, number] {
    const vw = Math.max(1, videoW);
    const vh = Math.max(1, videoH);
    if (fit === 'stretch')
        return [Math.max(1, monW), Math.max(1, monH)];
    const scale = fit === 'fill' ? Math.max(monW / vw, monH / vh)
        : fit === 'fit' ? Math.min(monW / vw, monH / vh) : 1;
    return [Math.max(1, Math.round(vw * scale)), Math.max(1, Math.round(vh * scale))];
}

const clampRound = (v: number, lo: number, hi: number, fallback: number): number =>
    Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : fallback;

/** Settings from untrusted numbers (gsettings, D-Bus): clamped, rounded, NaN → default. */
export function normalizeAscii(cellPx: number, glow: number, darkCharacters: boolean): AsciiSettings {
    return {
        cellPx: clampRound(cellPx, ASCII_CELL_MIN, ASCII_CELL_MAX, ASCII_DEFAULTS.cellPx),
        glow: clampRound(glow, 0, 100, ASCII_DEFAULTS.glow),
        darkCharacters,
    };
}

/**
 * Sizes of the GL chain for one video on one monitor. `out` is the size the video has on screen (so a cell is
 * `cellPx` screen pixels tall whatever the video resolution or fit mode); `grid` has one texel per character cell;
 * `stages` are the halvings from the video size towards the grid (a 2x bilinear reduction averages exactly, so the
 * cell colour is a box average instead of a few aliased samples).
 */
export interface AsciiGeometry { outW: number; outH: number; gridW: number; gridH: number; stages: [number, number][] }

export function asciiGeometry(fit: FitMode, videoW: number, videoH: number, monW: number, monH: number,
    cellPx: number): AsciiGeometry {
    const [outW, outH] = asciiScreenSize(fit, videoW, videoH, monW, monH);
    const gridW = Math.max(1, Math.floor(outW / asciiCellWidth(cellPx)));
    const gridH = Math.max(1, Math.floor(outH / cellPx));
    const stages: [number, number][] = [];
    let w = Math.max(1, videoW);
    let h = Math.max(1, videoH);
    for (let i = 0; i < ASCII_HALVINGS; i++) {
        if (Math.floor(w / 2) >= gridW && Math.floor(h / 2) >= gridH) {
            w = Math.floor(w / 2);
            h = Math.floor(h / 2);
        }
        stages.push([w, h]);
    }
    return {outW, outH, gridW, gridH, stages};
}

/**
 * GstStructure text for the glshader `uniforms` property. The bloom strength is glow * 9 / 1000 (50 → 0.45); written
 * that way because 0.009 * glow is not exact in binary floating point.
 */
export function asciiUniforms(s: AsciiSettings): string {
    return `uniforms, cellw=(float)${asciiCellWidth(s.cellPx)}, cellh=(float)${s.cellPx}, ` +
        `bloom=(float)${s.glow * 9 / 1000}, dark=(float)${s.darkCharacters ? 1 : 0}`;
}

/** GstStructure text for the bloom pass: the cell aspect, so the halo weights use round distances on screen. */
export function asciiBloomUniforms(s: AsciiSettings): string {
    return `uniforms, aspect=(float)${asciiCellWidth(s.cellPx) / s.cellPx}`;
}

/** Part of a still frame's cache name: '' without ASCII, so plain frames keep their names. */
export function asciiFrameTag(s: AsciiSettings | null): string {
    return s ? `ascii ${s.cellPx} ${s.glow} ${s.darkCharacters ? 1 : 0}` : '';
}
