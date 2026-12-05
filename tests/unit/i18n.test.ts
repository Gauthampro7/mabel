import {test, assert, assertEqual, assertThrows} from '../harness.js';
import {parsePo, pickLanguage, setCatalog, _, languageName, format} from '../../src/common/i18n.js';

const SAMPLE = [
    '# Translator comment',
    'msgid ""',
    'msgstr ""',
    '"Content-Type: text/plain; charset=UTF-8\\n"',
    '',
    '#. Translators: the name of your language',
    'msgctxt "language-name"',
    'msgid "English"',
    'msgstr "Português (Brasil)"',
    '',
    '#: src/prefs.ts',
    'msgid "Pause"',
    'msgstr "Pausar"',
    '',
].join('\n');

test('parsePo basics', () => {
    const c = parsePo(SAMPLE);
    assertEqual(c.size, 2);
    assertEqual(c.get('Pause'), 'Pausar');
    assertEqual(c.get('language-name\u0004English'), 'Português (Brasil)');
    assertEqual(c.has(''), false);
});

test('parsePo continuations and escapes', () => {
    const c = parsePo('msgid ""\n"Hello "\n"world"\nmsgstr ""\n"Olá "\n"mundo"\n\n' +
        'msgid "a \\"q\\" \\\\ \\n \\t"\nmsgstr "b \\"q\\" \\\\ \\n \\t"\n');
    assertEqual(c.get('Hello world'), 'Olá mundo');
    assertEqual(c.get('a "q" \\ \n \t'), 'b "q" \\ \n \t');
});

test('parsePo skips untranslated and fuzzy', () => {
    const c = parsePo('msgid "A"\nmsgstr ""\n\n#, fuzzy\nmsgid "B"\nmsgstr "Bê"\n\nmsgid "C"\nmsgstr "Cê"\n');
    assertEqual(c.has('A'), false);
    assertEqual(c.has('B'), false);
    assertEqual(c.get('C'), 'Cê');
});

test('parsePo CRLF', () => {
    const c = parsePo(SAMPLE.replace(/\n/g, '\r\n'));
    assertEqual(c.get('Pause'), 'Pausar');
    assertEqual(c.get('language-name\u0004English'), 'Português (Brasil)');
});

test('parsePo rejects garbage', () => {
    assertThrows(() => parsePo('msgid "unterminated\nmsgstr "x"'));
    assertThrows(() => parsePo('msgstr "x"'));
    assertThrows(() => parsePo('msgid "a"\nbogus "x"\nmsgstr "b"'));
    assertThrows(() => parsePo('msgid "a"\nmsgstr "b" trailing'));
});

test('pickLanguage', () => {
    assertEqual(pickLanguage('', ['pt_BR.UTF-8', 'pt_BR', 'pt.UTF-8', 'pt', 'C'], ['pt_BR']), 'pt_BR');
    assertEqual(pickLanguage('', ['pt_PT.UTF-8', 'pt_PT', 'pt', 'C'], ['pt_BR']), 'en');
    assertEqual(pickLanguage('', ['de_DE.UTF-8', 'de_DE', 'de', 'C'], ['de']), 'de');
    assertEqual(pickLanguage('', ['ca_ES@valencia', 'ca_ES', 'ca@valencia', 'ca', 'C'], ['ca']), 'ca');
    assertEqual(pickLanguage('', ['ca_ES@valencia', 'ca_ES', 'ca@valencia', 'ca', 'C'], ['ca', 'ca@valencia']),
        'ca@valencia');
    assertEqual(pickLanguage('', ['C'], ['pt_BR']), 'en');
    assertEqual(pickLanguage('', ['POSIX'], []), 'en');
    assertEqual(pickLanguage('en', ['pt_BR'], ['pt_BR']), 'en');
    assertEqual(pickLanguage('pt_BR', ['de'], ['pt_BR']), 'pt_BR');
    assertEqual(pickLanguage('xx', ['pt_BR'], ['pt_BR']), 'pt_BR');
});

test('_ and setCatalog', () => {
    try {
        setCatalog(null);
        assertEqual(_('Pause'), 'Pause');
        assertEqual(languageName(null), 'English');
        const c = parsePo(SAMPLE);
        setCatalog(c);
        assertEqual(_('Pause'), 'Pausar');
        assertEqual(_('Unknown'), 'Unknown');
        assertEqual(languageName(c), 'Português (Brasil)');
        assertEqual(languageName(new Map()), 'English');
    } finally {
        setCatalog(null);
    }
});

test('format', () => {
    assertEqual(format('Decoded by {decoder} ({decoder})', {decoder: 'dav1ddec'}), 'Decoded by dav1ddec (dav1ddec)');
    assertEqual(format('{x} stays', {}), '{x} stays');
    assert(format('{a}{b}', {a: '{b}', b: 'B'}) === '{b}B', 'values are not re-expanded');
});

test('parsePo skips plural entries without dropping the file', () => {
    const c = parsePo('msgid "A"\nmsgstr "a"\n\nmsgid "One file"\nmsgid_plural "{n} files"\n' +
        'msgstr[0] "Um arquivo"\nmsgstr[1] "{n} arquivos"\n\nmsgid "B"\nmsgstr "b"\n');
    assertEqual(c.get('A'), 'a');
    assertEqual(c.get('B'), 'b');
    assertEqual(c.has('One file'), false);
});
