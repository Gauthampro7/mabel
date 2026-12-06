import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import Pango from 'gi://Pango';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import {FIT_MODES, type FitMode} from './common/fit-mode.js';
import {parseRendererStatus, statusNotice} from './common/renderer-status.js';
import {ASCII_CELL_MAX, ASCII_CELL_MIN} from './common/ascii.js';
import {applyLanguage, listLanguages} from './common/i18n-files.js';
import {_} from './common/i18n.js';
import {WINDOW_PAUSE_MODES, BATTERY_PAUSE_MODES, parseBatteryPauseMode} from './core/pause-policy.js';
import {parseResumeMode} from './core/resume-clock.js';
import {formatReport, redact} from './common/bug-report.js';
import {readHeader, readMabelEntries, redactContext} from './common/bug-report-files.js';
import {PACKAGE_VERSION} from 'resource:///org/gnome/Shell/Extensions/js/misc/config.js';
import {parseDisplayState, type DisplayMonitor} from './common/display-config.js';

type Settings = Gio.Settings;

// Label tables are functions: _() must run after applyLanguage(), not when the module is imported.
const fitLabels = (): Record<FitMode, string> => ({
    fill: _('Fill'), fit: _('Fit'), stretch: _('Stretch'), original: _('Original'),
});
const fitHelp = (): Record<FitMode, string> => ({
    fill: _('Covers the screen and crops the edges'),
    fit: _('Whole video, with black bars'),
    stretch: _('Distorts the video to cover the screen'),
    original: _('Actual size, centered, not enlarged'),
});
const windowLabels = (): string[] => [_('Never'), _('Fullscreen'), _('Maximized or fullscreen'), _('Focused on the monitor')];
const windowHelp = (): string[] => [
    _('Windows never pause the video'),
    _('Pauses when a window is fullscreen on the monitor'),
    _('Pauses with a maximized or fullscreen window on the monitor'),
    _('Also pauses when the focused window is on the monitor'),
];
const resumeHelp = (): string[] => [
    _('The video goes on from where it stopped'),
    _('Starts over if it was paused longer than the time below'),
];
// Below this width the Scaling toggles no longer fit beside their title (measured headless, see docs/pitfalls.md).
const NARROW_SP = 560;
const batteryLabels = (): string[] => [_('Always'), _('Below')];
const resumeLabels = (): string[] => [_('Continue where it stopped'), _('Start over')];
const RESUME_MODES = ['continue', 'restart'] as const;
const BOX_VALUES = ['left', 'center', 'right'] as const;
const boxLabels = (): string[] => [_('Left'), _('Center'), _('Right')];
const boxHelp = (): string[] => [
    _('Next to the Activities button'), _('Next to the clock'), _('Next to the network, sound and battery icons'),
];
const EDGE_VALUES = ['start', 'end'] as const;
const edgeLabels = (): string[] => [_('Leftmost'), _('Rightmost')];
const edgeHelp = (): string[] => [_('First icon of the region'), _('Last icon of the region')];

/** Opens the video file chooser; onFile gets the chosen URI, onCancel runs when the dialog is dismissed or fails. */
function chooseVideo(from: Gtk.Widget, onFile: (uri: string) => void, onCancel: () => void = () => {}): void {
    const filter = new Gtk.FileFilter({name: _('Videos')});
    for (const t of ['video/mp4', 'video/webm', 'video/x-matroska'])
        filter.add_mime_type(t);
    const filters = new Gio.ListStore({item_type: Gtk.FileFilter.$gtype});
    filters.append(filter);
    const dialog = new Gtk.FileDialog({title: _('Choose a video'), filters, default_filter: filter});
    const parent = from.get_root() as Gtk.Window | null;
    dialog.open(parent, null, (_d, res) => {
        try {
            const file = dialog.open_finish(res);
            if (file)
                onFile(file.get_uri());
            else
                onCancel();
        } catch (e) {
            // Cancelling the dialog is not an error.
            if (!(e instanceof GLib.Error && e.matches(Gtk.DialogError, Gtk.DialogError.DISMISSED)))
                console.error(`[mabel-prefs] ${e}`);
            onCancel();
        }
    });
}

/** Adw.ToggleGroup bound to a string setting whose values are `values` (same order as the toggles). */
function bindToggleGroup(settings: Settings, key: string, group: Adw.ToggleGroup, values: readonly string[],
    parse: (s: string) => string, handlers: number[]): void {
    const fromSettings = (): void => {
        const i = values.indexOf(parse(settings.get_string(key)));
        if (i >= 0 && group.active !== i)
            group.set_active(i);
    };
    fromSettings();
    handlers.push(settings.connect(`changed::${key}`, fromSettings));
    group.connect('notify::active', () => {
        const v = values[group.active];
        if (v !== undefined && settings.get_string(key) !== v)
            settings.set_string(key, v);
    });
}

function toggleGroup(labels: readonly string[], tooltips: readonly string[]): Adw.ToggleGroup {
    const group = new Adw.ToggleGroup({valign: Gtk.Align.CENTER});
    labels.forEach((label, i) => group.add(new Adw.Toggle({name: String(i), label, tooltip: tooltips[i] ?? label})));
        return group;
}

/** Gtk.DropDown bound to a string setting (values in the same order as `labels`). */
function bindDropDown(settings: Settings, key: string, row: Gtk.DropDown, values: readonly string[],
    parse: (s: string) => string, handlers: number[]): void {
    const fromSettings = (): void => {
        const i = values.indexOf(parse(settings.get_string(key)));
        if (i >= 0 && row.selected !== i)
            row.set_selected(i);
    };
    fromSettings();
    handlers.push(settings.connect(`changed::${key}`, fromSettings));
    (row as Gtk.Widget).connect('notify::selected', () => {
        const v = values[row.selected];
        if (v !== undefined && settings.get_string(key) !== v)
            settings.set_string(key, v);
    });
}

/** Callbacks that register the setters of the narrow-window breakpoint. */
type Narrow = Array<(bp: Adw.Breakpoint) => void>;

/**
 * Popover items shown in full (the default list factory ellipsizes). A custom list_factory drops the check
 * of the selected item, so it is redone here from `selected`.
 */
function menuFactory(widget: Gtk.DropDown): Gtk.SignalListItemFactory {
    const items = new Map<Gtk.ListItem, Gtk.Image>();
    const refresh = (): void => {
        for (const [item, check] of items)
            check.set_opacity(item.position === widget.selected ? 1 : 0);
    };
    const factory = new Gtk.SignalListItemFactory();
    factory.connect('setup', (_f, obj) => {
        const item = obj as Gtk.ListItem;
        const label = new Gtk.Label({xalign: 0, hexpand: true, ellipsize: Pango.EllipsizeMode.NONE, wrap: false});
        const check = new Gtk.Image({icon_name: 'object-select-symbolic'});
        const box = new Gtk.Box({spacing: 12});
        box.append(label);
        box.append(check);
        item.set_child(box);
        items.set(item, check);
    });
    factory.connect('bind', (_f, obj) => {
        const item = obj as Gtk.ListItem;
        const box = item.get_child() as Gtk.Box;
        (box.get_first_child() as Gtk.Label).set_label((item.get_item() as Gtk.StringObject).get_string());
        refresh();
    });
    factory.connect('teardown', (_f, obj) => items.delete(obj as Gtk.ListItem));
    (widget as Gtk.Widget).connect('notify::selected', refresh);
    return factory;
}

/**
 * A row whose control sits at the right of the title and, in a narrow window (breakpoint), drops below the
 * title and the subtitle and takes the whole width. Texts wrap instead of being cut.
 */
function adaptiveRow(title: string, control: Gtk.Widget, narrow: Narrow): {row: Adw.PreferencesRow; subtitle: Gtk.Label} {
    const titleLabel = new Gtk.Label({label: title, xalign: 0, wrap: true, wrap_mode: Pango.WrapMode.WORD_CHAR});
    const subtitle = new Gtk.Label({
        xalign: 0, wrap: true, wrap_mode: Pango.WrapMode.WORD_CHAR, visible: false,
        css_classes: ['dim-label', 'caption'],
    });
    subtitle.connect('notify::label', () => subtitle.set_visible(subtitle.label !== ''));
    const text = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 2, hexpand: true, valign: Gtk.Align.CENTER});
    text.append(titleLabel);
    text.append(subtitle);
    control.set_valign(Gtk.Align.CENTER);
    const box = new Gtk.Box({
        spacing: 12, margin_top: 10, margin_bottom: 10, margin_start: 12, margin_end: 12,
    });
    box.append(text);
    box.append(control);
    const row = new Adw.PreferencesRow({title, child: box, activatable: false});
    narrow.push(bp => {
        bp.add_setter(box, 'orientation', Gtk.Orientation.VERTICAL);
        bp.add_setter(box, 'spacing', 8);
        bp.add_setter(control, 'halign', Gtk.Align.FILL);
        bp.add_setter(control, 'hexpand', true);
    });
    return {row, subtitle};
}

/** A slider without a number bound to an integer setting, with a word at each end (e.g. Fine … Large). */
function endLabeledSlider(settings: Gio.Settings, key: string, lower: number, upper: number, left: string,
    right: string): Gtk.Widget {
    const scale = new Gtk.Scale({
        orientation: Gtk.Orientation.HORIZONTAL, hexpand: true, draw_value: false,
        adjustment: new Gtk.Adjustment({lower, upper, step_increment: 1, page_increment: Math.max(1, (upper - lower) / 10)}),
        digits: 0, round_digits: 0,
    });
    settings.bind(key, scale.adjustment, 'value', Gio.SettingsBindFlags.DEFAULT);
    const box = new Gtk.Box({spacing: 8, hexpand: true});
    box.append(new Gtk.Label({label: left, css_classes: ['dim-label', 'caption']}));
    box.append(scale);
    box.append(new Gtk.Label({label: right, css_classes: ['dim-label', 'caption']}));
    return box;
}

/**
 * A choice among `labels` bound to a string setting, as a Gtk.DropDown inside an adaptive row. The drop-down
 * is as wide as its longest option, so the chosen value is always shown in full; the tooltip repeats it.
 * (An Adw.ComboRow ellipsizes its value next to a long subtitle, even in a wide window.)
 */
/** Drop-down row whose subtitle shows the help of the selected choice. */
function dropDownRow(title: string, labels: readonly string[], help: readonly string[], narrow: Narrow):
    {row: Gtk.Widget; drop: Gtk.DropDown; show: () => void} {
    const drop = new Gtk.DropDown({model: Gtk.StringList.new([...labels])});
    drop.set_list_factory(menuFactory(drop));
    const {row, subtitle} = adaptiveRow(title, drop, narrow);
    const show = (): void => {
        subtitle.set_label(help[drop.selected] ?? '');
        drop.set_tooltip_text(labels[drop.selected] ?? null);
    };
    drop.connect('notify::selected', show);
    return {row, drop, show};
}

function choiceRow(settings: Settings, key: string, title: string, labels: readonly string[], help: readonly string[],
    values: readonly string[], parse: (s: string) => string, handlers: number[], narrow: Narrow): Gtk.Widget {
    const {row, drop, show} = dropDownRow(title, labels, help, narrow);
    bindDropDown(settings, key, drop, values, parse, handlers);
    show();
    return row;
}

/** Two-choice drop-down bound to a boolean setting: the first choice is `true`, the second `false`. */
function boolChoiceRow(settings: Settings, key: string, title: string, labels: readonly [string, string],
    help: readonly [string, string], handlers: number[], narrow: Narrow): Gtk.Widget {
    const {row, drop, show} = dropDownRow(title, labels, help, narrow);
    const fromSettings = (): void => {
        const i = settings.get_boolean(key) ? 0 : 1;
        if (drop.selected !== i)
            drop.set_selected(i);
    };
    fromSettings();
    handlers.push(settings.connect(`changed::${key}`, fromSettings));
    drop.connect('notify::selected', () => {
        const v = drop.selected === 0;
        if (drop.selected <= 1 && settings.get_boolean(key) !== v)
            settings.set_boolean(key, v);
    });
    show();
    return row;
}

function spinRow(title: string, lower: number, upper: number): Adw.SpinRow {
    return new Adw.SpinRow({
        title,
        adjustment: new Gtk.Adjustment({lower, upper, step_increment: 1, page_increment: 5}),
    });
}

export default class MabelPreferences extends ExtensionPreferences {
    async fillPreferencesWindow(window: Adw.PreferencesWindow): Promise<void> {
        const settings = this.getSettings();
        const poDir = this.dir.get_child('po');
        applyLanguage(poDir, settings.get_string('language'));
        let built = this.build(window, settings);
        window.set_default_size(600, 640);

        // A new language redraws every page. Deferred to idle: the change may come from the language row itself,
        // which is removed here. The new pages go in before the old ones leave, so the window is never empty.
        let idle = 0;
        const languageHandler = settings.connect('changed::language', () => {
            if (idle !== 0)
                return;
            idle = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                idle = 0;
                applyLanguage(poDir, settings.get_string('language'));
                const old = built;
                const visible = old.pages.indexOf(window.visible_page as Adw.PreferencesPage);
                built = this.build(window, settings);
                // Remove first, then pick the page: set_visible_page() starts a crossfade from the old page, and
                // removing that page mid-transition makes libadwaita touch it after it is freed (segfault).
                for (const page of old.pages)
                    window.remove(page);
                window.set_visible_page(built.pages[visible >= 0 ? visible : 0]);
                for (const id of old.handlers)
                    settings.disconnect(id);
                old.handlers.length = 0;
                for (const done of old.cleanups.splice(0))
                    done();
                return GLib.SOURCE_REMOVE;
            });
        });
        window.connect('close-request', () => {
            if (idle !== 0)
                GLib.source_remove(idle);
            idle = 0;
            settings.disconnect(languageHandler);
            for (const id of built.handlers)
                settings.disconnect(id);
            built.handlers.length = 0;
            for (const done of built.cleanups.splice(0))
                done();
            return false;
        });
    }

    /** Builds the pages in the current language and adds them to the window; returns them and their handlers. */
    private build(window: Adw.PreferencesWindow, settings: Settings):
        {pages: Adw.PreferencesPage[]; handlers: number[]; cleanups: Array<() => void>} {
        const handlers: number[] = [];
        const cleanups: Array<() => void> = [];
        const narrow: Narrow = [];
        const pages = [
            this.videoPage(settings, handlers, narrow, cleanups), this.pausePage(settings, handlers, narrow),
            this.aboutPage(settings, handlers),
        ];

        // One banner per page (a widget cannot be shared); all follow the same renderer-status handler.
        const banners = pages.map(page => {
            const banner = new Adw.Banner({revealed: false, use_markup: false});
            page.set_banner(banner);
            return banner;
        });
        const updateBanner = (): void => {
            const notice = statusNotice(parseRendererStatus(
                settings.get_value('renderer-status').deepUnpack() as Record<string, string>));
            for (const banner of banners) {
                banner.set_title(notice?.title ?? '');
                banner.set_revealed(notice !== null);
            }
        };
        updateBanner();
        handlers.push(settings.connect('changed::renderer-status', updateBanner));

        // The Shell's prefs dialog requires window.visible_page after fillPreferencesWindow returns, so use the
        // standard add().
        for (const page of pages)
            window.add(page);
        // Narrow window (or a large scale factor): controls drop below their titles. Adw.Window cannot remove a
        // breakpoint, so a redraw adds a new one; the old one only holds setters of pages that are gone.
        const breakpoint = new Adw.Breakpoint({condition: Adw.BreakpointCondition.parse(`max-width: ${NARROW_SP}sp`)});
        for (const register of narrow)
            register(breakpoint);
        window.add_breakpoint(breakpoint);
        return {pages, handlers, cleanups};
    }

    private videoPage(settings: Settings, handlers: number[], narrow: Narrow, cleanups: Array<() => void>):
        Adw.PreferencesPage {
        const page = new Adw.PreferencesPage({title: _('Video'), icon_name: 'video-x-generic-symbolic'});
        const group = new Adw.PreferencesGroup({title: _('Video')});
        page.add(group);

        const choose = new Gtk.Button({label: _('Choose…')});
        const remove = new Gtk.Button({label: _('Remove')});
        const buttons = new Gtk.Box({spacing: 6});
        buttons.append(choose);
        buttons.append(remove);
        const {row: fileRow, subtitle: fileName} = adaptiveRow(_('Video file'), buttons, narrow);
        group.add(fileRow);
        narrow.push(bp => bp.add_setter(buttons, 'halign', Gtk.Align.START));
        const showFile = (): void => {
            const uri = settings.get_string('video-uri');
            let name = '';
            let full = '';
            if (uri !== '') {
                try {
                    const file = Gio.File.new_for_uri(uri);
                    name = file.get_basename() ?? '';
                    full = file.get_path() ?? uri;
                } catch {
                    name = '';
                }
            }
            fileName.set_label(name !== '' ? name : _('No video chosen'));
            fileName.set_tooltip_text(name !== '' ? full : null);
            remove.set_sensitive(uri !== '');
        };
        showFile();
        handlers.push(settings.connect('changed::video-uri', showFile));
        remove.connect('clicked', () => settings.set_string('video-uri', ''));
        choose.connect('clicked', () => chooseVideo(choose, uri => settings.set_string('video-uri', uri)));
        // The monitor list arrives later (D-Bus); the Sound row below takes it from here.
        let onMonitorCount: (n: number) => void = () => {};
        group.add(this.perMonitorRow(settings, handlers, cleanups, n => onMonitorCount(n)));

        const labels = fitLabels();
        const help = fitHelp();
        const fitGroup = toggleGroup(FIT_MODES.map(m => labels[m]), FIT_MODES.map(m => `${labels[m]}: ${help[m]}`));
        const {row: fitRow, subtitle: fitHelpLabel} = adaptiveRow(_('Scaling'), fitGroup, narrow);
        group.add(fitRow);
        const showFitHelp = (): void => {
            const mode = FIT_MODES[fitGroup.active];
            fitHelpLabel.set_label(mode ? help[mode] : '');
        };
        fitGroup.connect('notify::active', showFitHelp);
        bindToggleGroup(settings, 'fit-mode', fitGroup, FIT_MODES, s => s, handlers);
        showFitHelp();

        const ascii = new Adw.ExpanderRow({title: _('ASCII mode'), show_enable_switch: true});
        group.add(ascii);
        settings.bind('ascii-mode', ascii, 'enable-expansion', Gio.SettingsBindFlags.DEFAULT);
        const showAsciiStatus = (): void => {
            const status = parseRendererStatus(
                settings.get_value('renderer-status').deepUnpack() as Record<string, string>);
            ascii.set_subtitle(status.effectError !== '' ? _('The effect could not start; the video plays normally')
                : _('Draws the video as glowing characters. Uses noticeably more of the graphics card (GPU)'));
        };
        showAsciiStatus();
        handlers.push(settings.connect('changed::renderer-status', showAsciiStatus));
        ascii.add_row(adaptiveRow(_('Character size'),
            endLabeledSlider(settings, 'ascii-cell-size', ASCII_CELL_MIN, ASCII_CELL_MAX, _('Fine'), _('Large')), narrow).row);
        ascii.add_row(adaptiveRow(_('Glow'), endLabeledSlider(settings, 'ascii-glow', 0, 100, _('None'), _('Strong')),
            narrow).row);
        const darkCharacters = new Adw.SwitchRow({
            title: _('Characters in dark areas'), subtitle: _('When off, dark areas stay black'),
        });
        ascii.add_row(darkCharacters);
        settings.bind('ascii-dark-characters', darkCharacters, 'active', Gio.SettingsBindFlags.DEFAULT);

        const sound = new Adw.PreferencesGroup({title: _('Sound')});
        page.add(sound);
        const soundRow = new Adw.ExpanderRow({title: _('Play the video\'s sound'), show_enable_switch: true});
        sound.add(soundRow);
        settings.bind('sound-enabled', soundRow, 'enable-expansion', Gio.SettingsBindFlags.DEFAULT);
        const showTrack = (): void => {
            const status = parseRendererStatus(
                settings.get_value('renderer-status').deepUnpack() as Record<string, string>);
            soundRow.set_subtitle(status.audioTrack === false ? _('This video has no sound')
                : severalMonitors ? _('The sound comes from the primary monitor\'s video') : '');
        };
        let severalMonitors = false;
        onMonitorCount = n => {
            severalMonitors = n >= 2;
            showTrack();
        };
        showTrack();
        handlers.push(settings.connect('changed::renderer-status', showTrack));

        const scale = new Gtk.Scale({
            orientation: Gtk.Orientation.HORIZONTAL, hexpand: true, draw_value: false,
            adjustment: new Gtk.Adjustment({lower: 0, upper: 100, step_increment: 1, page_increment: 10}),
            digits: 0, round_digits: 0,
        });
        const percent = new Gtk.Label({xalign: 1, width_chars: 4, css_classes: ['dim-label']});
        const volume = new Gtk.Box({spacing: 12, hexpand: true});
        volume.append(scale);
        volume.append(percent);
        const showPercent = (): void => percent.set_label(`${Math.round(scale.get_value())}%`);
        scale.adjustment.connect('value-changed', showPercent);
        settings.bind('sound-volume', scale.adjustment, 'value', Gio.SettingsBindFlags.DEFAULT);
        showPercent();
        soundRow.add_row(adaptiveRow(_('Volume'), volume, narrow).row);

        const muteOther = new Adw.SwitchRow({
            title: _('Mute when another app plays sound'), subtitle: _('Music, videos in the browser and other players'),
        });
        soundRow.add_row(muteOther);
        settings.bind('mute-with-other-audio', muteOther, 'active', Gio.SettingsBindFlags.DEFAULT);

        // Only the live overview keeps the sound: a paused overview is already silent.
        const muteOverview = new Adw.SwitchRow({title: _('Mute in the overview')});
        soundRow.add_row(muteOverview);
        settings.bind('mute-in-overview', muteOverview, 'active', Gio.SettingsBindFlags.DEFAULT);
        const syncMuteOverview = (): void => {
            const live = !settings.get_boolean('pause-in-overview');
            muteOverview.set_sensitive(live);
            muteOverview.set_subtitle(live ? '' : _('The video already pauses in the overview'));
        };
        syncMuteOverview();
        handlers.push(settings.connect('changed::pause-in-overview', syncMuteOverview));

        // Outside the expander: it collapses with the sound off, which is the usual state after a login or unlock.
        const soundAtStart = new Adw.SwitchRow({
            title: _('Play sound after login or unlock'),
            subtitle: _('When off, the video comes back silent when you turn on the computer or unlock the screen'),
        });
        sound.add(soundAtStart);
        settings.bind('sound-at-session-start', soundAtStart, 'active', Gio.SettingsBindFlags.DEFAULT);

        const panel = new Adw.PreferencesGroup({title: _('Panel')});
        page.add(panel);
        const button = new Adw.ExpanderRow({title: _('Show button in the top bar'), show_enable_switch: true});
        panel.add(button);
        settings.bind('show-panel-button', button, 'enable-expansion', Gio.SettingsBindFlags.DEFAULT);
        button.add_row(choiceRow(settings, 'panel-button-box', _('Bar region'), boxLabels(), boxHelp(),
            BOX_VALUES, s => s, handlers, narrow));
        button.add_row(choiceRow(settings, 'panel-button-edge', _('Position in the region'), edgeLabels(), edgeHelp(),
            EDGE_VALUES, s => s, handlers, narrow));

        // Collapsed by default: technical options stay out of the way until someone looks for them.
        const advancedGroup = new Adw.PreferencesGroup();
        page.add(advancedGroup);
        const advanced = new Adw.ExpanderRow({title: _('Advanced')});
        advancedGroup.add(advanced);
        const offload = new Adw.SwitchRow({
            title: _('Save CPU'),
            subtitle: _('The video may stutter for an instant when the overview or the app grid opens'),
        });
        advanced.add_row(offload);
        settings.bind('graphics-offload', offload, 'active', Gio.SettingsBindFlags.DEFAULT);
        // ASCII frames are GL textures, not DMA-BUFs, so offload cannot engage while the effect runs.
        const offloadHelp = offload.subtitle ?? '';
        const syncOffload = (): void => {
            const ascii = settings.get_boolean('ascii-mode');
            offload.set_sensitive(!ascii);
            offload.set_subtitle(ascii ? _('No effect while ASCII mode is on') : offloadHelp);
        };
        syncOffload();
        handlers.push(settings.connect('changed::ascii-mode', syncOffload));
        return page;
    }

    /**
     * "Per monitor": one row per monitor in use other than the primary, choosing between the main video, no video or a file of its own
     * (setting monitor-videos, keyed by the monitor id the extension computes). Shown only with two or more
     * monitors; the list follows Mutter's DisplayConfig, so plugging a monitor in adds its row.
     */
    private perMonitorRow(settings: Settings, handlers: number[], cleanups: Array<() => void>,
        onCount: (monitors: number) => void): Adw.ExpanderRow {
        const expander = new Adw.ExpanderRow({title: _('Per monitor'), subtitle: _('The primary monitor plays the file above'),
            visible: false});
        let rows: Adw.ComboRow[] = [];
        let monitors: DisplayMonitor[] = [];
        let closed = false;
        let updating = false;
        let idle = 0;

        const choices = (): Record<string, string> =>
            ({...(settings.get_value('monitor-videos').deepUnpack() as Record<string, string>)});
        const save = (id: string, value: string | null): void => {
            const all = choices();
            if (value === null)
                delete all[id];
            else
                all[id] = value;
            settings.set_value('monitor-videos', new GLib.Variant('a{ss}', all));
        };
        const fileName = (uri: string): string => {
            try {
                return Gio.File.new_for_uri(uri).get_basename() ?? uri;
            } catch {
                return uri;
            }
        };
        // Items: main video, no video, choose a file, then the monitor's own file when it has one.
        const fill = (row: Adw.ComboRow, choice: string | undefined): void => {
            updating = true;
            const items = [_('Same as main video'), _('No video'), _('Choose file…')];
            const own = choice !== undefined && choice !== 'none';
            if (own)
                items.push(fileName(choice));
            row.set_model(Gtk.StringList.new(items));
            row.set_selected(choice === undefined ? 0 : own ? 3 : 1);
            row.set_tooltip_text(own ? choice : null);
            updating = false;
        };
        const refresh = (): void => {
            const all = choices();
            rows.forEach((row, i) => fill(row, all[monitors[i].id]));
        };
        // Model swaps wait for idle: a change can come from the combo's own selection handler.
        const refreshSoon = (): void => {
            if (idle !== 0 || closed)
                return;
            idle = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                idle = 0;
                refresh();
                return GLib.SOURCE_REMOVE;
            });
        };
        const render = (list: DisplayMonitor[]): void => {
            for (const row of rows)
                expander.remove(row);
            // The primary always plays the main video file: only the other monitors get a row.
            monitors = list.filter(m => !m.primary);
            rows = monitors.map(m => {
                const row = new Adw.ComboRow({title: m.name});
                row.connect('notify::selected', () => {
                    if (updating)
                        return;
                    const picked = row.get_selected();
                    if (picked === 0)
                        save(m.id, null);
                    else if (picked === 1)
                        save(m.id, 'none');
                    else if (picked === 2)
                        chooseVideo(row, uri => {
                            save(m.id, uri);
                            // The same file again changes no setting: put the row back on it anyway.
                            refreshSoon();
                        }, refreshSoon);
                });
                expander.add_row(row);
                return row;
            });
            refresh();
            expander.set_visible(list.length >= 2);
            onCount(list.length);
        };
        const load = (): void => {
            Gio.DBus.session.call('org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig',
                'org.gnome.Mutter.DisplayConfig', 'GetCurrentState', null, null, Gio.DBusCallFlags.NONE, -1, null,
                (conn, res) => {
                    if (closed)
                        return;
                    try {
                        render(parseDisplayState(conn!.call_finish(res).deepUnpack()));
                    } catch (e) {
                        console.warn(`[mabel-prefs] monitor list: ${e}`);
                        render([]);
                    }
                });
        };
        const showSensitive = (): void => expander.set_sensitive(settings.get_string('video-uri') !== '');

        const signal = Gio.DBus.session.signal_subscribe('org.gnome.Mutter.DisplayConfig',
            'org.gnome.Mutter.DisplayConfig', 'MonitorsChanged', '/org/gnome/Mutter/DisplayConfig', null,
            Gio.DBusSignalFlags.NONE, () => load());
        cleanups.push(() => {
            closed = true;
            Gio.DBus.session.signal_unsubscribe(signal);
            if (idle !== 0)
                GLib.source_remove(idle);
            idle = 0;
        });
        handlers.push(settings.connect('changed::monitor-videos', refreshSoon));
        handlers.push(settings.connect('changed::video-uri', showSensitive));
        showSensitive();
        load();
        return expander;
    }

    private pausePage(settings: Settings, handlers: number[], narrow: Narrow): Adw.PreferencesPage {
        const page = new Adw.PreferencesPage({title: _('Pausing'), icon_name: 'media-playback-pause-symbolic'});

        const windows = new Adw.PreferencesGroup({title: _('Windows')});
        page.add(windows);
        windows.add(choiceRow(settings, 'pause-on-windows', _('Pause when there is a window'), windowLabels(),
            windowHelp(), WINDOW_PAUSE_MODES, s => s, handlers, narrow));

        const energy = new Adw.PreferencesGroup({title: _('Power')});
        page.add(energy);
        const battery = new Adw.ExpanderRow({title: _('Pause on battery'), show_enable_switch: true});
        energy.add(battery);
        settings.bind('pause-on-battery', battery, 'enable-expansion', Gio.SettingsBindFlags.DEFAULT);
        const modeGroup = toggleGroup(batteryLabels(), batteryLabels());
        battery.add_row(adaptiveRow(_('When'), modeGroup, narrow).row);
        bindToggleGroup(settings, 'battery-pause-mode', modeGroup, BATTERY_PAUSE_MODES, parseBatteryPauseMode, handlers);
        const threshold = spinRow(_('Threshold (%)'), 5, 95);
        battery.add_row(threshold);
        settings.bind('battery-threshold', threshold, 'value', Gio.SettingsBindFlags.DEFAULT);
        const syncThreshold = (): void => threshold.set_sensitive(
            parseBatteryPauseMode(settings.get_string('battery-pause-mode')) === 'below');
        syncThreshold();
        handlers.push(settings.connect('changed::battery-pause-mode', syncThreshold));

        const saver = new Adw.SwitchRow({
            title: _('Pause in Power Saver mode'), subtitle: _('Power mode in the quick settings menu'),
        });
        energy.add(saver);
        settings.bind('pause-on-power-saver', saver, 'active', Gio.SettingsBindFlags.DEFAULT);

        const other = new Adw.PreferencesGroup({title: _('Other')});
        page.add(other);
        other.add(boolChoiceRow(settings, 'pause-in-overview', _('In the overview'),
            [_('Pause and show a frame'), _('Show the video live')],
            ['', _('Uses more resources while the overview is open')], handlers, narrow));
        const corners = boolChoiceRow(settings, 'overview-rounded-corners', _('Video corners'),
            [_('Rounded'), _('Square')], [_('Rounded corners use a little more GPU'), ''], handlers, narrow);
        other.add(corners);
        const syncCorners = (): void => corners.set_visible(!settings.get_boolean('pause-in-overview'));
        syncCorners();
        handlers.push(settings.connect('changed::pause-in-overview', syncCorners));
        other.add(choiceRow(settings, 'resume-mode', _('On resume'), resumeLabels(), resumeHelp(),
            RESUME_MODES, s => parseResumeMode(s), handlers, narrow));
        const minutes = spinRow(_('Start over after (min)'), 1, 120);
        other.add(minutes);
        settings.bind('restart-after-minutes', minutes, 'value', Gio.SettingsBindFlags.DEFAULT);
        const syncMinutes = (): void => minutes.set_visible(
            parseResumeMode(settings.get_string('resume-mode')) === 'restart');
        syncMinutes();
        handlers.push(settings.connect('changed::resume-mode', syncMinutes));
        return page;
    }

    private aboutPage(settings: Settings, handlers: number[]): Adw.PreferencesPage {
        const page = new Adw.PreferencesPage({title: _('About'), icon_name: 'help-about-symbolic'});
        const group = new Adw.PreferencesGroup({
            title: this.metadata.name,
            description: _('Mabel Ain\'t Boring Everyday Look: animated video wallpapers for GNOME Shell.'),
        });
        page.add(group);

        // '' follows the system; each translation is listed by its own name, so anyone can find theirs.
        const languages = listLanguages(this.dir.get_child('po'));
        const codes = ['', ...languages.map(l => l.code)];
        const language = new Adw.ComboRow({
            title: _('Language'),
            model: Gtk.StringList.new([_('System language'), ...languages.map(l => l.name)]),
        });
        group.add(language);
        const fromSettings = (): void => {
            const i = codes.indexOf(settings.get_string('language'));
            const want = i >= 0 ? i : 0;
            if (language.selected !== want)
                language.set_selected(want);
        };
        fromSettings();
        handlers.push(settings.connect('changed::language', fromSettings));
        language.connect('notify::selected', () => {
            const code = codes[language.selected];
            if (code !== undefined && settings.get_string('language') !== code)
                settings.set_string('language', code);
        });

        const meta = this.metadata as unknown as Record<string, unknown>;
        const version = String(meta['version-name'] ?? meta['version'] ?? _('development'));
        group.add(new Adw.ActionRow({title: _('Version'), subtitle: version}));
        group.add(new Adw.ActionRow({title: _('License'), subtitle: 'GPL-2.0-or-later'}));

        const url = typeof meta['url'] === 'string' ? meta['url'] : '';
        if (url !== '') {
            const repo = new Adw.ActionRow({title: _('Source code'), subtitle: url, activatable: true});
            repo.add_suffix(new Gtk.Image({icon_name: 'adw-external-link-symbolic'}));
            repo.connect('activated', () => {
                const root = repo.get_root();
                new Gtk.UriLauncher({uri: url}).launch(root instanceof Gtk.Window ? root : null, null, (l, res) => {
                    try {
                        l!.launch_finish(res);
                    } catch (e) {
                        console.error(`[mabel-prefs] cannot open ${url}: ${String(e)}`);
                    }
                });
            });
            group.add(repo);
        }

        const logs = new Adw.ActionRow({
            title: _('Copy logs for a bug report'),
            subtitle: _('Review them before posting: personal details are removed, but check anyway'),
            activatable: true,
        });
        logs.add_suffix(new Gtk.Image({icon_name: 'go-next-symbolic'}));
        logs.connect('activated', () => this.showLogsDialog(logs, version, settings.get_string('video-uri')));
        group.add(logs);
        return page;
    }

    /** Shows Mabel's redacted logs for review; only what the user sees (and maybe edits) is copied. */
    private showLogsDialog(parent: Gtk.Widget, version: string, videoUri: string): void {
        const buffer = new Gtk.TextBuffer({text: _('Reading the logs…')});
        const view = new Gtk.TextView({
            buffer, monospace: true, wrap_mode: Gtk.WrapMode.WORD_CHAR,
            top_margin: 12, bottom_margin: 12, left_margin: 12, right_margin: 12,
        });
        const toasts = new Adw.ToastOverlay({
            child: new Gtk.ScrolledWindow({child: view, vexpand: true, hexpand: true}),
        });
        const copy = new Gtk.Button({label: _('Copy'), sensitive: false, css_classes: ['suggested-action']});
        const bottom = new Gtk.Box({spacing: 12, margin_top: 6, margin_bottom: 6, margin_start: 12, margin_end: 12});
        bottom.append(new Gtk.Label({label: _('Review before posting.'), hexpand: true, xalign: 0, wrap: true}));
        bottom.append(copy);
        const toolbar = new Adw.ToolbarView({content: toasts});
        toolbar.add_top_bar(new Adw.HeaderBar());
        toolbar.add_bottom_bar(bottom);
        const dialog = new Adw.Dialog({
            title: _('Logs for a bug report'), child: toolbar, content_width: 640, content_height: 520,
        });

        copy.connect('clicked', () => {
            dialog.get_clipboard().set(buffer.text);
            toasts.add_toast(new Adw.Toast({title: _('Copied')}));
        });
        // The read is async: a dialog closed before it finishes must not be touched.
        let open = true;
        dialog.connect('closed', () => {
            open = false;
        });
        readMabelEntries().then(entries => {
            if (!open)
                return;
            buffer.set_text(redact(formatReport(readHeader(version, PACKAGE_VERSION), entries), redactContext(videoUri)), -1);
            copy.set_sensitive(true);
        }).catch((e: unknown) => {
            if (open)
                buffer.set_text(`${_('Couldn\'t read the logs')}\n${e instanceof Error ? e.message : String(e)}`, -1);
        });
        dialog.present(parent);
    }
}
