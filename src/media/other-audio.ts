import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import type {Logger} from '../common/log.js';

const MPRIS_PREFIX = 'org.mpris.MediaPlayer2';
const MPRIS_PATH = '/org/mpris/MediaPlayer2';
const PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';
const PROPS_IFACE = 'org.freedesktop.DBus.Properties';
const DBUS_NAME = 'org.freedesktop.DBus';
const CALL_TIMEOUT_MS = 5000;

export interface OtherAudioOptions {
    /** Test hook: a connection to a private session bus (default: the session bus). */
    connection?: Gio.DBusConnection;
}

interface Tracked {
    playing: boolean;
    subscription: number;
    /** Incremented per request so a stale Get reply never overwrites a newer value. */
    seq: number;
}

function isMprisName(name: string): boolean {
    return name.startsWith(`${MPRIS_PREFIX}.`);
}

/**
 * Watches the session bus for MPRIS players and reports whether any of them is Playing.
 * Starts as false without calling onChange; calls it only when the aggregate changes.
 * Returns stop(): cancels pending calls and unsubscribes; onChange is never called after it.
 */
export function watchOtherAudio(onChange: (playing: boolean) => void, log: Logger,
    opts?: OtherAudioOptions): () => void {
    const conn = opts?.connection ?? Gio.DBus.session;
    const cancellable = new Gio.Cancellable();
    const players = new Map<string, Tracked>();
    let stopped = false;
    let aggregate = false;

    const update = (): void => {
        if (stopped)
            return;
        let any = false;
        for (const p of players.values())
            any ||= p.playing;
        if (any === aggregate)
            return;
        aggregate = any;
        onChange(aggregate);
    };

    const setStatus = (name: string, status: unknown): void => {
        const p = players.get(name);
        if (!p)
            return;
        p.playing = status === 'Playing';
        update();
    };

    const fetch = (name: string): void => {
        const p = players.get(name);
        if (!p)
            return;
        const seq = ++p.seq;
        conn.call(name, MPRIS_PATH, PROPS_IFACE, 'Get', new GLib.Variant('(ss)', [PLAYER_IFACE, 'PlaybackStatus']),
            new GLib.VariantType('(v)'), Gio.DBusCallFlags.NONE, CALL_TIMEOUT_MS, cancellable, (_c, res) => {
                if (stopped || players.get(name)?.seq !== seq)
                    return;
                let status: unknown = null;
                try {
                    const reply = conn.call_finish(res);
                    status = (reply.get_child_value(0).get_variant()).deepUnpack();
                } catch (e) {
                    if (stopped)
                        return;
                    // No such property, or the player vanished: counts as not playing.
                    log.info(`MPRIS ${name}: PlaybackStatus unavailable (${String(e)})`);
                }
                setStatus(name, status);
            });
    };

    const track = (name: string): void => {
        if (stopped || players.has(name) || !isMprisName(name))
            return;
        const subscription = conn.signal_subscribe(name, PROPS_IFACE, 'PropertiesChanged', MPRIS_PATH, PLAYER_IFACE,
            Gio.DBusSignalFlags.NONE, (_c, _s, _p, _i, _m, params) => {
                const p = players.get(name);
                if (stopped || !p)
                    return;
                const changed = params.get_child_value(1).deepUnpack() as Record<string, GLib.Variant>;
                const value = changed['PlaybackStatus'];
                if (value) {
                    p.seq++;
                    setStatus(name, value.deepUnpack());
                } else {
                    // Invalidated (or an unrelated property): read it again.
                    fetch(name);
                }
            });
        players.set(name, {playing: false, subscription, seq: 0});
        fetch(name);
    };

    const untrack = (name: string): void => {
        const p = players.get(name);
        if (!p)
            return;
        conn.signal_unsubscribe(p.subscription);
        players.delete(name);
        update();
    };

    const ownerSub = conn.signal_subscribe(DBUS_NAME, DBUS_NAME, 'NameOwnerChanged', '/org/freedesktop/DBus',
        MPRIS_PREFIX, Gio.DBusSignalFlags.MATCH_ARG0_NAMESPACE, (_c, _s, _p, _i, _m, params) => {
            if (stopped)
                return;
            const [name, , newOwner] = params.deepUnpack() as [string, string, string];
            if (!isMprisName(name))
                return;
            if (newOwner === '')
                untrack(name);
            else if (players.has(name))
                fetch(name); // Owner swap: the new owner may never emit PropertiesChanged.
            else
                track(name);
        });

    conn.call(DBUS_NAME, '/org/freedesktop/DBus', DBUS_NAME, 'ListNames', null, new GLib.VariantType('(as)'),
        Gio.DBusCallFlags.NONE, CALL_TIMEOUT_MS, cancellable, (_c, res) => {
            if (stopped)
                return;
            try {
                const [names] = conn.call_finish(res).deepUnpack() as [string[]];
                for (const name of names)
                    track(name);
            } catch (e) {
                if (!stopped)
                    log.warn(`MPRIS: cannot list bus names (${String(e)})`);
            }
        });

    return () => {
        if (stopped)
            return;
        stopped = true;
        cancellable.cancel();
        conn.signal_unsubscribe(ownerSub);
        for (const p of players.values())
            conn.signal_unsubscribe(p.subscription);
        players.clear();
    };
}
