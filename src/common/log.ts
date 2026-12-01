export interface Logger {
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
}

export function makeLogger(prefix: string): Logger {
    return {
        info: msg => console.log(`${prefix} ${msg}`),
        warn: msg => console.warn(`${prefix} ${msg}`),
        error: msg => console.error(`${prefix} ${msg}`),
    };
}
