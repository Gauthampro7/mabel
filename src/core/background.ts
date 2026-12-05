export const BACKGROUND_KEYS = ['picture-uri', 'picture-uri-dark', 'picture-options'] as const;
export type BackgroundKey = typeof BACKGROUND_KEYS[number];
/** Key absent = the user had no value of their own (restore with reset). */
export type SavedBackground = Partial<Record<BackgroundKey, string>>;

export interface BackgroundSettings {
    /** The user's own value, or null when the key is at its default. */
    userValue(key: BackgroundKey): string | null;
    set(key: BackgroundKey, value: string): void;
    reset(key: BackgroundKey): void;
    /** Calls cb for changes of BACKGROUND_KEYS; returns the disconnect function. */
    watch(cb: (key: BackgroundKey) => void): () => void;
}

export interface SavedBackgroundStore {
    load(): SavedBackground | null;
    save(saved: SavedBackground): void;
    clear(): void;
}

/**
 * Saves the user's desktop background, shows Mabel's frame, and puts the user's values back.
 *
 * Adapter requirement: `changed` must fire synchronously inside set()/reset(), and the keeper
 * always writes with its watch disconnected, so its own writes are never taken as user changes.
 */
export class BackgroundKeeper {
    private unwatch: (() => void) | null = null;

    constructor(
        private readonly settings: BackgroundSettings,
        private readonly store: SavedBackgroundStore,
        private readonly isOwnFrame: (uri: string) => boolean,
    ) {}

    /**
     * `options` is `spanned` for a frame composed over every monitor, `zoom` otherwise.
     * Returns false (and touches nothing: no capture, no writes) when frameUri is not one of
     * Mabel's own frames, so a bogus URI can never replace the user's wallpaper.
     */
    apply(frameUri: string, options: 'zoom' | 'spanned' = 'zoom'): boolean {
        if (!this.isOwnFrame(frameUri))
            return false;
        // While watching, onChanged keeps the saved state current: capturing again would take
        // Mabel's own values for the user's.
        const watching = this.unwatch !== null;
        this.detach();
        if (!watching)
            this.capture();
        this.write({'picture-uri': frameUri, 'picture-uri-dark': frameUri, 'picture-options': options});
        this.unwatch = this.settings.watch(key => this.onChanged(key));
        return true;
    }

    /**
     * Per key: the URIs are written back only while they still hold Mabel's frame (a value the
     * user chose is respected); picture-options is restored only if at least one URI key still held
     * Mabel's frame (otherwise the user replaced the wallpaper and the current options are theirs).
     * Always clears the saved state.
     */
    restore(): void {
        this.detach();
        const saved = this.store.load();
        const ownKeys = BACKGROUND_KEYS.filter(key => {
            if (key === 'picture-options')
                return false;
            const current = this.settings.userValue(key);
            return current !== null && this.isOwnFrame(current);
        });
        if (saved === null) {
            // Nothing to put back, but a key still pointing at Mabel's frame would dangle once the
            // frames are pruned: give the user the defaults instead.
            for (const key of ownKeys)
                this.settings.reset(key);
            if (ownKeys.length > 0)
                this.settings.reset('picture-options');
            return;
        }
        for (const key of BACKGROUND_KEYS) {
            if (key === 'picture-options' ? ownKeys.length === 0 : !ownKeys.includes(key))
                continue;
            const v = saved[key];
            if (v !== undefined)
                this.settings.set(key, v);
            else
                this.settings.reset(key);
        }
        this.store.clear();
    }

    /** Stops watching without touching anything (screen lock). */
    detach(): void {
        this.unwatch?.();
        this.unwatch = null;
    }

    private capture(): void {
        const previous = this.store.load();
        const saved: SavedBackground = {};
        let sawOwn = false;
        for (const key of BACKGROUND_KEYS) {
            if (key === 'picture-options')
                continue;
            const v = this.settings.userValue(key);
            if (v !== null && this.isOwnFrame(v)) {
                sawOwn = true;
                // Mabel's frame is in place (crash or lock): keep what was saved before.
                const old = previous?.[key];
                if (old !== undefined)
                    saved[key] = old;
            } else if (v !== null) {
                saved[key] = v;
            }
        }
        // With Mabel's frame in place the live picture-options is Mabel's own value.
        const options = sawOwn && previous !== null ? previous['picture-options'] : this.settings.userValue('picture-options');
        if (options !== null && options !== undefined)
            saved['picture-options'] = options;
        this.store.save(saved);
    }

    private write(values: Record<BackgroundKey, string>): void {
        for (const key of BACKGROUND_KEYS) {
            if (this.settings.userValue(key) !== values[key])
                this.settings.set(key, values[key]);
        }
    }

    private onChanged(key: BackgroundKey): void {
        const v = this.settings.userValue(key);
        if (v !== null && this.isOwnFrame(v))
            return;
        const saved = this.store.load() ?? {};
        if (v === null)
            delete saved[key];
        else
            saved[key] = v;
        this.store.save(saved);
    }
}
