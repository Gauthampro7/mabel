/** Builds the text a user pastes into a bug report: Mabel's journal entries, with personal details removed. */

/** Keeps a report readable in an issue; the newest entries are the ones that explain a recent bug. */
export const MAX_ENTRIES = 500;

export interface LogEntry {
    usec: number;
    source: string;
    message: string;
}

export interface RedactContext {
    home: string;
    user: string;
    host: string;
    /** Local path of the configured video ('' when none): removed exactly, whatever its extension. */
    video: string;
}

export interface ReportHeader {
    mabel: string;
    shell: string;
    os: string;
    session: string;
}

// '[mabel' covers the extension, renderer and prefs prefixes; the UUID catches the Shell's stack traces.
const MARKERS = ['[mabel', 'mabel@pedroborraz.github.io'];

// The journal stores a non-UTF-8 message as an array of bytes instead of a string.
function messageText(raw: unknown): string | null {
    if (typeof raw === 'string')
        return raw;
    if (Array.isArray(raw) && raw.every(b => typeof b === 'number'))
        return new TextDecoder().decode(new Uint8Array(raw));
    return null;
}

/** Parses `journalctl -o json` output (one object per line) into Mabel's entries, newest MAX_ENTRIES kept. */
export function parseJournal(jsonLines: string): LogEntry[] {
    const entries: LogEntry[] = [];
    for (const line of jsonLines.split('\n')) {
        if (line.trim() === '')
            continue;
        let o: Record<string, unknown>;
        try {
            o = JSON.parse(line) as Record<string, unknown>;
        } catch {
            continue;
        }
        if (o === null || typeof o !== 'object')
            continue;
        const message = messageText(o['MESSAGE']);
        if (message === null || !MARKERS.some(m => message.includes(m)))
            continue;
        const source = o['SYSLOG_IDENTIFIER'] ?? o['_COMM'];
        entries.push({
            usec: Number(o['__REALTIME_TIMESTAMP'] ?? 0) || 0,
            source: typeof source === 'string' ? source : '?',
            message,
        });
    }
    return entries.slice(-MAX_ENTRIES);
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const VIDEO_EXT = '(?:mp4|m4v|mkv|webm|mov|avi|ogv)';

/** Removes what identifies the user: video paths, home, user and host names, and the music player in use. */
export function redact(text: string, ctx: RedactContext): string {
    let out = text;
    if (ctx.video !== '') {
        const base = ctx.video.slice(ctx.video.lastIndexOf('/') + 1);
        // URI form first (encodeURI keeps '/'), then the path, then the bare name that error messages often use.
        for (const form of [`file://${encodeURI(ctx.video)}`, ctx.video, base].filter(f => f !== ''))
            out = out.split(form).join('<video>');
    }
    out = out
        .replace(new RegExp(`file://\\S*\\.${VIDEO_EXT}\\b`, 'gi'), '<video>')
        // GIO quotes paths with typographic quotes; names inside quotes may have spaces and need no leading '/'.
        .replace(new RegExp(`(["'“])[^"'“”\\n]*\\.${VIDEO_EXT}(["'”])`, 'gi'), '$1<video>$2')
        .replace(new RegExp(`/\\S+\\.${VIDEO_EXT}\\b`, 'gi'), '<video>');
    if (ctx.home !== '' && ctx.home !== '/')
        out = out.split(ctx.home).join('~');
    // Lookarounds instead of \b: user and host names may contain '-' or '.', and \b is ASCII-only.
    const word = (s: string): RegExp => new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRe(s)}(?![\\p{L}\\p{N}_])`, 'gu');
    if (ctx.user !== '')
        out = out.replace(word(ctx.user), '<user>');
    if (ctx.host !== '')
        out = out.replace(word(ctx.host), '<host>');
    return out.replace(/org\.mpris\.MediaPlayer2\.[\w.-]+/g, 'org.mpris.MediaPlayer2.<player>');
}

const pad = (n: number, w = 2): string => String(n).padStart(w, '0');

function clock(usec: number): string {
    const d = new Date(Math.floor(usec / 1000));
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/** The report text, header first. Not redacted: the caller redacts the whole text, header included. */
export function formatReport(header: ReportHeader, entries: LogEntry[]): string {
    const lines = [
        `Mabel ${header.mabel}`,
        `GNOME Shell ${header.shell}`,
        `OS ${header.os}`,
        `Session ${header.session}`,
        '',
    ];
    if (entries.length === 0)
        lines.push('(no Mabel log lines in this session)');
    for (const e of entries)
        lines.push(`${clock(e.usec)} ${e.source}: ${e.message.split('\n').join('\n    ')}`);
    return lines.join('\n');
}
