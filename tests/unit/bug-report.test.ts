import {test, assert, assertEqual} from '../harness.js';
import {MAX_ENTRIES, parseJournal, redact, formatReport} from '../../src/common/bug-report.js';

const ctx = {home: '/home/ana', user: 'ana', host: 'notebook', video: ''};
const j = (o: object): string => JSON.stringify(o);

test('parseJournal keeps only Mabel entries, in order', () => {
    const text = [
        j({__REALTIME_TIMESTAMP: '1000', SYSLOG_IDENTIFIER: 'gnome-shell', MESSAGE: '[mabel] renderer started, pid=7'}),
        j({__REALTIME_TIMESTAMP: '2000', _COMM: 'podman', MESSAGE: 'container mabel-dev exec'}),
        j({__REALTIME_TIMESTAMP: '3000', _COMM: 'gjs', MESSAGE: '[mabel-renderer] LoadVideo'}),
        'not json',
        '',
        j({__REALTIME_TIMESTAMP: '4000', SYSLOG_IDENTIFIER: 'gnome-shell',
            MESSAGE: 'JS ERROR: x\n@file:///home/ana/.local/share/gnome-shell/extensions/mabel@pedroborraz.github.io/a.js:1'}),
    ].join('\n');
    const e = parseJournal(text);
    assertEqual(e.length, 3);
    assertEqual(e[0].source, 'gnome-shell');
    assertEqual(e[1].source, 'gjs');
    assertEqual(e[1].usec, 3000);
});

test('parseJournal decodes byte-array messages', () => {
    const bytes = [...new TextEncoder().encode('[mabel] olá')];
    assertEqual(parseJournal(j({__REALTIME_TIMESTAMP: '1', _COMM: 'gjs', MESSAGE: bytes}))[0].message, '[mabel] olá');
});

test('parseJournal caps at MAX_ENTRIES, keeping the newest', () => {
    const lines = Array.from({length: MAX_ENTRIES + 20}, (_, i) =>
        j({__REALTIME_TIMESTAMP: String(i), _COMM: 'gjs', MESSAGE: `[mabel] ${i}`}));
    const e = parseJournal(lines.join('\n'));
    assertEqual(e.length, MAX_ENTRIES);
    assertEqual(e[0].message, '[mabel] 20');
});

test('redact home, user and host', () => {
    assertEqual(redact('/home/ana/.local/x by ana on notebook', ctx), '~/.local/x by <user> on <host>');
    assertEqual(redact('banana', ctx), 'banana');
    assertEqual(redact('ana', {home: '', user: '', host: '', video: ''}), 'ana');
});

test('redact video paths and URIs', () => {
    assertEqual(redact('failed: file:///home/ana/V%C3%ADdeos/My%20Film.mp4 here', ctx), 'failed: <video> here');
    assertEqual(redact('not found: "/media/ext/Férias 2026.MKV"', ctx), 'not found: "<video>"');
    assertEqual(redact('open /tmp/clip.webm failed', ctx), 'open <video> failed');
});

test('redact MPRIS player names', () => {
    assertEqual(redact('MPRIS org.mpris.MediaPlayer2.spotify: x', ctx), 'MPRIS org.mpris.MediaPlayer2.<player>: x');
    assertEqual(redact('org.mpris.MediaPlayer2.firefox.instance_1_42', ctx), 'org.mpris.MediaPlayer2.<player>');
});

test('formatReport with entries and when empty', () => {
    const h = {mabel: '1.1', shell: '51.0', os: 'Fedora Linux 45', session: 'wayland'};
    const r = formatReport(h, [{usec: 0, source: 'gjs', message: 'a\nb'}]);
    assert(r.startsWith('Mabel 1.1\nGNOME Shell 51.0\nOS Fedora Linux 45\nSession wayland\n\n'));
    assert(/\d\d:\d\d:\d\d\.\d{3} gjs: a\n {4}b$/.test(r), r);
    assert(formatReport(h, []).endsWith('(no Mabel log lines in this session)'));
});

test('redact keeps stack-trace URIs, minus the home', () => {
    assertEqual(redact('@file:///home/ana/.local/share/gnome-shell/extensions/mabel@x/a.js:12:3', ctx),
        '@file://~/.local/share/gnome-shell/extensions/mabel@x/a.js:12:3');
});

test('redact quoted video names with any quote style', () => {
    assertEqual(redact('Error opening file “/home/ana/My Private Videos/film.mp4”: x', ctx), 'Error opening file “<video>”: x');
    assertEqual(redact("cannot play 'Férias da Maria.mp4'", ctx), "cannot play '<video>'");
    assertEqual(redact('cannot play "clip.WEBM"', ctx), 'cannot play "<video>"');
});

test('redact the configured video exactly, whatever its extension', () => {
    const c = {...ctx, video: '/home/ana/Segredos/aniversário.mpg'};
    assertEqual(redact('open /home/ana/Segredos/aniversário.mpg failed', c), 'open <video> failed');
    assertEqual(redact('file:///home/ana/Segredos/anivers%C3%A1rio.mpg failed', c), '<video> failed');
    assertEqual(redact('decoding aniversário.mpg', c), 'decoding <video>');
});
