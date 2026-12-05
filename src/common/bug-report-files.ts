import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {parseJournal, type LogEntry, type RedactContext, type ReportHeader} from './bug-report.js';

// Narrows the read on the journalctl side; parseJournal still filters exactly. Current boot only.
const JOURNALCTL = ['journalctl', '--user', '-b', '-o', 'json', '--no-pager',
    '-g', '\\[mabel|mabel@pedroborraz\\.github\\.io'];

/** Mabel's entries in the user's journal for the current boot. Rejects with stderr's last line on failure. */
export function readMabelEntries(): Promise<LogEntry[]> {
    return new Promise((resolve, reject) => {
        let proc: Gio.Subprocess;
        try {
            proc = Gio.Subprocess.new(JOURNALCTL,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
        } catch (e) {
            reject(e instanceof Error ? e : new Error(String(e)));
            return;
        }
        proc.communicate_utf8_async(null, null, (_p, res) => {
            try {
                const [, stdout, stderr] = proc.communicate_utf8_finish(res);
                // journalctl exits 1 with no output when -g matches nothing; only stderr marks a real failure.
                const err = (stderr ?? '').trim();
                if (!proc.get_successful() && err !== '')
                    throw new Error(err.split('\n').pop());
                resolve(parseJournal(stdout ?? ''));
            } catch (e) {
                reject(e instanceof Error ? e : new Error(String(e)));
            }
        });
    });
}

function prettyName(): string {
    try {
        const [, bytes] = GLib.file_get_contents('/etc/os-release');
        const text = new TextDecoder().decode(bytes);
        const m = /^PRETTY_NAME=(.*)$/m.exec(text);
        if (m)
            return m[1].trim().replace(/^(["'])(.*)\1$/, '$2');
    } catch {
        // Falls through to 'unknown'.
    }
    return 'unknown';
}

export function readHeader(mabelVersion: string, shellVersion: string): ReportHeader {
    return {
        mabel: mabelVersion,
        shell: shellVersion,
        os: prettyName(),
        session: GLib.getenv('XDG_SESSION_TYPE') ?? 'unknown',
    };
}

/** `videoUri` is the configured video ('' when none); a non-local URI has no path to hide. */
export function redactContext(videoUri: string): RedactContext {
    const video = videoUri === '' ? null : Gio.File.new_for_uri(videoUri).get_path();
    return {home: GLib.get_home_dir(), user: GLib.get_user_name(), host: GLib.get_host_name(), video: video ?? ''};
}
