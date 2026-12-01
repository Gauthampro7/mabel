import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {BACKGROUND_KEYS, type BackgroundKey, type BackgroundSettings, type SavedBackground,
    type SavedBackgroundStore} from '../core/background.js';

/** Adapter over org.gnome.desktop.background; `changed` is emitted synchronously by set()/reset(). */
export function desktopBackground(settings: Gio.Settings): BackgroundSettings {
    return {
        userValue(key: BackgroundKey): string | null {
            const v = settings.get_user_value(key);
            return v === null ? null : (v.unpack() as string);
        },
        set(key: BackgroundKey, value: string): void {
            settings.set_string(key, value);
        },
        reset(key: BackgroundKey): void {
            settings.reset(key);
        },
        watch(cb: (key: BackgroundKey) => void): () => void {
            const id = settings.connect('changed', (_s: Gio.Settings, key: string) => {
                if ((BACKGROUND_KEYS as readonly string[]).includes(key))
                    cb(key as BackgroundKey);
            });
            return () => settings.disconnect(id);
        },
    };
}

/** The user's saved background, kept in the Mabel schema (`background-saved` tells empty from absent). */
export function savedBackgroundStore(settings: Gio.Settings): SavedBackgroundStore {
    return {
        load(): SavedBackground | null {
            if (!settings.get_boolean('background-saved'))
                return null;
            return settings.get_value('saved-background').deepUnpack() as SavedBackground;
        },
        save(saved: SavedBackground): void {
            settings.set_value('saved-background', new GLib.Variant('a{ss}', saved));
            settings.set_boolean('background-saved', true);
        },
        clear(): void {
            settings.reset('background-saved');
            settings.reset('saved-background');
        },
    };
}
