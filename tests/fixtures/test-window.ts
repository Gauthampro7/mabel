// Plain GTK4 window used by the Shell integration test as an "ordinary application".
import Gtk from 'gi://Gtk?version=4.0';
import Gio from 'gi://Gio';
import System from 'system';

const app = new Gtk.Application({
    application_id: 'io.github.mabel.TestWindow',
    flags: Gio.ApplicationFlags.NON_UNIQUE,
});
app.connect('activate', () => {
    const win = new Gtk.ApplicationWindow({application: app, title: 'mabel-test-window'});
    win.set_default_size(640, 480);
    win.present();
});
app.run([System.programInvocationName]);
