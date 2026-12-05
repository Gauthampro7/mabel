// The prefs process serves the Shell's config module under its own resource path; @girs only declares the Shell's.
declare module 'resource:///org/gnome/Shell/Extensions/js/misc/config.js' {
    export * from '@girs/gnome-shell/misc/config';
}
