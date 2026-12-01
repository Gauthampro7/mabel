import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import {test, assert, assertEqual, assertThrows, waitFor, tmpDir, cleanupTmpDirs} from '../harness.js';

test('assertEqual compares structurally', () => {
    assertEqual({a: [1, 2]}, {a: [1, 2]});
    assertThrows(() => assertEqual(1, 2));
});

test('waitFor pumps the main loop', async () => {
    let fired = false;
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 10, () => { fired = true; return GLib.SOURCE_REMOVE; });
    await waitFor(() => fired, 1000);
});

test('waitFor rejects with timeout', async () => {
    let message = '';
    try {
        await waitFor(() => false, 50);
    } catch (e) {
        message = (e as Error).message;
    }
    assertEqual(message, 'timeout');
});

test('assertThrows rejects the wrong error class', () => {
    let rejected = false;
    try {
        assertThrows(() => { throw new TypeError('x'); }, RangeError);
    } catch {
        rejected = true;
    }
    assert(rejected, 'assertThrows must throw when the error class differs');
});

test('cleanupTmpDirs removes nested dirs', () => {
    const root = tmpDir();
    const nested = Gio.File.new_for_path(`${root}/a/b`);
    nested.make_directory_with_parents(null);
    nested.get_child('f.txt').replace_contents(new TextEncoder().encode('x'), null, false,
        Gio.FileCreateFlags.NONE, null);
    cleanupTmpDirs();
    assert(!Gio.File.new_for_path(root).query_exists(null), 'tmp dir must be gone');
});
