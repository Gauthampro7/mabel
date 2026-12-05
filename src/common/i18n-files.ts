import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {parsePo, pickLanguage, setCatalog, languageName, type Catalog} from './i18n.js';
import {makeLogger} from './log.js';

const log = makeLogger('[mabel]');

export interface LanguageInfo {
    code: string;
    name: string;
}

/** Codes of the <code>.po files in poDir (none when it does not exist). */
function poCodes(poDir: Gio.File): string[] {
    const codes: string[] = [];
    let en: Gio.FileEnumerator;
    try {
        en = poDir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
    } catch {
        return codes;
    }
    let info;
    while ((info = en.next_file(null)) !== null) {
        const name = info.get_name();
        if (name.endsWith('.po'))
            codes.push(name.slice(0, -3));
    }
    en.close(null);
    return codes.sort();
}

/** The parsed <code>.po, or null (logged) when it cannot be read or parsed. */
function loadCatalog(poDir: Gio.File, code: string): Catalog | null {
    try {
        const [, bytes] = poDir.get_child(`${code}.po`).load_contents(null);
        return parsePo(new TextDecoder().decode(bytes));
    } catch (e) {
        log.warn(`translation ${code}.po skipped: ${e instanceof Error ? e.message : String(e)}`);
        return null;
    }
}

/** English plus every translation that parses, sorted by its own name. */
export function listLanguages(poDir: Gio.File): LanguageInfo[] {
    const list: LanguageInfo[] = [{code: 'en', name: 'English'}];
    for (const code of poCodes(poDir)) {
        const catalog = loadCatalog(poDir, code);
        if (catalog !== null)
            list.push({code, name: languageName(catalog)});
    }
    return list.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Makes `_()` use the user's choice (`pref`, '' = system language) or the best system language with a translation;
 * English when nothing fits or the file is broken. Returns the code in use.
 */
export function applyLanguage(poDir: Gio.File, pref: string): string {
    const available = poCodes(poDir);
    let code = pickLanguage(pref, GLib.get_language_names(), available);
    let catalog = code === 'en' ? null : loadCatalog(poDir, code);
    if (code !== 'en' && catalog === null) {
        // A broken file: try the next choice without it before giving up on translations.
        code = pickLanguage(pref, GLib.get_language_names(), available.filter(c => c !== code));
        catalog = code === 'en' ? null : loadCatalog(poDir, code);
        if (catalog === null)
            code = 'en';
    }
    setCatalog(catalog);
    return code;
}
