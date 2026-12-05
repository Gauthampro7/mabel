/**
 * Translations read from gettext .po files. GJS's gettext follows the locale of the whole process, and the
 * extension lives inside gnome-shell (the preferences share a process with other extensions), so a per-extension
 * language can only be had by looking the strings up ourselves.
 */

/** msgid → msgstr; entries with a context are keyed `${msgctxt}\u0004${msgid}`. */
export type Catalog = Map<string, string>;

const CONTEXT_GLUE = '\u0004';
const LANGUAGE_NAME_KEY = `language-name${CONTEXT_GLUE}English`;

function unquote(s: string, lineNo: number): string {
    const m = /^"((?:[^"\\]|\\.)*)"$/.exec(s.trim());
    if (!m)
        throw new Error(`po line ${lineNo}: bad string ${s}`);
    return m[1].replace(/\\(.)/g, (_m, c: string) => {
        switch (c) {
        case 'n': return '\n';
        case 't': return '\t';
        case 'r': return '\r';
        default: return c;
        }
    });
}

/** Parses .po text; throws on malformed input. Untranslated and fuzzy entries are left out. */
export function parsePo(text: string): Catalog {
    const catalog: Catalog = new Map();
    let ctx: string | null = null;
    let id: string | null = null;
    let str: string | null = null;
    let fuzzy = false;
    // Plural entries (msgid_plural / msgstr[n]) are skipped: Mabel has no plural strings, and one copied from
    // another project must not drop the whole file.
    let plural = false;
    let field: 'ctx' | 'id' | 'str' | 'skip' | null = null;

    const flush = (): void => {
        if (id !== null && str === null && !plural)
            throw new Error(`po: msgid "${id}" has no msgstr`);
        if (id !== null && id !== '' && str !== null && str !== '' && !fuzzy && !plural)
            catalog.set(ctx === null ? id : `${ctx}${CONTEXT_GLUE}${id}`, str);
        ctx = id = str = null;
        fuzzy = false;
        plural = false;
        field = null;
    };

    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].replace(/\r$/, '').trim();
        const lineNo = i + 1;
        if (line === '') {
            if (id !== null || ctx !== null)
                flush();
            continue;
        }
        if (line.startsWith('#')) {
            if (str !== null || plural)
                flush();
            if (line.startsWith('#,') && line.slice(2).split(',').some(f => f.trim() === 'fuzzy'))
                fuzzy = true;
            continue;
        }
        const pl = /^(msgid_plural|msgstr\[\d+\])\s+(.*)$/.exec(line);
        if (pl) {
            unquote(pl[2], lineNo);
            if (id === null)
                throw new Error(`po line ${lineNo}: ${pl[1]} without msgid`);
            plural = true;
            field = 'skip';
            continue;
        }
        const kw = /^(msgctxt|msgid|msgstr)\s+(.*)$/.exec(line);
        if (kw) {
            const value = unquote(kw[2], lineNo);
            if (kw[1] === 'msgctxt') {
                if (id !== null)
                    flush();
                ctx = value;
                field = 'ctx';
            } else if (kw[1] === 'msgid') {
                if (str !== null || plural)
                    flush();
                if (id !== null)
                    throw new Error(`po line ${lineNo}: msgid without msgstr`);
                id = value;
                field = 'id';
            } else {
                if (id === null || str !== null)
                    throw new Error(`po line ${lineNo}: msgstr without msgid`);
                str = value;
                field = 'str';
            }
            continue;
        }
        if (line.startsWith('"')) {
            const value = unquote(line, lineNo);
            if (field === 'ctx')
                ctx += value;
            else if (field === 'id')
                id += value;
            else if (field === 'str')
                str += value;
            else if (field === 'skip')
                continue;
            else
                throw new Error(`po line ${lineNo}: string outside an entry`);
            continue;
        }
        throw new Error(`po line ${lineNo}: unexpected ${line}`);
    }
    if (id !== null || ctx !== null)
        flush();
    return catalog;
}

/**
 * The language to use: 'en' (the source strings) or a code in `available`. `pref` is the user's choice ('' = follow
 * the system); a choice with no translation falls back to the system names (GLib.get_language_names() order).
 */
export function pickLanguage(pref: string, systemNames: readonly string[], available: readonly string[]): string {
    if (pref === 'en')
        return 'en';
    if (pref !== '' && available.includes(pref))
        return pref;
    for (const name of systemNames) {
        const at = name.indexOf('@');
        const modifier = at >= 0 ? name.slice(at) : '';
        const base = (at >= 0 ? name.slice(0, at) : name).split('.')[0];
        if (base === 'C' || base === 'POSIX' || base === '')
            continue;
        if (base === 'en' || base.startsWith('en_'))
            return 'en';
        for (const code of [base + modifier, base]) {
            if (available.includes(code))
                return code;
        }
    }
    return 'en';
}

let current: Catalog | null = null;

/** Sets the catalog `_()` reads (null = English source strings). One per process. */
export function setCatalog(catalog: Catalog | null): void {
    current = catalog;
}

/** Translates a source string (an English literal, so the extractor can find it). */
export function _(msgid: string): string {
    return current?.get(msgid) ?? msgid;
}

/** The language's own name for itself, as its translator wrote it. */
export function languageName(catalog: Catalog | null): string {
    return catalog?.get(LANGUAGE_NAME_KEY) ?? 'English';
}

/** Replaces each `{name}` with vars[name]; unknown names are left as they are. */
export function format(s: string, vars: Record<string, string>): string {
    return s.replace(/\{(\w+)\}/g, (m, name: string) => (Object.hasOwn(vars, name) ? vars[name] : m));
}
