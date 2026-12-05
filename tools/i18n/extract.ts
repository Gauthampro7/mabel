/** Builds the gettext template (po/mabel.pot) from the `_('…')` calls in the sources. Pure; see main.ts. */

export interface SourceFile {
    path: string;
    text: string;
}

const IDENT = /[\w$.]/;

function lineOf(text: string, index: number): number {
    return text.slice(0, index).split('\n').length;
}

/** Reads a single-quoted literal starting at text[i] === "'"; returns its value and the index after it. */
function readLiteral(text: string, i: number): [string, number] | null {
    let value = '';
    for (let j = i + 1; j < text.length; j++) {
        const c = text[j];
        if (c === '\\') {
            const n = text[++j];
            value += n === 'n' ? '\n' : n === 't' ? '\t' : n;
        } else if (c === "'") {
            return [value, j + 1];
        } else if (c === '\n') {
            return null;
        } else {
            value += c;
        }
    }
    return null;
}

function skipSpace(text: string, i: number): number {
    while (i < text.length && /\s/.test(text[i]))
        i++;
    return i;
}

/**
 * The msgids of every `_('…')` call, in first-occurrence order over the files sorted by path. The argument must be
 * one single-quoted literal or literals joined by `+`; anything else throws, naming path:line.
 */
export function extractMessages(files: readonly SourceFile[]): string[] {
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
        const {text} = file;
        for (let at = text.indexOf('_('); at >= 0; at = text.indexOf('_(', at + 2)) {
            if (at > 0 && IDENT.test(text[at - 1]))
                continue;
            if (/function\s*$/.test(text.slice(Math.max(0, at - 20), at)))
                continue;
            let i = skipSpace(text, at + 2);
            if (text[i] === ')')
                continue; // `_()` in prose or docs
            const fail = (): never => {
                throw new Error(`${file.path}:${lineOf(text, at)}: _() needs a single-quoted string literal`);
            };
            let value = '';
            for (;;) {
                if (text[i] !== "'")
                    fail();
                const lit = readLiteral(text, i) ?? fail();
                value += lit[0];
                i = skipSpace(text, lit[1]);
                if (text[i] === '+') {
                    i = skipSpace(text, i + 1);
                    continue;
                }
                if (text[i] !== ')')
                    fail();
                break;
            }
            if (!seen.has(value)) {
                seen.add(value);
                ids.push(value);
            }
        }
    }
    return ids;
}

function quote(s: string): string {
    return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\t/g, '\\t')}"`;
}

/** The .pot text: a fixed header (no dates, so it is reproducible), the language-name entry, then the msgids. */
export function renderPot(msgids: readonly string[]): string {
    const out = [
        '# Translation template for Mabel. Copy it to <language code>.po (e.g. de.po, pt_BR.po) and translate.',
        '# This file is distributed under the same license as Mabel (GPL-2.0-or-later).',
        'msgid ""',
        'msgstr ""',
        '"Project-Id-Version: mabel\\n"',
        '"Language: \\n"',
        '"MIME-Version: 1.0\\n"',
        '"Content-Type: text/plain; charset=UTF-8\\n"',
        '"Content-Transfer-Encoding: 8bit\\n"',
        '',
        '#. Translators: the name of your language, in your language (e.g. "Deutsch").',
        'msgctxt "language-name"',
        'msgid "English"',
        'msgstr ""',
        '',
    ];
    for (const id of msgids)
        out.push(`msgid ${quote(id)}`, 'msgstr ""', '');
    return out.join('\n');
}

/** The sorted, unique `{name}` placeholders of a string. */
export function placeholders(s: string): string[] {
    return [...new Set([...s.matchAll(/\{(\w+)\}/g)].map(m => m[1]))].sort();
}
