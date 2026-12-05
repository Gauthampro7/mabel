/**
 * Add `flag` to a comma-separated GDK_DEBUG value, keeping whatever was already set (so a developer's
 * own GDK_DEBUG=offload still works) and never duplicating it.
 */
export function withGdkDebugFlag(current: string | null, flag: string): string {
    const flags = (current ?? '').split(',').map(f => f.trim()).filter(f => f !== '');
    if (!flags.includes(flag))
        flags.push(flag);
    return flags.join(',');
}
