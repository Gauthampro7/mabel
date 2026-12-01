import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import System from 'system';
import {takeRegisteredTests, cleanupTmpDirs} from './harness.js';

// Compiled location: build/test/tests/run.js; unit tests live in ./unit.
const unitDir = Gio.File.new_for_uri(import.meta.url).get_parent()!.get_child('unit');
const filter = ARGV[0] ?? '';

function listTestFiles(): Gio.File[] {
    const files: Gio.File[] = [];
    const en = unitDir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
    let info;
    while ((info = en.next_file(null)) !== null) {
        const name = info.get_name();
        if (name.endsWith('.test.js') && name.includes(filter))
            files.push(unitDir.get_child(name));
    }
    en.close(null);
    return files.sort((a, b) => a.get_basename()!.localeCompare(b.get_basename()!));
}

const timeoutMs = Number(GLib.getenv('MABEL_TEST_TIMEOUT_MS') ?? '30000');

function errMsg(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
}

/** Run fn, rejecting with Error('timeout') if it takes longer than timeoutMs. */
async function withTimeout(fn: () => void | Promise<void>): Promise<void> {
    let source = 0;
    const timer = new Promise<never>((_, reject) => {
        source = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
            source = 0;
            reject(new Error('timeout'));
            return GLib.SOURCE_REMOVE;
        });
    });
    try {
        await Promise.race([Promise.resolve().then(fn), timer]);
    } finally {
        if (source !== 0)
            GLib.Source.remove(source);
    }
}

let failed = 0;
let passed = 0;
const files = listTestFiles();

for (const file of files) {
    try {
        await import(file.get_uri());
    } catch (e) {
        print(`not ok - ${file.get_basename()}: import failed: ${errMsg(e)}`);
        failed++;
        takeRegisteredTests();
        continue;
    }
    for (const t of takeRegisteredTests()) {
        try {
            await withTimeout(t.fn);
            print(`ok - ${t.name}`);
            passed++;
        } catch (e) {
            print(`not ok - ${t.name}: ${errMsg(e)}`);
            failed++;
        }
    }
}

cleanupTmpDirs();
if (files.length === 0) {
    print(`no test files matched filter '${filter}'`);
    failed++;
}
print(`# ${passed} passed, ${failed} failed`);
System.exit(failed > 0 ? 1 : 0);
