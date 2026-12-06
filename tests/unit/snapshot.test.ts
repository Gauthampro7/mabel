import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gst from 'gi://Gst?version=1.0';
import GdkPixbuf from 'gi://GdkPixbuf?version=2.0';
import {test, assert, assertEqual, tmpDir} from '../harness.js';
import {frameFileName} from '../../src/common/frames.js';
import {composeOnCanvas} from '../../src/renderer/frame-canvas.js';
import {glAvailable} from '../fixtures/gl.js';

// Compiled location: build/test/tests/unit/snapshot.test.js; the helper is build/test/src/renderer/snapshot.js.
const helperPath = Gio.File.new_for_uri(import.meta.url).get_parent()!.get_parent()!.get_parent()!
    .get_child('src').get_child('renderer').get_child('snapshot.js').get_path()!;

Gst.init([]);

function makeClip(pattern2 = 'white'): string {
    const dir = GLib.build_filenamev([tmpDir(), 'vídeos de teste']);
    GLib.mkdir_with_parents(dir, 0o755);
    const path = GLib.build_filenamev([dir, 'clip.webm']);
    const gen = Gst.parse_launch(
        'concat name=c ! videoconvert ! vp8enc ! webmmux ! ' +
        `filesink location="${path}" ` +
        'videotestsrc num-buffers=10 pattern=black ! video/x-raw,width=64,height=48,framerate=30/1 ! c. ' +
        `videotestsrc num-buffers=20 pattern=${pattern2} ! video/x-raw,width=64,height=48,framerate=30/1 ! c.`) as Gst.Pipeline;
    const bus = gen.get_bus()!;
    gen.set_state(Gst.State.PLAYING);
    const msg = bus.timed_pop_filtered(15_000_000_000, Gst.MessageType.EOS | Gst.MessageType.ERROR);
    gen.set_state(Gst.State.NULL);
    if (!msg || msg.type !== Gst.MessageType.EOS)
        throw new Error('failed to generate test clip');
    return path;
}

interface Result {status: number; stdout: string; stderr: string}

function runHelper(args: string[], env: Record<string, string> = {}): Result {
    const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE});
    for (const [k, v] of Object.entries(env))
        launcher.setenv(k, v, true);
    const proc = launcher.spawnv(['gjs', '-m', helperPath, ...args]);
    const [, stdout, stderr] = proc.communicate_utf8(null, null);
    return {status: proc.get_exit_status(), stdout: stdout ?? '', stderr: stderr ?? ''};
}

const clip = makeClip();
const clipUri = Gio.File.new_for_path(clip).get_uri();
const outDir = tmpDir();
const baseArgs = (uri: string): string[] => ['--uri', uri, '--width', '32', '--height', '32', '--fit', 'fill', '--out-dir', outDir];

function mtimeOf(path: string): number {
    return Gio.File.new_for_path(path).query_info('time::modified-usec,time::modified',
        Gio.FileQueryInfoFlags.NONE, null).get_attribute_uint64('time::modified') * 1_000_000 +
        Gio.File.new_for_path(path).query_info('time::modified-usec',
            Gio.FileQueryInfoFlags.NONE, null).get_attribute_uint32('time::modified-usec');
}

test('writes the middle frame as a cover-sized png', () => {
    const r = runHelper(baseArgs(clipUri));
    assertEqual(r.status, 0, `exit (stderr: ${r.stderr})`);
    const path = r.stdout.trim();
    assert(!path.includes('\n'), 'one line of output');
    assertEqual(GLib.path_get_dirname(path), outDir);
    const pb = GdkPixbuf.Pixbuf.new_from_file(path);
    assertEqual([pb.get_width(), pb.get_height()], [43, 32]);
    const px = pb.get_pixels();
    const off = Math.floor(pb.get_height() / 2) * pb.get_rowstride() + Math.floor(pb.get_width() / 2) * pb.get_n_channels();
    assert(px[off] > 200 && px[off + 1] > 200 && px[off + 2] > 200,
        `center pixel not white: ${px[off]},${px[off + 1]},${px[off + 2]}`);
});

test('second run reuses the cached file', () => {
    const first = runHelper(baseArgs(clipUri));
    assertEqual(first.status, 0, first.stderr);
    const path = first.stdout.trim();
    const before = mtimeOf(path);
    const second = runHelper(baseArgs(clipUri));
    assertEqual(second.status, 0, second.stderr);
    assertEqual(second.stdout.trim(), path);
    assertEqual(mtimeOf(path), before);
});

test('fails with 4 for a missing file', () => {
    const t0 = GLib.get_monotonic_time();
    const r = runHelper(baseArgs('file:///nonexistent/dir/none.webm'));
    assertEqual(r.status, 4);
    assert(r.stderr.includes('[mabel-snapshot]'), r.stderr);
    assert(GLib.get_monotonic_time() - t0 < 15_000_000, 'took too long');
});

test('fails with 4 for a non-video file', () => {
    const txt = GLib.build_filenamev([tmpDir(), 'a.txt']);
    GLib.file_set_contents(txt, 'not a video at all\n');
    const t0 = GLib.get_monotonic_time();
    const r = runHelper(baseArgs(Gio.File.new_for_path(txt).get_uri()));
    assertEqual(r.status, 4, r.stderr);
    assert(GLib.get_monotonic_time() - t0 < 15_000_000, 'took too long');
});

test('fails with 2 without arguments', () => {
    assertEqual(runHelper([]).status, 2);
});

function listNames(dir: string): string[] {
    const en = Gio.File.new_for_path(dir).enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
    const names: string[] = [];
    let info;
    while ((info = en.next_file(null)) !== null)
        names.push(info.get_name());
    en.close(null);
    return names;
}

test('leaves no tmp file behind after a successful run', () => {
    const dir = tmpDir();
    const r = runHelper(['--uri', clipUri, '--width', '32', '--height', '32', '--fit', 'fill', '--out-dir', dir]);
    assertEqual(r.status, 0, r.stderr);
    const names = listNames(dir);
    assertEqual(names.length, 1);
    assertEqual(names.filter(n => n.endsWith('.tmp')), []);
});

test('removes the tmp file when writing the final file fails', () => {
    const dir = tmpDir();
    const info = Gio.File.new_for_uri(clipUri).query_info('time::modified,standard::size',
        Gio.FileQueryInfoFlags.NONE, null);
    const name = frameFileName(clipUri, info.get_attribute_uint64('time::modified'), info.get_size(), 32, 32, 'fill');
    // A directory with the final name: the frame is decoded and the .tmp is written, then the move fails.
    GLib.mkdir_with_parents(GLib.build_filenamev([dir, name]), 0o700);
    const r = runHelper(['--uri', clipUri, '--width', '32', '--height', '32', '--fit', 'fill', '--out-dir', dir]);
    assertEqual(r.status, 4, r.stderr);
    assertEqual(listNames(dir), [name]);
});

function pixelAt(pb: GdkPixbuf.Pixbuf, x: number, y: number): number[] {
    const px = pb.get_pixels();
    const off = y * pb.get_rowstride() + x * pb.get_n_channels();
    return [px[off], px[off + 1], px[off + 2]];
}

function fitRun(fit: string, w: number, h: number): GdkPixbuf.Pixbuf {
    const r = runHelper(['--uri', clipUri, '--width', String(w), '--height', String(h), '--fit', fit, '--out-dir', tmpDir()]);
    assertEqual(r.status, 0, `exit (stderr: ${r.stderr})`);
    return GdkPixbuf.Pixbuf.new_from_file(r.stdout.trim());
}

test('--fit fit letterboxes a 4:3 clip into a wider target with black bars', () => {
    // clip 64x48, target 100x48: f = min(1.5625, 1) = 1 -> video 64x48, canvas 100x48, x = 18
    const pb = fitRun('fit', 100, 48);
    assertEqual([pb.get_width(), pb.get_height()], [100, 48]);
    assertEqual(pixelAt(pb, 0, 0), [0, 0, 0]);
    const c = pixelAt(pb, 50, 24);
    assert(c[0] > 200 && c[1] > 200 && c[2] > 200, `center not white: ${c}`);
});

test('--fit original keeps 1:1 pixels and centers on a target the size of the screen', () => {
    // clip 64x48 on target 200x150: s = 1 -> video 64x48 on a 200x150 black canvas
    const pb = fitRun('original', 200, 150);
    assertEqual([pb.get_width(), pb.get_height()], [200, 150]);
    assertEqual(pixelAt(pb, 0, 0), [0, 0, 0]);
    const c = pixelAt(pb, 100, 75);
    assert(c[0] > 200 && c[1] > 200 && c[2] > 200, `center not white: ${c}`);
});

test('--fit stretch yields the target size', () => {
    const pb = fitRun('stretch', 100, 30);
    assertEqual([pb.get_width(), pb.get_height()], [100, 30]);
});

test('fails with 2 without --fit or with an unknown one', () => {
    assertEqual(runHelper(['--uri', clipUri, '--width', '32', '--height', '32', '--out-dir', outDir]).status, 2);
    assertEqual(runHelper(['--uri', clipUri, '--width', '32', '--height', '32', '--fit', 'bogus', '--out-dir', outDir]).status, 2);
});

test('composeOnCanvas blends a source with real alpha over black and yields an opaque PNG', () => {
    const src = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, true, 8, 4, 4);
    src.fill(0xffffff80); // white at alpha 0x80
    const [, srcPng] = src.save_to_bufferv('png', [], []);
    const png = composeOnCanvas(srcPng, {canvasW: 8, canvasH: 8, videoW: 4, videoH: 4, x: 2, y: 2});
    const loader = new GdkPixbuf.PixbufLoader();
    loader.write(png);
    loader.close();
    const pb = loader.get_pixbuf()!;
    assertEqual([pb.get_width(), pb.get_height()], [8, 8]);
    assertEqual(pixelAt(pb, 0, 0), [0, 0, 0]);
    const c = pixelAt(pb, 3, 3);
    assert(c[0] > 100 && c[0] < 150, `center should be white over black at half alpha, got ${c}`);
    if (pb.get_has_alpha()) {
        const px = pb.get_pixels();
        assertEqual(px[3 * pb.get_rowstride() + 3 * pb.get_n_channels() + 3], 255);
    }
});

const redUri = Gio.File.new_for_path(makeClip('red')).get_uri();
const spanArgs = (second: string): string[] => ['--canvas', '64x32', '--region', '0,0,32,32', clipUri,
    '--region', '32,0,32,32', second, '--fallback', clipUri, '--fit', 'fill', '--out-dir', outDir];
/** [r, g, b] of one pixel of a PNG file. */
function pixel(path: string, x: number, y: number): number[] {
    const pb = GdkPixbuf.Pixbuf.new_from_file(path);
    const px = pb.get_pixels();
    const i = y * pb.get_rowstride() + x * pb.get_n_channels();
    return [px[i], px[i + 1], px[i + 2]];
}
const near = (a: number[], b: number[]): boolean => a.every((v, i) => Math.abs(v - b[i]) < 40);

test('--region composes the middle frame of each video in its own region of the canvas', () => {
    const r = runHelper(spanArgs(redUri));
    assertEqual(r.status, 0, `exit (stderr: ${r.stderr})`);
    const path = r.stdout.trim();
    const pb = GdkPixbuf.Pixbuf.new_from_file(path);
    assertEqual([pb.get_width(), pb.get_height()], [64, 32]);
    assert(near(pixel(path, 16, 16), [255, 255, 255]), `left ${pixel(path, 16, 16)}`);
    assert(near(pixel(path, 48, 16), [255, 0, 0]), `right ${pixel(path, 48, 16)}`);
});
test('a region whose video fails uses the fallback frame', () => {
    const r = runHelper(spanArgs('file:///nonexistent-mabel.webm'));
    assertEqual(r.status, 0, `exit (stderr: ${r.stderr})`);
    assert(near(pixel(r.stdout.trim(), 48, 16), [255, 255, 255]), `right ${pixel(r.stdout.trim(), 48, 16)}`);
});
test('a failing fallback fails the whole span', () => {
    const args = spanArgs('file:///nonexistent-mabel.webm');
    args[args.indexOf('--fallback') + 1] = 'file:///also-missing.webm';
    args[4] = 'file:///also-missing.webm';
    assertEqual(runHelper(args).status, 4);
});
test('the span cache name changes when a region changes', () => {
    const a = runHelper(spanArgs(redUri)).stdout.trim();
    const b = runHelper(spanArgs(clipUri)).stdout.trim();
    assert(a !== b && /frame-[0-9a-f]{16}\.png$/.test(a) && /frame-[0-9a-f]{16}\.png$/.test(b), `${a} ${b}`);
});

const fileBytes = (path: string): string => GLib.compute_checksum_for_bytes(GLib.ChecksumType.SHA256,
    GLib.file_get_contents(path)[1])!;

test('--ascii makes a different frame with a different name', () => {
    if (!glAvailable())
        return;
    const dir = tmpDir();
    const args = ['--uri', clipUri, '--width', '64', '--height', '48', '--fit', 'fill', '--out-dir', dir];
    const plain = runHelper(args);
    const ascii = runHelper([...args, '--ascii', '6,50,1']);
    assertEqual([plain.status, ascii.status], [0, 0], `stderr: ${plain.stderr} ${ascii.stderr}`);
    const [p, a] = [plain.stdout.trim(), ascii.stdout.trim()];
    assert(p !== a, 'different names');
    assert(fileBytes(p) !== fileBytes(a), 'different pictures');
    const pb = GdkPixbuf.Pixbuf.new_from_file(a);
    assertEqual([pb.get_width(), pb.get_height()], [64, 48]);
    const other = runHelper([...args, '--ascii', '8,50,1']).stdout.trim();
    assert(other !== a, 'another cell size is another name');
});

test('--ascii falls back to the plain frame when GL fails', () => {
    const dir = tmpDir();
    const args = ['--uri', clipUri, '--width', '64', '--height', '48', '--fit', 'fill', '--out-dir', dir];
    const plain = runHelper(args).stdout.trim();
    const r = runHelper([...args, '--ascii', '6,50,1'], {GST_GL_PLATFORM: 'none'});
    assertEqual(r.status, 0, `exit (stderr: ${r.stderr})`);
    assertEqual(r.stdout.trim(), plain);
    assert(r.stderr.includes('ASCII'), r.stderr);
});

test('--ascii in a span makes a different frame', () => {
    if (!glAvailable())
        return;
    const plain = runHelper(spanArgs(redUri));
    const ascii = runHelper([...spanArgs(redUri), '--ascii', '6,50,1']);
    assertEqual([plain.status, ascii.status], [0, 0], `stderr: ${ascii.stderr}`);
    assert(plain.stdout.trim() !== ascii.stdout.trim(), 'different names');
    const pb = GdkPixbuf.Pixbuf.new_from_file(ascii.stdout.trim());
    assertEqual([pb.get_width(), pb.get_height()], [64, 32]);
});

test('a malformed --ascii is a usage error', () => {
    assertEqual(runHelper([...baseArgs(clipUri), '--ascii', '10,50']).status, 2);
});
