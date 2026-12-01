export interface RendererStatus {
    state: 'unknown' | 'ok' | 'missing-gtk4paintablesink' | 'error';
    decoder: string;
    hardware: boolean | null;
    message: string;
    /** Whether the video has an audio track; null while unknown. */
    audioTrack: boolean | null;
}

export interface StatusNotice {
    kind: 'warning' | 'error';
    title: string;
}

export const UNKNOWN_STATUS: RendererStatus = {state: 'unknown', decoder: '', hardware: null, message: '', audioTrack: null};

const STATES: readonly string[] = ['ok', 'missing-gtk4paintablesink', 'error'];
const MAX_MESSAGE = 200;

/** Validate the a{ss} stored in gsettings; never trust it. */
export function parseRendererStatus(raw: Record<string, string>): RendererStatus {
    const state = raw['state'] ?? '';
    if (!STATES.includes(state))
        return {...UNKNOWN_STATUS};
    const hw = raw['hardware'];
    return {
        state: state as RendererStatus['state'],
        decoder: raw['decoder'] ?? '',
        hardware: hw === 'true' ? true : hw === 'false' ? false : null,
        message: raw['message'] ?? '',
        audioTrack: raw['audio'] === 'yes' ? true : raw['audio'] === 'no' ? false : null,
    };
}

/** Serialise for gsettings a{ss}; empty and null fields are omitted, unknown becomes {}. */
export function toStatusRecord(s: RendererStatus): Record<string, string> {
    const r: Record<string, string> = {};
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
    switch (s.state) {
    case 'ok':
        if (s.hardware === false) {
            return {
                kind: 'warning',
                title: `Este vídeo está sendo decodificado pela CPU (${s.decoder}); o consumo será maior. ` +
                    'Prefira um vídeo em H.264, H.265 ou VP9.',
            };
        }
        return null;
    case 'missing-gtk4paintablesink':
        return {
            kind: 'error',
            title: 'Falta o componente gtk4paintablesink do GStreamer: instale o pacote ' +
                'gstreamer1-plugin-gtk4 e reative a extensão.',
        };
    case 'error': {
        const msg = s.message.length > MAX_MESSAGE ? `${s.message.slice(0, MAX_MESSAGE)}…` : s.message;
        return {
            kind: 'error',
            title: msg === '' ? 'O vídeo não pôde ser reproduzido.' : `O vídeo não pôde ser reproduzido: ${msg}`,
        };
    }
    default:
        return null;
    }
}
