import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import Pango from 'gi://Pango';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import {FIT_MODES, type FitMode} from './common/fit-mode.js';
import {parseRendererStatus, statusNotice} from './common/renderer-status.js';
import {WINDOW_PAUSE_MODES, BATTERY_PAUSE_MODES, parseBatteryPauseMode} from './core/pause-policy.js';
import {parseResumeMode} from './core/resume-clock.js';

type Settings = Gio.Settings;

const FIT_LABELS: Record<FitMode, string> = {fill: 'Preencher', fit: 'Ajustar', stretch: 'Esticar', original: 'Original'};
const FIT_HELP: Record<FitMode, string> = {
    fill: 'Cobre a tela e corta as bordas',
    fit: 'Vídeo inteiro, com faixas pretas',
    stretch: 'Deforma o vídeo para cobrir a tela',
    original: 'Tamanho real, centralizado, sem ampliar',
};
const WINDOW_LABELS = ['Nunca', 'Em tela cheia', 'Maximizada ou em tela cheia', 'Com foco no monitor'];
const WINDOW_HELP = [
    'O vídeo nunca pausa por causa de janelas',
    'Pausa quando uma janela está em tela cheia no monitor',
    'Pausa com janela maximizada ou em tela cheia no monitor',
    'Pausa também quando a janela em foco está no monitor',
];
const RESUME_HELP = [
    'O vídeo continua de onde parou',
    'Recomeça do início se ficou pausado mais que o tempo abaixo',
];
// Below this width the Corte toggles no longer fit beside their title (measured headless, see docs/pitfalls.md).
const NARROW_SP = 560;
const BATTERY_LABELS = ['Sempre', 'Abaixo de'];
const RESUME_LABELS = ['Continuar de onde parou', 'Recomeçar do início'];
const RESUME_MODES = ['continue', 'restart'] as const;
const BOX_VALUES = ['left', 'center', 'right'] as const;
const BOX_LABELS = ['Esquerda', 'Meio', 'Direita'];
const BOX_HELP = ['Junto ao botão Atividades', 'Junto ao relógio', 'Junto aos ícones de rede, som e bateria'];
const EDGE_VALUES = ['start', 'end'] as const;
const EDGE_LABELS = ['Mais à esquerda', 'Mais à direita'];
const EDGE_HELP = ['Primeiro ícone da região', 'Último ícone da região'];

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

/**
 * A choice among `labels` bound to a string setting, as a Gtk.DropDown inside an adaptive row. The drop-down
 * is as wide as its longest option, so the chosen value is always shown in full; the tooltip repeats it.
 * (An Adw.ComboRow ellipsizes its value next to a long subtitle, even in a wide window.)
 */
function choiceRow(settings: Settings, key: string, title: string, labels: readonly string[], help: readonly string[],
    values: readonly string[], parse: (s: string) => string, handlers: number[], narrow: Narrow): Gtk.Widget {
    const drop = new Gtk.DropDown({model: Gtk.StringList.new([...labels])});
    drop.set_list_factory(menuFactory(drop));
    const {row, subtitle} = adaptiveRow(title, drop, narrow);
    const show = (): void => {
        subtitle.set_label(help[drop.selected] ?? '');
        drop.set_tooltip_text(labels[drop.selected] ?? null);
    };
    drop.connect('notify::selected', show);
    bindDropDown(settings, key, drop, values, parse, handlers);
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
        const handlers: number[] = [];

        const narrow: Narrow = [];
        const pages = [this.videoPage(settings, handlers, narrow), this.pausePage(settings, handlers, narrow), this.aboutPage()];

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

        // The Shell's prefs dialog requires window.visible_page after this returns, so use the standard add().
        for (const page of pages)
            window.add(page);
        // Narrow window (or a large scale factor): controls drop below their titles.
        const breakpoint = new Adw.Breakpoint({condition: Adw.BreakpointCondition.parse(`max-width: ${NARROW_SP}sp`)});
        for (const register of narrow)
            register(breakpoint);
        window.add_breakpoint(breakpoint);
        window.set_default_size(600, 640);
        window.connect('close-request', () => {
            for (const id of handlers)
                settings.disconnect(id);
            handlers.length = 0;
            return false;
        });
    }

    private videoPage(settings: Settings, handlers: number[], narrow: Narrow): Adw.PreferencesPage {
        const page = new Adw.PreferencesPage({title: 'Vídeo', icon_name: 'video-x-generic-symbolic'});
        const group = new Adw.PreferencesGroup({title: 'Vídeo'});
        page.add(group);

        const choose = new Gtk.Button({label: 'Escolher…'});
        const remove = new Gtk.Button({label: 'Remover'});
        const buttons = new Gtk.Box({spacing: 6});
        buttons.append(choose);
        buttons.append(remove);
        const {row: fileRow, subtitle: fileName} = adaptiveRow('Arquivo de vídeo', buttons, narrow);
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
            fileName.set_label(name !== '' ? name : 'Nenhum vídeo escolhido');
            fileName.set_tooltip_text(name !== '' ? full : null);
            remove.set_sensitive(uri !== '');
        };
        showFile();
        handlers.push(settings.connect('changed::video-uri', showFile));
        remove.connect('clicked', () => settings.set_string('video-uri', ''));
        choose.connect('clicked', () => {
            const filter = new Gtk.FileFilter({name: 'Vídeos'});
            for (const t of ['video/mp4', 'video/webm', 'video/x-matroska'])
                filter.add_mime_type(t);
            const filters = new Gio.ListStore({item_type: Gtk.FileFilter.$gtype});
            filters.append(filter);
            const dialog = new Gtk.FileDialog({title: 'Escolha um vídeo', filters, default_filter: filter});
            const parent = choose.get_root() as Gtk.Window | null;
            dialog.open(parent, null, (_d, res) => {
                try {
                    const file = dialog.open_finish(res);
                    if (file)
                        settings.set_string('video-uri', file.get_uri());
                } catch (e) {
                    // Cancelling the dialog is not an error.
                    if (!(e instanceof GLib.Error && e.matches(Gtk.DialogError, Gtk.DialogError.DISMISSED)))
                        console.error(`[mabel-prefs] ${e}`);
                }
            });
        });

        const fitGroup = toggleGroup(FIT_MODES.map(m => FIT_LABELS[m]),
            FIT_MODES.map(m => `${FIT_LABELS[m]}: ${FIT_HELP[m]}`));
        const {row: fitRow, subtitle: fitHelp} = adaptiveRow('Corte', fitGroup, narrow);
        group.add(fitRow);
        const showFitHelp = (): void => {
            const mode = FIT_MODES[fitGroup.active];
            fitHelp.set_label(mode ? FIT_HELP[mode] : '');
        };
        fitGroup.connect('notify::active', showFitHelp);
        bindToggleGroup(settings, 'fit-mode', fitGroup, FIT_MODES, s => s, handlers);
        showFitHelp();

        const sound = new Adw.PreferencesGroup({title: 'Som'});
        page.add(sound);
        const soundRow = new Adw.ExpanderRow({title: 'Tocar o som do vídeo', show_enable_switch: true});
        sound.add(soundRow);
        settings.bind('sound-enabled', soundRow, 'enable-expansion', Gio.SettingsBindFlags.DEFAULT);
        const showTrack = (): void => {
            const status = parseRendererStatus(
                settings.get_value('renderer-status').deepUnpack() as Record<string, string>);
            soundRow.set_subtitle(status.audioTrack === false ? 'Este vídeo não tem som' : '');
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
        soundRow.add_row(adaptiveRow('Volume', volume, narrow).row);

        const muteOther = new Adw.SwitchRow({
            title: 'Silenciar quando outro app toca som', subtitle: 'Músicas, vídeos no navegador e outros players',
        });
        soundRow.add_row(muteOther);
        settings.bind('mute-with-other-audio', muteOther, 'active', Gio.SettingsBindFlags.DEFAULT);

        const panel = new Adw.PreferencesGroup({title: 'Painel'});
        page.add(panel);
        const button = new Adw.ExpanderRow({title: 'Mostrar botão na barra de cima', show_enable_switch: true});
        panel.add(button);
        settings.bind('show-panel-button', button, 'enable-expansion', Gio.SettingsBindFlags.DEFAULT);
        button.add_row(choiceRow(settings, 'panel-button-box', 'Região da barra', BOX_LABELS, BOX_HELP,
            BOX_VALUES, s => s, handlers, narrow));
        button.add_row(choiceRow(settings, 'panel-button-edge', 'Posição na região', EDGE_LABELS, EDGE_HELP,
            EDGE_VALUES, s => s, handlers, narrow));
        return page;
    }

    private pausePage(settings: Settings, handlers: number[], narrow: Narrow): Adw.PreferencesPage {
        const page = new Adw.PreferencesPage({title: 'Pausa', icon_name: 'media-playback-pause-symbolic'});

        const windows = new Adw.PreferencesGroup({title: 'Janelas'});
        page.add(windows);
        windows.add(choiceRow(settings, 'pause-on-windows', 'Pausar quando houver janela', WINDOW_LABELS,
            WINDOW_HELP, WINDOW_PAUSE_MODES, s => s, handlers, narrow));

        const energy = new Adw.PreferencesGroup({title: 'Energia'});
        page.add(energy);
        const battery = new Adw.ExpanderRow({title: 'Pausar na bateria', show_enable_switch: true});
        energy.add(battery);
        settings.bind('pause-on-battery', battery, 'enable-expansion', Gio.SettingsBindFlags.DEFAULT);
        const modeGroup = toggleGroup(BATTERY_LABELS, BATTERY_LABELS);
        battery.add_row(adaptiveRow('Quando', modeGroup, narrow).row);
        bindToggleGroup(settings, 'battery-pause-mode', modeGroup, BATTERY_PAUSE_MODES, parseBatteryPauseMode, handlers);
        const threshold = spinRow('Limite (%)', 5, 95);
        battery.add_row(threshold);
        settings.bind('battery-threshold', threshold, 'value', Gio.SettingsBindFlags.DEFAULT);
        const syncThreshold = (): void => threshold.set_sensitive(
            parseBatteryPauseMode(settings.get_string('battery-pause-mode')) === 'below');
        syncThreshold();
        handlers.push(settings.connect('changed::battery-pause-mode', syncThreshold));

        const saver = new Adw.SwitchRow({title: 'Pausar no modo Economia', subtitle: 'Perfil de energia do menu rápido'});
        energy.add(saver);
        settings.bind('pause-on-power-saver', saver, 'active', Gio.SettingsBindFlags.DEFAULT);

        const other = new Adw.PreferencesGroup({title: 'Outros'});
        page.add(other);
        const overview = new Adw.SwitchRow({title: 'Pausar na Visão Geral'});
        other.add(overview);
        settings.bind('pause-in-overview', overview, 'active', Gio.SettingsBindFlags.DEFAULT);
        other.add(choiceRow(settings, 'resume-mode', 'Ao retomar', RESUME_LABELS, RESUME_HELP,
            RESUME_MODES, s => parseResumeMode(s), handlers, narrow));
        const minutes = spinRow('Recomeçar após (min)', 1, 120);
        other.add(minutes);
        settings.bind('restart-after-minutes', minutes, 'value', Gio.SettingsBindFlags.DEFAULT);
        const syncMinutes = (): void => minutes.set_visible(
            parseResumeMode(settings.get_string('resume-mode')) === 'restart');
        syncMinutes();
        handlers.push(settings.connect('changed::resume-mode', syncMinutes));
        return page;
    }

    private aboutPage(): Adw.PreferencesPage {
        const page = new Adw.PreferencesPage({title: 'Sobre', icon_name: 'help-about-symbolic'});
        const group = new Adw.PreferencesGroup({title: this.metadata.name, description: this.metadata.description});
        page.add(group);
        const meta = this.metadata as unknown as Record<string, unknown>;
        const version = String(meta['version-name'] ?? meta['version'] ?? 'desenvolvimento');
        group.add(new Adw.ActionRow({title: 'Versão', subtitle: version}));
        group.add(new Adw.ActionRow({title: 'Licença', subtitle: 'GPL-2.0-or-later'}));
        return page;
    }
}
