import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import type {BackgroundKeeper} from '../core/background.js';
import type {AsciiSettings} from '../common/ascii.js';
import type {FitMode} from '../common/fit-mode.js';
import type {Logger} from '../common/log.js';
import {FRAME_NAME, FRAME_TMP_NAME, SNAPSHOT_EXIT, isOwnFrame, type SpanRegion} from '../common/frames.js';

/** `ascii`: the still frame goes through the ASCII effect with these settings; null = the plain frame. */
export interface FrameRequest { videoUri: string; width: number; height: number; fit: FitMode; ascii: AsciiSettings | null }
/** A frame composed over every monitor (picture-options `spanned`); a region whose video fails shows fallbackUri. */
export interface SpanFrameRequest { canvasW: number; canvasH: number; regions: SpanRegion[]; fallbackUri: string; fit: FitMode;
    ascii: AsciiSettings | null }
const isSpan = (req: FrameRequest | SpanFrameRequest): req is SpanFrameRequest => 'regions' in req;

/** The helper's argv after `gjs -m <helperMain>`. */
export function helperArgs(req: FrameRequest | SpanFrameRequest, outDir: string): string[] {
    const ascii = req.ascii
        ? ['--ascii', `${req.ascii.cellPx},${req.ascii.glow},${req.ascii.darkCharacters ? 1 : 0}`] : [];
    if (!isSpan(req)) {
        return ['--uri', req.videoUri, '--width', String(req.width), '--height', String(req.height), '--fit', req.fit,
            ...ascii, '--out-dir', outDir];
    }
    return ['--canvas', `${req.canvasW}x${req.canvasH}`,
        ...req.regions.flatMap(r => ['--region', `${r.x},${r.y},${r.w},${r.h}`, r.uri]),
        '--fallback', req.fallbackUri, '--fit', req.fit, ...ascii, '--out-dir', outDir];
}
export type FrameResult = {ok: true; path: string} | {ok: false; code: number; message: string};
export interface FrameRunner {
    /** Starts one extraction; `done` is never called after the returned cancel function runs. */
    run(req: FrameRequest | SpanFrameRequest, done: (r: FrameResult) => void): () => void;
}

/** Gio.Subprocess running `gjs -m <helperMain> …`; kills it after timeoutMs (result code 4, message 'timeout'). */
export function gjsFrameRunner(helperMain: string, outDir: string, timeoutMs = 30_000): FrameRunner {
    return {
        run(req, done) {
            let finished = false;
            let timer = 0;
            const finish = (r: FrameResult): void => {
                if (finished)
                    return;
                finished = true;
                if (timer !== 0) {
                    GLib.source_remove(timer);
                    timer = 0;
                }
                done(r);
            };
            let proc: Gio.Subprocess;
            try {
                proc = Gio.Subprocess.new(['gjs', '-m', helperMain, ...helperArgs(req, outDir)],
                    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
            } catch (e) {
                // Deliver asynchronously so callers never see `done` before run() returns.
                const message = e instanceof Error ? e.message : String(e);
                timer = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                    timer = 0;
                    finish({ok: false, code: SNAPSHOT_EXIT.FAILED, message});
                    return GLib.SOURCE_REMOVE;
                });
                return () => { finished = true; if (timer !== 0) { GLib.source_remove(timer); timer = 0; } };
            }
            timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
                timer = 0;
                proc.force_exit();
                finish({ok: false, code: SNAPSHOT_EXIT.FAILED, message: 'timeout'});
                return GLib.SOURCE_REMOVE;
            });
            proc.communicate_utf8_async(null, null, (_p, res) => {
                if (finished)
                    return;
                try {
                    const [, stdout, stderr] = proc.communicate_utf8_finish(res);
                    if (proc.get_if_exited() && proc.get_exit_status() === SNAPSHOT_EXIT.OK) {
                        finish({ok: true, path: (stdout ?? '').trim()});
                    } else {
                        const code = proc.get_if_exited() ? proc.get_exit_status() : SNAPSHOT_EXIT.FAILED;
                        finish({ok: false, code, message: (stderr ?? '').trim() || `exit ${code}`});
                    }
                } catch (e) {
                    finish({ok: false, code: SNAPSHOT_EXIT.FAILED, message: e instanceof Error ? e.message : String(e)});
                }
            });
            return () => {
                if (finished)
                    return;
                finished = true;
                if (timer !== 0) {
                    GLib.source_remove(timer);
                    timer = 0;
                }
                proc.force_exit();
            };
        },
    };
}

/**
 * The helper inherits the Shell's environment, so GLib debug/info lines (G_MESSAGES_DEBUG) can land on
 * its stdout before the path: only the last non-empty line is the frame path.
 */
export function lastNonEmptyLine(stdout: string): string {
    const lines = stdout.split('\n').map(l => l.trim()).filter(l => l !== '');
    return lines.length > 0 ? lines[lines.length - 1] : '';
}

/** Deletes every Mabel frame (and orphan temp file) directly in dir except `keep` (a basename); never throws. */
export function pruneFrames(dir: string, keep: string | null, log?: Logger): void {
    let en: Gio.FileEnumerator;
    try {
        en = Gio.File.new_for_path(dir).enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
    } catch {
        return;
    }
    try {
        let info;
        while ((info = en.next_file(null)) !== null) {
            const name = info.get_name();
            if (!(FRAME_NAME.test(name) || FRAME_TMP_NAME.test(name)) || name === keep)
                continue;
            try {
                Gio.File.new_for_path(GLib.build_filenamev([dir, name])).delete(null);
            } catch (e) {
                log?.info(`could not remove ${name}: ${e instanceof Error ? e.message : String(e)}`);
            }
        }
    } catch (e) {
        log?.info(`could not list ${dir}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
        try {
            en.close(null);
        } catch {
            // nothing left to release
        }
    }
}

export class StaticWallpaper {
    private readonly runner: FrameRunner;
    private readonly keeper: BackgroundKeeper;
    private readonly cacheDir: string;
    private readonly log: Logger;
    private cancel: (() => void) | null = null;

    constructor(opts: {runner: FrameRunner; keeper: BackgroundKeeper; cacheDir: string; log: Logger}) {
        this.runner = opts.runner;
        this.keeper = opts.keeper;
        this.cacheDir = opts.cacheDir;
        this.log = opts.log;
    }

    show(req: FrameRequest | SpanFrameRequest): void {
        this.cancelPending();
        const options = isSpan(req) ? 'spanned' : 'zoom';
        let cancel: (() => void) | null = null;
        cancel = this.runner.run(req, r => {
            if (this.cancel === cancel)
                this.cancel = null;
            this.onResult(r, options);
        });
        this.cancel = cancel;
    }

    restore(): void {
        this.cancelPending();
        this.keeper.restore();
        pruneFrames(this.cacheDir, null, this.log);
    }

    /** Frames stay on disk: the lock screen shows them. */
    detach(): void {
        this.cancelPending();
        this.keeper.detach();
    }

    private cancelPending(): void {
        this.cancel?.();
        this.cancel = null;
    }

    private onResult(r: FrameResult, options: 'zoom' | 'spanned'): void {
        try {
            if (r.ok)
                this.applyFrame(r.path, options);
            else
                this.fail(r);
        } catch (e) {
            this.log.error(`static wallpaper failed: ${e instanceof Error ? e.message : String(e)}`);
            try {
                this.keeper.restore();
            } catch (e2) {
                this.log.error(`restore after failure also failed: ${e2 instanceof Error ? e2.message : String(e2)}`);
            }
        }
    }

    private applyFrame(output: string, options: 'zoom' | 'spanned'): void {
        const path = lastNonEmptyLine(output);
        const uri = path === '' ? '' : Gio.File.new_for_path(path).get_uri();
        if (uri === '' || !isOwnFrame(uri, this.cacheDir) || !this.keeper.apply(uri, options)) {
            this.log.warn(`invalid helper result (not a Mabel frame): ${JSON.stringify(path)}`);
            this.keeper.restore();
            return;
        }
        pruneFrames(this.cacheDir, GLib.path_get_basename(path), this.log);
    }

    private fail(r: {code: number; message: string}): void {
        if (r.code === SNAPSHOT_EXIT.MISSING_SINK)
            this.log.error('instale gstreamer1-plugin-gtk4 (gst-plugins-rs)');
        else
            this.log.warn(r.message);
        this.keeper.restore();
    }
}
