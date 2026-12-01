export const FIT_MODES = ['fill', 'fit', 'stretch', 'original'] as const;
export type FitMode = typeof FIT_MODES[number];

/** Parse a gsettings `fit-mode` nick; anything unknown falls back to 'fill'. */
export function parseFitMode(s: string): FitMode {
    return (FIT_MODES as readonly string[]).includes(s) ? s as FitMode : 'fill';
}
