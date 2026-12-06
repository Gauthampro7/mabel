import type {FitMode} from './fit-mode.js';
import {frameLayout} from './frames.js';

/** User settings of the ASCII effect. `glow` is 0..100 (the shader gets glow / 25). */
export interface AsciiSettings { cellPx: number; glow: number; darkCharacters: boolean }

export const ASCII_CELL_MIN = 4;
export const ASCII_CELL_MAX = 32;
/** Fixed number of halving stages in the GL chain; unused stages repeat the previous size (passthrough). */
export const ASCII_HALVINGS = 4;
export const ASCII_DEFAULTS: AsciiSettings = {cellPx: 8, glow: 50, darkCharacters: true};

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
 * `cellPx` screen pixels whatever the video resolution or fit mode); `grid` has one texel per character cell;
 * `stages` are the halvings from the video size towards the grid (a 2x bilinear reduction averages exactly, so the
 * cell colour is a box average instead of a few aliased samples).
 */
export interface AsciiGeometry { outW: number; outH: number; gridW: number; gridH: number; stages: [number, number][] }

export function asciiGeometry(fit: FitMode, videoW: number, videoH: number, monW: number, monH: number,
    cellPx: number): AsciiGeometry {
    const layout = frameLayout(fit, videoW, videoH, monW, monH);
    const outW = Math.max(1, layout.videoW);
    const outH = Math.max(1, layout.videoH);
    const gridW = Math.max(1, Math.floor(outW / cellPx));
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

/** GstStructure text for the glshader `uniforms` property. */
export function asciiUniforms(s: AsciiSettings): string {
    return `uniforms, cell=(float)${s.cellPx}, glow=(float)${s.glow / 25}, dark=(float)${s.darkCharacters ? 1 : 0}`;
}

/** Part of a still frame's cache name: '' without ASCII, so plain frames keep their names. */
export function asciiFrameTag(s: AsciiSettings | null): string {
    return s ? `ascii ${s.cellPx} ${s.glow} ${s.darkCharacters ? 1 : 0}` : '';
}
