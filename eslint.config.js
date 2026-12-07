import tseslint from 'typescript-eslint';

const shellGi = ['gi://Meta*', 'gi://Shell*', 'gi://Clutter*', 'gi://St*', 'gi://Mtk*'];
const shellRestricted = [
    {group: shellGi, message: 'Shell/Mutter APIs are only allowed in src/compat/.'},
    {group: ['resource:///org/gnome/shell/*'], message: 'Shell internals are only allowed in src/compat/.'},
];
const rendererRestricted = [
    {group: ['gi://Gst', 'gi://Gst*', 'gi://Gtk', 'gi://Gtk*', 'gi://Gdk', 'gi://Gdk*'], message: 'GStreamer/GTK/GDK are only allowed in src/renderer/.'},
];

export default tseslint.config(
    {ignores: ['build/**', 'node_modules/**', 'spikes/**', '.sandbox/**', 'formulawall/**']},
    ...tseslint.configs.recommended,
    {
        // Boundaries apply to the extension sources only; tests may import anything.
        files: ['src/**/*.ts'],
        ignores: ['src/compat/**', 'src/renderer/**', 'src/extension.ts', 'src/prefs.ts'],
        rules: {'no-restricted-imports': ['error', {patterns: [...shellRestricted, ...rendererRestricted]}]},
    },
    {
        // The Shell global is only reachable through src/compat/.
        files: ['src/**/*.ts'],
        ignores: ['src/compat/**'],
        rules: {'no-restricted-globals': ['error', {name: 'global', message: 'The Shell global is only allowed in src/compat/.'}]},
    },
    {
        files: ['src/compat/**/*.ts'],
        rules: {'no-restricted-imports': ['error', {patterns: rendererRestricted}]},
    },
    {
        files: ['src/renderer/**/*.ts'],
        rules: {'no-restricted-imports': ['error', {patterns: shellRestricted}]},
    },
    {
        // extension.ts may import only the Shell's extension API; nothing else restricted.
        files: ['src/extension.ts'],
        rules: {'no-restricted-imports': ['error', {patterns: [
            {group: shellGi, message: 'Use src/compat/ for Shell/Mutter APIs.'},
            {
                regex: '^resource:///org/gnome/shell/(?!extensions/extension\\.js$)',
                message: 'Only resource:///org/gnome/shell/extensions/extension.js is allowed here.',
            },
            ...rendererRestricted,
        ]}]},
    },
    {
        // The preferences window runs in its own process (gnome-shell-extension-prefs): GTK/Adw allowed, Shell not.
        files: ['src/prefs.ts'],
        rules: {'no-restricted-imports': ['error', {patterns: [
            {group: shellGi, message: 'Shell/Mutter APIs are only allowed in src/compat/.'},
            // caseSensitive: a glob/regex is case-insensitive by default and would also match .../Shell/Extensions/js/extensions/prefs.js.
            {regex: '^resource:///org/gnome/shell/', caseSensitive: true, message: 'Shell internals are only allowed in src/compat/.'},
            {group: ['gi://Gst', 'gi://Gst*'], message: 'GStreamer is only allowed in src/renderer/.'},
        ]}]},
    },
    {
        // Relative imports must carry the .js suffix.
        files: ['src/**/*.ts', 'tests/**/*.ts'],
        rules: {'no-restricted-syntax': ['error', {
            selector: ['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration']
                .map(t => `${t}[source.value=/^\\.\\.?\\/.*(?<!\\.js)$/]`).join(', '),
            message: 'Relative imports must end in .js.',
        }]},
    },
);
