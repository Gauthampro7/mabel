// Loose typings for Shell resources used by the probe (test-only).
declare module 'resource:///org/gnome/shell/ui/main.js' {
    export const layoutManager: {startInitialized: boolean; getWorkAreaForMonitor(i: number): unknown};
    export const overview: {
        visible: boolean; animationInProgress?: boolean;
        show(): void; hide(): void; connect(signal: string, cb: () => void): number; disconnect(id: number): void;
    };
    export const extensionManager: {
        enableExtension(uuid: string): boolean;
        disableExtension(uuid: string): boolean;
    };
}
