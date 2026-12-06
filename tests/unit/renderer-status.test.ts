import Gio from 'gi://Gio';
import {test, assert, assertEqual} from '../harness.js';
import {parsePo, setCatalog} from '../../src/common/i18n.js';
import {parseRendererStatus, toStatusRecord, statusNotice, UNKNOWN_STATUS} from '../../src/common/renderer-status.js';

test('renderer status round-trips and tolerates garbage', () => {
    const s = {state: 'ok', decoder: 'dav1ddec', hardware: false, message: '', audioTrack: null, failedMonitors: [], effectError: ''} as const;
    assertEqual(JSON.stringify(parseRendererStatus(toStatusRecord(s))), JSON.stringify(s));
    assertEqual(JSON.stringify(parseRendererStatus({})), JSON.stringify(UNKNOWN_STATUS));
    assertEqual(parseRendererStatus({state: 'bogus'}).state, 'unknown');
    assertEqual(parseRendererStatus({state: 'ok', hardware: 'maybe'}).hardware, null);
    assertEqual(JSON.stringify(toStatusRecord(UNKNOWN_STATUS)), '{}');
});

function notices(): string[] {
    const sw = statusNotice({state: 'ok', decoder: 'dav1ddec', hardware: false, message: '', audioTrack: null, failedMonitors: [], effectError: ''})!;
    const miss = statusNotice({state: 'missing-gtk4paintablesink', decoder: '', hardware: null, message: '', audioTrack: null, failedMonitors: [], effectError: ''})!;
    const err = statusNotice({state: 'error', decoder: '', hardware: null, message: 'no such file', audioTrack: null, failedMonitors: [], effectError: ''})!;
    const bare = statusNotice({state: 'error', decoder: '', hardware: null, message: '', audioTrack: null, failedMonitors: [], effectError: ''})!;
    assertEqual(sw.kind, 'warning');
    assertEqual(miss.kind, 'error');
    assertEqual(err.kind, 'error');
    return [sw.title, miss.title, err.title, bare.title];
}

test('statusNotice texts', () => {
    setCatalog(null);
    assertEqual(statusNotice(UNKNOWN_STATUS), null);
    assertEqual(statusNotice({state: 'ok', decoder: 'vah264dec', hardware: true, message: '', audioTrack: null, failedMonitors: [], effectError: ''}), null);
    assertEqual(statusNotice({state: 'ok', decoder: 'x', hardware: null, message: '', audioTrack: null, failedMonitors: [], effectError: ''}), null);
    assertEqual(JSON.stringify(notices()), JSON.stringify([
        'This video is being decoded by the CPU (dav1ddec); it will use more power. ' +
            'Prefer a video in H.264, H.265 or VP9.',
        'The GStreamer component gtk4paintablesink is missing: install the gstreamer1-plugin-gtk4 package ' +
            'and re-enable the extension.',
        'The video could not be played: no such file',
        'The video could not be played.',
    ]));
    const long = statusNotice({state: 'error', decoder: '', hardware: null, message: 'x'.repeat(300), audioTrack: null, failedMonitors: [], effectError: ''})!.title;
    assert(long.endsWith('x…') && long.length === 'The video could not be played: '.length + 201, long);
});

test('statusNotice texts in Brazilian Portuguese are unchanged', () => {
    // Compiled location: build/test/tests/unit/ → the repository root is four levels up.
    const repo = Gio.File.new_for_uri(import.meta.url).get_parent()!.get_parent()!.get_parent()!.get_parent()!.get_parent()!;
    const [, bytes] = repo.get_child('po').get_child('pt_BR.po').load_contents(null);
    try {
        setCatalog(parsePo(new TextDecoder().decode(bytes)));
        assertEqual(JSON.stringify(notices()), JSON.stringify([
            'Este vídeo está sendo decodificado pela CPU (dav1ddec); o consumo será maior. ' +
                'Prefira um vídeo em H.264, H.265 ou VP9.',
            'Falta o componente gtk4paintablesink do GStreamer: instale o pacote ' +
                'gstreamer1-plugin-gtk4 e reative a extensão.',
            'O vídeo não pôde ser reproduzido: no such file',
            'O vídeo não pôde ser reproduzido.',
        ]));
        const long = statusNotice({state: 'error', decoder: '', hardware: null, message: 'x'.repeat(300), audioTrack: null, failedMonitors: [], effectError: ''})!.title;
        assert(long.endsWith('x…') && long.length === 'O vídeo não pôde ser reproduzido: '.length + 201, long);
    } finally {
        setCatalog(null);
    }
});

test('renderer status carries the audio track', () => {
    const s = {state: 'ok', decoder: 'vah264dec', hardware: true, message: '', audioTrack: false, failedMonitors: [], effectError: ''} as const;
    assertEqual(toStatusRecord(s)['audio'], 'no');
    assertEqual(parseRendererStatus(toStatusRecord(s)).audioTrack, false);
    assertEqual(parseRendererStatus({state: 'ok', audio: 'yes'}).audioTrack, true);
    assertEqual(parseRendererStatus({state: 'ok', audio: 'maybe'}).audioTrack, null);
    assertEqual(parseRendererStatus({state: 'bogus', audio: 'yes'}).audioTrack, null);
    assertEqual('audio' in toStatusRecord({...UNKNOWN_STATUS, state: 'ok'}), false);
});

const okWith = (failedMonitors: string[]) =>
    ({state: 'ok', decoder: 'vah264dec', hardware: true, message: '', audioTrack: null, failedMonitors, effectError: ''} as const);

test('failed monitors round-trip through the record, also without a known state', () => {
    const s = okWith(['Dell U2720Q', 'LG 24MK430H']);
    assertEqual(JSON.stringify(parseRendererStatus(toStatusRecord(s))), JSON.stringify(s));
    const unknown = {...UNKNOWN_STATUS, failedMonitors: ['TV']};
    assertEqual(toStatusRecord(unknown), {failed: 'TV'});
    assertEqual(JSON.stringify(parseRendererStatus({failed: 'TV'})), JSON.stringify(unknown));
});
test('failed monitor names from the record are capped', () => {
    const many = Array.from({length: 20}, (_, i) => `M${i}`).join('\n');
    assertEqual(parseRendererStatus({failed: many}).failedMonitors.length, 8);
    assertEqual(parseRendererStatus({failed: 'x'.repeat(300)}).failedMonitors[0].length, 64);
    assertEqual(parseRendererStatus({failed: '\n\n'}).failedMonitors, []);
});
test('statusNotice names the failed monitors', () => {
    setCatalog(null);
    assertEqual(statusNotice(okWith(['Dell', 'TV'])),
        {kind: 'warning', title: 'The video could not be played on: Dell, TV'});
    assertEqual(statusNotice({...UNKNOWN_STATUS, failedMonitors: ['TV']})?.title, 'The video could not be played on: TV');
});
test('a global error wins over failed monitors', () => {
    setCatalog(null);
    assertEqual(statusNotice({...UNKNOWN_STATUS, state: 'error', message: 'boom', failedMonitors: ['TV']})?.title,
        'The video could not be played: boom');
});

test('the effect error round-trips, is capped, and is empty when absent', () => {
    const s = {...UNKNOWN_STATUS, state: 'ok', effectError: 'shader did not compile'} as const;
    assertEqual(toStatusRecord(s)['effect'], 'shader did not compile');
    assertEqual(parseRendererStatus(toStatusRecord(s)).effectError, 'shader did not compile');
    assertEqual(parseRendererStatus({effect: 'x'.repeat(500)}).effectError.length, 200);
    assertEqual(parseRendererStatus({state: 'ok'}).effectError, '');
    assertEqual('effect' in toStatusRecord({...UNKNOWN_STATUS, state: 'ok'}), false);
    assertEqual(toStatusRecord({...UNKNOWN_STATUS, effectError: 'bad'}), {effect: 'bad'});
});
