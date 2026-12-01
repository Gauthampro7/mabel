import {PACKAGE_VERSION} from 'resource:///org/gnome/shell/misc/config.js';
import type {Logger} from '../common/log.js';
import {Gnome51Compat} from './gnome51/index.js';
import type {ShellCompat} from './shell-compat.js';

export type {PanelActions, PanelButton, PanelPlacement, ShellCompat} from './shell-compat.js';

export function selectCompat(shellVersion: string, log: Logger): ShellCompat {
    const major = parseInt(shellVersion.split('.')[0] ?? '', 10);
    if (major === 51)
        return new Gnome51Compat(log);
    throw new Error(`[mabel] GNOME Shell ${shellVersion} não suportado`);
}

export function shellVersion(): string {
    return PACKAGE_VERSION;
}
