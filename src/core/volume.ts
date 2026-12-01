/** Limits a volume to the integer range 0..100; NaN becomes 0. */
export function clampVolume(percent: number): number {
    if (Number.isNaN(percent))
        return 0;
    return Math.min(100, Math.max(0, Math.round(percent)));
}

/** Parses what the user typed in a volume field. null = invalid (caller restores the old value). */
export function parseVolumeInput(text: string): number | null {
    const m = /^\s*(-?\d+(?:\.\d+)?)\s*%?\s*$/.exec(text);
    if (!m)
        return null;
    return clampVolume(Number(m[1]));
}
