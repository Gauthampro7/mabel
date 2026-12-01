import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {test, assert, assertEqual, tmpDir} from '../harness.js';
import {desktopBackground, savedBackgroundStore} from '../../src/wallpaper/gsettings.js';

// tools/test.sh runs from the repository root, so src/schemas is reachable.
function mabelSettings(): Gio.Settings {
    const dir = tmpDir();
    const [ok, , err] = GLib.spawn_sync(null, ['glib-compile-schemas', `--targetdir=${dir}`, 'src/schemas'], null,
        GLib.SpawnFlags.SEARCH_PATH, null);
    assert(ok, `glib-compile-schemas failed: ${new TextDecoder().decode(err ?? new Uint8Array())}`);
    const source = Gio.SettingsSchemaSource.new_from_directory(dir, Gio.SettingsSchemaSource.get_default(), false);
    const schema = source.lookup('org.gnome.shell.extensions.mabel', false)!;
    return Gio.Settings.new_full(schema, Gio.memory_settings_backend_new(), null);
}

function backgroundSettings(): Gio.Settings {
    const schema = Gio.SettingsSchemaSource.get_default()!.lookup('org.gnome.desktop.background', true)!;
    return Gio.Settings.new_full(schema, Gio.memory_settings_backend_new(), null);
}

test('userValue is null at the default and the string once set', () => {
    const bg = desktopBackground(backgroundSettings());
    assertEqual(bg.userValue('picture-uri'), null);
    bg.set('picture-uri', 'file:///a.jpg');
    assertEqual(bg.userValue('picture-uri'), 'file:///a.jpg');
});

test('reset returns to null', () => {
    const bg = desktopBackground(backgroundSettings());
    bg.set('picture-uri-dark', 'file:///a.jpg');
    bg.reset('picture-uri-dark');
    assertEqual(bg.userValue('picture-uri-dark'), null);
});

test('watch reports only background keys and stops after disconnect', () => {
    const raw = backgroundSettings();
    const bg = desktopBackground(raw);
    const seen: string[] = [];
    const unwatch = bg.watch(k => seen.push(k));
    raw.set_string('primary-color', '#112233');
    bg.set('picture-uri', 'file:///a.jpg');
    assertEqual(seen, ['picture-uri']);
    unwatch();
    bg.set('picture-uri-dark', 'file:///b.jpg');
    assertEqual(seen, ['picture-uri']);
});

test('changed fires synchronously inside set and reset', () => {
    const bg = desktopBackground(backgroundSettings());
    const seen: string[] = [];
    bg.watch(k => seen.push(k));
    bg.set('picture-uri', 'file:///a.jpg');
    assertEqual(seen, ['picture-uri']);
    bg.reset('picture-uri');
    assertEqual(seen, ['picture-uri', 'picture-uri']);
});

test('writing the same value again: observed changed behaviour', () => {
    const bg = desktopBackground(backgroundSettings());
    bg.set('picture-options', 'zoom');
    let count = 0;
    bg.watch(() => count++);
    bg.set('picture-options', 'zoom');
    // Observed with the memory backend (GSettings skips the write when the value is equal).
    assertEqual(count, 0);
});

test('set accepts an enum value for picture-options', () => {
    const bg = desktopBackground(backgroundSettings());
    bg.set('picture-options', 'zoom');
    assertEqual(bg.userValue('picture-options'), 'zoom');
});

test('saved store round-trips, distinguishes empty from absent and clears', () => {
    const store = savedBackgroundStore(mabelSettings());
    assertEqual(store.load(), null);
    store.save({});
    assertEqual(store.load(), {});
    store.save({'picture-uri': 'file:///a.jpg', 'picture-options': 'centered'});
    assertEqual(store.load(), {'picture-uri': 'file:///a.jpg', 'picture-options': 'centered'});
    store.clear();
    assertEqual(store.load(), null);
});

test('tests never touch the real session', () => {
    const real = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
    const before = real.get_string('picture-options');
    desktopBackground(backgroundSettings()).set('picture-options', 'spanned');
    assertEqual(real.get_string('picture-options'), before);
});
