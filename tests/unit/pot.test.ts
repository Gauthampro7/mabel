import Gio from 'gi://Gio';
import {test, assert, assertEqual, assertThrows} from '../harness.js';
import {parsePo} from '../../src/common/i18n.js';
import {extractMessages, renderPot, placeholders} from '../../tools/i18n/extract.js';
import {readSources} from '../../tools/i18n/sources.js';

// Compiled location: build/test/tests/unit/pot.test.js → the repository root is four levels up.
const repo = Gio.File.new_for_uri(import.meta.url).get_parent()!.get_parent()!.get_parent()!.get_parent()!.get_parent()!;

function readText(f: Gio.File): string {
    const [, bytes] = f.load_contents(null);
    return new TextDecoder().decode(bytes);
}

test('extract finds _() literals', () => {
    const ids = extractMessages([
        {path: 'src/a.ts', text: "x(_('Pause')); y(_('It\\'s ' +\n  'ok'))"},
        {path: 'src/b.ts', text: "z(_('Pause'), _('B\\\\s'))"},
    ]);
    assertEqual(JSON.stringify(ids), JSON.stringify(['Pause', "It's ok", 'B\\s']));
});

test('extract rejects dynamic _()', () => {
    assertThrows(() => extractMessages([{path: 'src/a.ts', text: '_(`x`)'}]));
    assertThrows(() => extractMessages([{path: 'src/a.ts', text: 'ok\n_(name)'}]));
    assertThrows(() => extractMessages([{path: 'src/a.ts', text: '_("double")'}]));
    try {
        extractMessages([{path: 'src/a.ts', text: 'ok\n_(name)'}]);
    } catch (e) {
        assert(String(e).includes('src/a.ts:2'), String(e));
    }
    assertEqual(extractMessages([{path: 'src/a.ts', text: "foo_('x'); a._('y'); import {_} from 'z';"}]).length, 0);
});

test('renderPot round-trips', () => {
    const pot = renderPot(['A "q"', 'B\nC']);
    assert(!pot.includes('POT-Creation-Date'), pot);
    const filled = pot.replace('msgid "A \\"q\\""\nmsgstr ""', 'msgid "A \\"q\\""\nmsgstr "a"')
        .replace('msgid "B\\nC"\nmsgstr ""', 'msgid "B\\nC"\nmsgstr "b"');
    const c = parsePo(filled);
    assertEqual(c.get('A "q"'), 'a');
    assertEqual(c.get('B\nC'), 'b');
    assert(pot.includes('msgctxt "language-name"\nmsgid "English"'), pot);
});

test('placeholders', () => {
    assertEqual(JSON.stringify(placeholders('{b} and {a} and {b}')), JSON.stringify(['a', 'b']));
});

test('po/mabel.pot is up to date', () => {
    const expected = renderPot(extractMessages(readSources(repo.get_child('src'), 'src')));
    assertEqual(readText(repo.get_child('po').get_child('mabel.pot')), expected, 'po/mabel.pot is stale: run tools/update-po.sh');
});

test('every po parses and keeps placeholders', () => {
    const dir = repo.get_child('po');
    const en = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
    let info;
    while ((info = en.next_file(null)) !== null) {
        const name = info.get_name();
        if (!name.endsWith('.po'))
            continue;
        const catalog = parsePo(readText(dir.get_child(name)));
        assert(catalog.has('language-name\u0004English'), `${name}: missing the language-name entry`);
        for (const [key, str] of catalog) {
            const id = key.split('\u0004').pop()!;
            assertEqual(placeholders(str).join(','), placeholders(id).join(','), `${name}: placeholders of "${id}"`);
            // Adwaita rows read titles as Pango markup (a bare & blanks the row) while plain labels would show
            // "&amp;" as is: no & or < at all.
            assert(!/[&<]/.test(str), `${name}: "${str}" contains & or < (write "and" instead)`);
        }
    }
    en.close(null);
});
