export interface SoundPrefs {
    enabled: boolean;
    volumePercent: number;
    muteWithOtherAudio: boolean;
    muteInOverview: boolean;
}

/** Which monitor's window plays the sound (-1 = none) and at what volume (0..1). */
export function soundOutput(prefs: SoundPrefs, primary: number): {monitor: number; volume: number} {
    const v = prefs.volumePercent / 100;
    return {
        monitor: prefs.enabled ? primary : -1,
        volume: Number.isNaN(v) ? 0 : Math.min(1, Math.max(0, v)),
    };
}

/** Whether the sound must be muted: another app is playing audio, or the overview is open. */
export function shouldMute(prefs: SoundPrefs, otherAudioPlaying: boolean, overviewVisible: boolean): boolean {
    return (prefs.muteWithOtherAudio && otherAudioPlaying) || (prefs.muteInOverview && overviewVisible);
}
