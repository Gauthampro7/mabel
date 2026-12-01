import Gtk from 'gi://Gtk?version=4.0';

// Must be the first import of main.ts. Meta.WaylandClient hands us the Wayland connection as fd 3
// plus WAYLAND_SOCKET=3. Connecting (Gtk.init) makes libwayland set FD_CLOEXEC on that fd and unset
// the variable. Before that, any child (e.g. the gst-plugin-scanner that Gst.init runs with a cold
// registry) inherits both, and the scanner hijacked our connection, so the renderer hung.
Gtk.init();
