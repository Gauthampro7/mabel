import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {test, assertEqual, assert, tmpDir} from '../harness.js';
import {setCatalog, _} from '../../src/common/i18n.js';
import {listLanguages, applyLanguage} from '../../src/common/i18n-files.js';

function po(name: string, id: string, str: string): string {
    return `msgid ""\nmsgstr ""\n"Content-Type: text/plain; charset=UTF-8\\n"\n\n` +
        `msgctxt "language-name"\nmsgid "English"\nmsgstr "${name}"\n\nmsgid "${id}"\nmsgstr "${str}"\n`;
}

function makeDir(files: Record<string, string>): Gio.File {
    const dir = tmpDir();
    for (const [name, text] of Object.entries(files))
        GLib.file_set_contents(`${dir}/${name}`, text);
    return Gio.File.new_for_path(dir);
}

test('listLanguages', () => {
    const dir = makeDir({
        'pt_BR.po': po('Português (Brasil)', 'Pause', 'Pausar'),
        'de.po': po('Deutsch', 'Pause', 'Pause'),
        'xx.po': 'msgid "broken\nmsgstr "x"',
        'notes.txt': 'ignored',
    });
    assertEqual(JSON.stringify(listLanguages(dir)), JSON.stringify([
        {code: 'de', name: 'Deutsch'}, {code: 'en', name: 'English'}, {code: 'pt_BR', name: 'Português (Brasil)'},
    ]));
    assertEqual(JSON.stringify(listLanguages(Gio.File.new_for_path(`${tmpDir()}/missing`))),
        JSON.stringify([{code: 'en', name: 'English'}]));
});

test('applyLanguage', () => {
    try {
        const dir = makeDir({'pt_BR.po': po('Português (Brasil)', 'Pause', 'Pausar'), 'xx.po': 'garbage'});
        assertEqual(applyLanguage(dir, 'pt_BR'), 'pt_BR');
        assertEqual(_('Pause'), 'Pausar');
        assertEqual(applyLanguage(dir, 'en'), 'en');
        assertEqual(_('Pause'), 'Pause');
        const used = applyLanguage(dir, 'xx');
        assert(used !== 'xx', used);
        assertEqual(applyLanguage(Gio.File.new_for_path(`${tmpDir()}/missing`), ''), 'en');
    } finally {
        setCatalog(null);
    }
});
