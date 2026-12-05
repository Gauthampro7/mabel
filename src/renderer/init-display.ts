import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import {withGdkDebugFlag} from './gdk-debug.js';

// GTK 4.24 binds the compositor's wp_color_manager_v1 only with GDK_DEBUG=color-mgmt. Without it,
// GraphicsOffload refuses the decoder's BT.709 NV12 textures ("non-default color state") and GTK
// composites every video frame itself. GDK reads the variable when it initializes, so set it first.
GLib.setenv('GDK_DEBUG', withGdkDebugFlag(GLib.getenv('GDK_DEBUG'), 'color-mgmt'), true);

// Must be the first import of main.ts. Meta.WaylandClient hands us the Wayland connection as fd 3
// plus WAYLAND_SOCKET=3. Connecting (Gtk.init) makes libwayland set FD_CLOEXEC on that fd and unset
// the variable. Before that, any child (e.g. the gst-plugin-scanner that Gst.init runs with a cold
// registry) inherits both, and the scanner hijacked our connection, so the renderer hung.
Gtk.init();
