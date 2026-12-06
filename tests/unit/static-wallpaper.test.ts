import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gst from 'gi://Gst?version=1.0';
import GdkPixbuf from 'gi://GdkPixbuf?version=2.0';
import {test, assert, assertEqual, tmpDir, waitFor} from '../harness.js';
import {BackgroundKeeper} from '../../src/core/background.js';
import {isOwnFrame} from '../../src/common/frames.js';
import type {Logger} from '../../src/common/log.js';
import {gjsFrameRunner, helperArgs, pruneFrames, StaticWallpaper} from '../../src/wallpaper/static-wallpaper.js';
import type {FrameRequest, FrameResult, FrameRunner, SpanFrameRequest} from '../../src/wallpaper/static-wallpaper.js';
import {FakeBackgroundSettings, FakeSavedBackgroundStore} from '../fixtures/background-fakes.js';

const U = 'file:///home/u/a.jpg';
const frameName = 'frame-0123456789abcdef.png';
const REQ: FrameRequest = {videoUri: 'file:///v.webm', width: 32, height: 32, fit: 'fill', ascii: null};

class FakeRunner implements FrameRunner {
    readonly pending: ((r: FrameResult) => void)[] = [];
    cancels = 0;
    readonly requests: Array<FrameRequest | SpanFrameRequest> = [];
    run(req: FrameRequest | SpanFrameRequest, done: (r: FrameResult) => void): () => void {
        this.requests.push(req);
        let cancelled = false;
        this.pending.push(r => { if (!cancelled) done(r); });
        return () => { cancelled = true; this.cancels++; };
    }
}

function recordingLog(): Logger & {lines: string[]} {
    const lines: string[] = [];
    return {
        lines,
        info: m => lines.push(`info ${m}`),
        warn: m => lines.push(`warn ${m}`),
        error: m => lines.push(`error ${m}`),
    };
}

function touch(dir: string, name: string): string {
    const p = GLib.build_filenamev([dir, name]);
    GLib.file_set_contents(p, 'x');
    return p;
}

function setup(initialFn: (dir: string) => Record<string, string> = () => ({'picture-uri': U}), saved: Record<string, string> | null = null) {
    const dir = tmpDir();
    const s = new FakeBackgroundSettings(initialFn(dir));
    const store = new FakeSavedBackgroundStore(saved);
    const keeper = new BackgroundKeeper(s, store, u => isOwnFrame(u, dir));
    const runner = new FakeRunner();
    const log = recordingLog();
    const wp = new StaticWallpaper({runner, keeper, cacheDir: dir, log});
    return {dir, s, store, runner, wp, log};
}

function exists(p: string): boolean {
    return GLib.file_test(p, GLib.FileTest.EXISTS);
}


test('show applies the frame and prunes older frames', () => {
    const {dir, s, runner, wp} = setup();
    const old = touch(dir, 'frame-aaaaaaaaaaaaaaaa.png');
    const other = touch(dir, 'outro.png');
    const frame = touch(dir, frameName);
    wp.show(REQ);
    runner.pending[0]({ok: true, path: frame});
    assertEqual(s.userValue('picture-uri'), Gio.File.new_for_path(frame).get_uri());
    assert(!exists(old), 'old frame removed');
    assert(exists(other), 'unrelated file kept');
    assert(exists(frame), 'new frame kept');
});

test('a failed show restores the user wallpaper', () => {
    const {s, runner, wp} = setup(dir => ({'picture-uri': `file://${dir}/${frameName}`}), {'picture-uri': U});
    wp.show(REQ);
    runner.pending[0]({ok: false, code: 4, message: 'boom'});
    assertEqual(s.userValue('picture-uri'), U);
});

test('failure logs: code 3 is an error with the install hint, others a warning', () => {
    const {runner, wp, log} = setup();
    wp.show(REQ);
    runner.pending[0]({ok: false, code: 3, message: 'no sink'});
    wp.show(REQ);
    runner.pending[1]({ok: false, code: 4, message: 'boom'});
    assert(log.lines[0].startsWith('error ') && log.lines[0].includes('instale gstreamer1-plugin-gtk4 (gst-plugins-rs)'), log.lines[0]);
    assertEqual(log.lines[1], 'warn boom');
});

test('restore cancels a pending run and nothing is applied later', () => {
    const {dir, s, runner, wp} = setup();
    wp.show(REQ);
    wp.restore();
    assertEqual(runner.cancels, 1);
    runner.pending[0]({ok: true, path: touch(dir, frameName)});
    assertEqual(s.writes, []);
});

test('show while one is pending cancels the first', () => {
    const {dir, s, runner, wp} = setup();
    wp.show(REQ);
    wp.show(REQ);
    assertEqual(runner.cancels, 1);
    runner.pending[0]({ok: true, path: touch(dir, 'frame-1111111111111111.png')});
    assertEqual(s.writes, []);
    const second = touch(dir, frameName);
    runner.pending[1]({ok: true, path: second});
    assertEqual(s.userValue('picture-uri'), Gio.File.new_for_path(second).get_uri());
});

test('restore puts the user wallpaper back and prunes all frames', () => {
    const {dir, s, runner, wp} = setup();
    wp.show(REQ);
    const frame = touch(dir, frameName);
    runner.pending[0]({ok: true, path: frame});
    wp.restore();
    assertEqual(s.userValue('picture-uri'), U);
    assert(!exists(frame), 'frame removed');
});

test('detach keeps the frames on disk and the frame in settings', () => {
    const {dir, s, runner, wp} = setup();
    wp.show(REQ);
    const frame = touch(dir, frameName);
    runner.pending[0]({ok: true, path: frame});
    wp.detach();
    assert(exists(frame), 'frame kept');
    assertEqual(s.watcherCount, 0);
    assertEqual(s.userValue('picture-uri'), Gio.File.new_for_path(frame).get_uri());
});

test('show takes the last line of the helper output as the frame path (GLib debug noise before it)', () => {
    const {dir, s, runner, wp} = setup();
    const frame = touch(dir, frameName);
    wp.show(REQ);
    runner.pending[0]({ok: true, path: `(gjs:42): GLib-GIO-DEBUG: junk\n\n${frame}\n`});
    assertEqual(s.userValue('picture-uri'), Gio.File.new_for_path(frame).get_uri());
});

test('an empty or non-frame helper result is a failure that restores the user wallpaper', () => {
    for (const path of ['', '\n', '(gjs:42): GLib-GIO-DEBUG: junk', '/usr/share/backgrounds/x.png']) {
        const {s, store, runner, wp, log} = setup(dir => ({'picture-uri': `file://${dir}/${frameName}`}), {'picture-uri': U});
        wp.show(REQ);
        runner.pending[0]({ok: true, path});
        assertEqual(s.userValue('picture-uri'), U);
        assertEqual(store.load(), null);
        assert(log.lines.some(l => l.startsWith('warn ')), `warn logged for ${JSON.stringify(path)}`);
    }
});

test('a throwing apply is logged as an error and does not escape', () => {
    const {dir, s, runner, wp, log} = setup();
    s.set = () => { throw new Error('dconf down'); };
    const frame = touch(dir, frameName);
    wp.show(REQ);
    runner.pending[0]({ok: true, path: frame});
    assert(log.lines.some(l => l.startsWith('error ') && l.includes('dconf down')), log.lines.join('|'));
});

test('restore resets a dangling own-frame key when there is no saved state, then prunes', () => {
    const {dir, s, wp} = setup(d => ({'picture-uri': `file://${d}/${frameName}`}));
    const frame = touch(dir, frameName);
    wp.restore();
    assertEqual(s.userValue('picture-uri'), null);
    assert(!exists(frame), 'frame removed');
});

test('pruneFrames removes orphan temp files but keeps unrelated dotfiles', () => {
    const dir = tmpDir();
    const tmp = touch(dir, '.frame-0123456789abcdef.png.tmp');
    const other = touch(dir, '.frame-notmine.tmp');
    pruneFrames(dir, null);
    assert(!exists(tmp), 'orphan tmp removed');
    assert(exists(other), 'unrelated file kept');
});

test('pruneFrames only touches names matching the frame pattern', () => {
    const dir = tmpDir();
    const odd = touch(dir, 'frame-zzz.png');
    const frame = touch(dir, frameName);
    pruneFrames(dir, null);
    assert(exists(odd), 'non-matching name kept');
    assert(!exists(frame), 'frame removed');
});

test('pruneFrames ignores a missing directory', () => {
    pruneFrames('/nonexistent/mabel-dir', null);
});

// ---- real runner ----

const helperPath = Gio.File.new_for_uri(import.meta.url).get_parent()!.get_parent()!.get_parent()!
    .get_child('src').get_child('renderer').get_child('snapshot.js').get_path()!;

Gst.init([]);

function makeClip(): string {
    const dir = GLib.build_filenamev([tmpDir(), 'vídeos de teste']);
    GLib.mkdir_with_parents(dir, 0o755);
    const path = GLib.build_filenamev([dir, 'clip.webm']);
    const gen = Gst.parse_launch(
        'concat name=c ! videoconvert ! vp8enc ! webmmux ! ' +
        `filesink location="${path}" ` +
        'videotestsrc num-buffers=10 pattern=black ! video/x-raw,width=64,height=48,framerate=30/1 ! c. ' +
        'videotestsrc num-buffers=20 pattern=white ! video/x-raw,width=64,height=48,framerate=30/1 ! c.') as Gst.Pipeline;
    const bus = gen.get_bus()!;
    gen.set_state(Gst.State.PLAYING);
    const msg = bus.timed_pop_filtered(15_000_000_000, Gst.MessageType.EOS | Gst.MessageType.ERROR);
    gen.set_state(Gst.State.NULL);
    if (!msg || msg.type !== Gst.MessageType.EOS)
        throw new Error('failed to generate test clip');
    return path;
}

const clipUri = Gio.File.new_for_path(makeClip()).get_uri();

function helperProcessAlive(outDir: string): boolean {
    const en = Gio.File.new_for_path('/proc').enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
    try {
        let info;
        while ((info = en.next_file(null)) !== null) {
            if (!/^\d+$/.test(info.get_name()))
                continue;
            try {
                const [ok, bytes] = GLib.file_get_contents(`/proc/${info.get_name()}/cmdline`);
                if (!ok)
                    continue;
                const argv = new TextDecoder().decode(bytes).split('\0');
                if (argv.some(a => a.endsWith('snapshot.js')) && argv.includes(outDir))
                    return true;
            } catch {
                // the process exited meanwhile
            }
        }
        return false;
    } finally {
        en.close(null);
    }
}

test('real runner produces a frame', async () => {
    const outDir = tmpDir();
    let result: FrameResult | null = null;
    gjsFrameRunner(helperPath, outDir).run({videoUri: clipUri, width: 32, height: 32, fit: 'fill', ascii: null}, r => { result = r; });
    await waitFor(() => result !== null, 20_000);
    const r = result as FrameResult | null;
    assert(r !== null && r.ok, `result: ${JSON.stringify(r)}`);
    if (r !== null && r.ok) {
        assertEqual(GLib.path_get_dirname(r.path), outDir);
        assert(exists(r.path), 'frame exists');
    }
});

test('real runner cancel leaves no process', async () => {
    const outDir = tmpDir();
    // A FIFO nobody writes to keeps the helper blocked, so only the kill can end it within the wait.
    const fifo = GLib.build_filenamev([tmpDir(), 'blocked.webm']);
    Gio.Subprocess.new(['mkfifo', fifo], Gio.SubprocessFlags.NONE).wait_check(null);
    let called = false;
    // The short timeout is a backstop: the runner kills the helper itself if the test throws early.
    const cancel = gjsFrameRunner(helperPath, outDir, 10_000).run(
        {videoUri: Gio.File.new_for_path(fifo).get_uri(), width: 32, height: 32, fit: 'fill', ascii: null}, () => { called = true; });
    try {
        await waitFor(() => helperProcessAlive(outDir), 3000);
    } finally {
        cancel();
    }
    await waitFor(() => !helperProcessAlive(outDir), 3000);
    assert(!called, 'done must not be called after cancel');
});

test('real runner times out', async () => {
    let result: FrameResult | null = null;
    gjsFrameRunner(helperPath, tmpDir(), 1).run({videoUri: clipUri, width: 32, height: 32, fit: 'fill', ascii: null}, r => { result = r; });
    await waitFor(() => result !== null, 5000);
    const r = result as FrameResult | null;
    assert(r !== null && !r.ok && r.code === 4 && r.message === 'timeout', JSON.stringify(r));
});

test('show hands the fit mode to the runner and a new fit for the same video is a new request', () => {
    const {runner, wp} = setup();
    wp.show(REQ);
    wp.show({...REQ, fit: 'fit'});
    assertEqual(runner.requests.map(r => r.fit), ['fill', 'fit']);
    assertEqual(runner.cancels, 1);
});

test('real runner passes --fit to the helper', async () => {
    let result: FrameResult | null = null;
    gjsFrameRunner(helperPath, tmpDir()).run({videoUri: clipUri, width: 100, height: 30, fit: 'stretch', ascii: null}, r => { result = r; });
    await waitFor(() => result !== null, 20_000);
    const r = result as FrameResult | null;
    assert(r !== null && r.ok, `result: ${JSON.stringify(r)}`);
    if (r !== null && r.ok) {
        const pb = GdkPixbuf.Pixbuf.new_from_file(r.path);
        assertEqual([pb.get_width(), pb.get_height()], [100, 30]);
    }
});

const SPAN: SpanFrameRequest = {canvasW: 64, canvasH: 32, fit: 'fill', fallbackUri: 'file:///v.webm', ascii: null,
    regions: [{x: 0, y: 0, w: 32, h: 32, uri: 'file:///v.webm'}, {x: 32, y: 0, w: 32, h: 32, uri: 'file:///w.webm'}]};

test('a span request applies its frame with picture-options spanned; a single one goes back to zoom', () => {
    const {dir, s, runner, wp} = setup();
    const frame = touch(dir, frameName);
    wp.show(SPAN);
    runner.pending[0]({ok: true, path: frame});
    assertEqual([s.userValue('picture-uri'), s.userValue('picture-options')], [Gio.File.new_for_path(frame).get_uri(), 'spanned']);
    wp.show(REQ);
    runner.pending[1]({ok: true, path: frame});
    assertEqual(s.userValue('picture-options'), 'zoom');
});

test('real runner composes a span', async () => {
    let result: FrameResult | null = null;
    gjsFrameRunner(helperPath, tmpDir()).run({...SPAN, fallbackUri: clipUri,
        regions: SPAN.regions.map(r => ({...r, uri: clipUri}))}, r => { result = r; });
    await waitFor(() => result !== null, 20_000);
    const r = result as FrameResult | null;
    assert(r !== null && r.ok, `result: ${JSON.stringify(r)}`);
    if (r !== null && r.ok) {
        const pb = GdkPixbuf.Pixbuf.new_from_file(r.path);
        assertEqual([pb.get_width(), pb.get_height()], [64, 32]);
    }
});

const ASCII = {cellPx: 12, glow: 40, darkCharacters: false};

test('helperArgs passes --ascii for a single frame and for a span', () => {
    const single = helperArgs({...REQ, ascii: ASCII}, '/out');
    assertEqual(single.slice(single.indexOf('--ascii'), single.indexOf('--ascii') + 2), ['--ascii', '12,40,0']);
    const span = helperArgs({...SPAN, ascii: {...ASCII, darkCharacters: true}}, '/out');
    assertEqual(span.slice(span.indexOf('--ascii'), span.indexOf('--ascii') + 2), ['--ascii', '12,40,1']);
});

test('no --ascii when ascii is null', () => {
    assert(!helperArgs(REQ, '/out').includes('--ascii'));
    assert(!helperArgs(SPAN, '/out').includes('--ascii'));
});
