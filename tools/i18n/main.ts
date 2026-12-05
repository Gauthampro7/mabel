// Writes po/mabel.pot from the sources. Run through tools/update-po.sh from the repository root.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {extractMessages, renderPot} from './extract.js';
import {readSources} from './sources.js';

const root = Gio.File.new_for_path(GLib.get_current_dir());
const pot = renderPot(extractMessages(readSources(root.get_child('src'), 'src')));
GLib.mkdir_with_parents(root.get_child('po').get_path()!, 0o755);
root.get_child('po').get_child('mabel.pot').replace_contents(new TextEncoder().encode(pot), null, false,
    Gio.FileCreateFlags.NONE, null);
print('wrote po/mabel.pot');
