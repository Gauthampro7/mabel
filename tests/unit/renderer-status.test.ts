import {test, assert, assertEqual} from '../harness.js';
import {parseRendererStatus, toStatusRecord, statusNotice, UNKNOWN_STATUS} from '../../src/common/renderer-status.js';

test('renderer status round-trips and tolerates garbage', () => {
    const s = {state: 'ok', decoder: 'dav1ddec', hardware: false, message: '', audioTrack: null} as const;
    assertEqual(JSON.stringify(parseRendererStatus(toStatusRecord(s))), JSON.stringify(s));
    assertEqual(JSON.stringify(parseRendererStatus({})), JSON.stringify(UNKNOWN_STATUS));
    assertEqual(parseRendererStatus({state: 'bogus'}).state, 'unknown');
    assertEqual(parseRendererStatus({state: 'ok', hardware: 'maybe'}).hardware, null);
    assertEqual(JSON.stringify(toStatusRecord(UNKNOWN_STATUS)), '{}');
});

test('statusNotice texts', () => {
    assertEqual(statusNotice(UNKNOWN_STATUS), null);
    assertEqual(statusNotice({state: 'ok', decoder: 'vah264dec', hardware: true, message: '', audioTrack: null}), null);
    assertEqual(statusNotice({state: 'ok', decoder: 'x', hardware: null, message: '', audioTrack: null}), null);
    const sw = statusNotice({state: 'ok', decoder: 'dav1ddec', hardware: false, message: '', audioTrack: null})!;
    assertEqual(sw.kind, 'warning');
    assertEqual(sw.title, 'Este vídeo está sendo decodificado pela CPU (dav1ddec); o consumo será maior. ' +
        'Prefira um vídeo em H.264, H.265 ou VP9.');
    const miss = statusNotice({state: 'missing-gtk4paintablesink', decoder: '', hardware: null, message: '', audioTrack: null})!;
    assertEqual(miss.kind, 'error');
    assertEqual(miss.title, 'Falta o componente gtk4paintablesink do GStreamer: instale o pacote ' +
        'gstreamer1-plugin-gtk4 e reative a extensão.');
    const err = statusNotice({state: 'error', decoder: '', hardware: null, message: 'no such file', audioTrack: null})!;
    assertEqual(err.title, 'O vídeo não pôde ser reproduzido: no such file');
    assertEqual(statusNotice({state: 'error', decoder: '', hardware: null, message: '', audioTrack: null})!.title,
        'O vídeo não pôde ser reproduzido.');
    const long = statusNotice({state: 'error', decoder: '', hardware: null, message: 'x'.repeat(300), audioTrack: null})!.title;
    assert(long.endsWith('x…') && long.length === 'O vídeo não pôde ser reproduzido: '.length + 201, long);
});

test('renderer status carries the audio track', () => {
    const s = {state: 'ok', decoder: 'vah264dec', hardware: true, message: '', audioTrack: false} as const;
    assertEqual(toStatusRecord(s)['audio'], 'no');
    assertEqual(parseRendererStatus(toStatusRecord(s)).audioTrack, false);
    assertEqual(parseRendererStatus({state: 'ok', audio: 'yes'}).audioTrack, true);
    assertEqual(parseRendererStatus({state: 'ok', audio: 'maybe'}).audioTrack, null);
    assertEqual(parseRendererStatus({state: 'bogus', audio: 'yes'}).audioTrack, null);
    assertEqual('audio' in toStatusRecord({...UNKNOWN_STATUS, state: 'ok'}), false);
});
