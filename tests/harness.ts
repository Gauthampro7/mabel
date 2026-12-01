import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

type TestFn = () => void | Promise<void>;

export interface RegisteredTest {
    name: string;
    fn: TestFn;
}

const registry: RegisteredTest[] = [];
const tmpDirs: string[] = [];

export function test(name: string, fn: TestFn): void {
    registry.push({name, fn});
}

export function takeRegisteredTests(): RegisteredTest[] {
    return registry.splice(0, registry.length);
}

export function assert(cond: unknown, msg?: string): asserts cond {
    if (!cond)
        throw new Error(msg ?? 'assertion failed');
}

export function assertEqual<T>(actual: T, expected: T, msg?: string): void {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a !== e)
        throw new Error(`${msg ?? 'values differ'}: expected ${e}, got ${a}`);
}

// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
export function assertThrows(fn: () => unknown, errorClass?: Function): void {
    try {
        fn();
    } catch (e) {
        if (errorClass && !(e instanceof errorClass))
            throw new Error(`threw ${String(e)}, expected instance of ${errorClass.name}`);
        return;
    }
    throw new Error('expected function to throw');
}

/** Iterate the default main context until cond() is true, or reject with Error('timeout'). */
export async function waitFor(cond: () => boolean, timeoutMs: number): Promise<void> {
    const ctx = GLib.MainContext.default();
    const deadline = GLib.get_monotonic_time() + timeoutMs * 1000;
    while (!cond()) {
        if (GLib.get_monotonic_time() > deadline)
            throw new Error('timeout');
        // Wake the (blocking) iteration soon so cond() is re-checked.
        let woke = false;
        const wake = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 5, () => {
            woke = true;
            return GLib.SOURCE_REMOVE;
        });
        ctx.iteration(true);
        if (!woke)
            GLib.Source.remove(wake);
    }
}

/** Create a fresh directory under the system temp dir; removed by cleanupTmpDirs(). */
export function tmpDir(): string {
    const dir = GLib.dir_make_tmp('mabel-test-XXXXXX');
    tmpDirs.push(dir);
    return dir;
}

function removeRecursive(file: Gio.File): void {
    const type = file.query_file_type(Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    if (type === Gio.FileType.DIRECTORY) {
        const en = file.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        let info;
        while ((info = en.next_file(null)) !== null)
            removeRecursive(file.get_child(info.get_name()));
        en.close(null);
    }
    file.delete(null);
}

export function cleanupTmpDirs(): void {
    for (const dir of tmpDirs.splice(0, tmpDirs.length)) {
        try {
            removeRecursive(Gio.File.new_for_path(dir));
        } catch (e) {
            console.warn(`could not remove ${dir}: ${String(e)}`);
        }
    }
}
