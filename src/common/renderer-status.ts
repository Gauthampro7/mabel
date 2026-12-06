import {_, format} from './i18n.js';

export interface RendererStatus {
    state: 'unknown' | 'ok' | 'missing-gtk4paintablesink' | 'error';
    decoder: string;
    hardware: boolean | null;
    message: string;
    /** Whether the video has an audio track; null while unknown. */
    audioTrack: boolean | null;
    /** Names of the monitors whose own video failed (they show the still frame; the others keep playing). */
    failedMonitors: readonly string[];
    /** Why the ASCII effect could not run (the plain video plays instead); '' when there is no such error. */
    effectError: string;
}

export interface StatusNotice {
    kind: 'warning' | 'error';
    title: string;
}

export const UNKNOWN_STATUS: RendererStatus = {state: 'unknown', decoder: '', hardware: null, message: '', audioTrack: null, failedMonitors: [], effectError: ''};

const STATES: readonly string[] = ['ok', 'missing-gtk4paintablesink', 'error'];
const MAX_MESSAGE = 200;
const MAX_FAILED = 8;
const MAX_FAILED_NAME = 64;

/** Validate the a{ss} stored in gsettings; never trust it. */
export function parseRendererStatus(raw: Record<string, string>): RendererStatus {
    const failedMonitors = (raw['failed'] ?? '').split('\n').filter(n => n !== '').slice(0, MAX_FAILED)
        .map(n => n.slice(0, MAX_FAILED_NAME));
    const effectError = (raw['effect'] ?? '').slice(0, MAX_MESSAGE);
    const state = raw['state'] ?? '';
    if (!STATES.includes(state))
        return {...UNKNOWN_STATUS, failedMonitors, effectError};
    const hw = raw['hardware'];
    return {
        state: state as RendererStatus['state'],
        decoder: raw['decoder'] ?? '',
        hardware: hw === 'true' ? true : hw === 'false' ? false : null,
        message: raw['message'] ?? '',
        audioTrack: raw['audio'] === 'yes' ? true : raw['audio'] === 'no' ? false : null,
        failedMonitors,
        effectError,
    };
}

/** Serialise for gsettings a{ss}; empty and null fields are omitted, unknown becomes {}. */
export function toStatusRecord(s: RendererStatus): Record<string, string> {
    const r: Record<string, string> = {};
    if (s.failedMonitors.length > 0)
        r['failed'] = s.failedMonitors.join('\n');
    if (s.effectError !== '')
        r['effect'] = s.effectError;
    if (s.state === 'unknown')
        return r;
    r['state'] = s.state;
    if (s.decoder !== '')
        r['decoder'] = s.decoder;
    if (s.hardware !== null)
        r['hardware'] = s.hardware ? 'true' : 'false';
    if (s.message !== '')
        r['message'] = s.message;
    if (s.audioTrack !== null)
        r['audio'] = s.audioTrack ? 'yes' : 'no';
    return r;
}

/** The banner the preferences show for a status, or null when there is nothing to say. */
export function statusNotice(s: RendererStatus): StatusNotice | null {
    if ((s.state === 'ok' || s.state === 'unknown') && s.failedMonitors.length > 0) {
        return {
            kind: 'warning',
            title: format(_('The video could not be played on: {monitors}'), {monitors: s.failedMonitors.join(', ')}),
        };
    }
    switch (s.state) {
    case 'ok':
        if (s.hardware === false) {
            return {
                kind: 'warning',
                title: format(_('This video is being decoded by the CPU ({decoder}); it will use more power. ' +
                    'Prefer a video in H.264, H.265 or VP9.'), {decoder: s.decoder}),
            };
        }
        return null;
    case 'missing-gtk4paintablesink':
        return {
            kind: 'error',
            title: _('The GStreamer component gtk4paintablesink is missing: install the gstreamer1-plugin-gtk4 ' +
                'package and re-enable the extension.'),
        };
    case 'error': {
        const msg = s.message.length > MAX_MESSAGE ? `${s.message.slice(0, MAX_MESSAGE)}…` : s.message;
        return {
            kind: 'error',
            title: msg === '' ? _('The video could not be played.')
                : format(_('The video could not be played: {message}'), {message: msg}),
        };
    }
    default:
        return null;
    }
}
