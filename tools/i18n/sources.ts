import Gio from 'gi://Gio';
import type {SourceFile} from './extract.js';

/** Every .ts file under dir, with paths relative to the repository (prefix + '/' + relative path). */
export function readSources(dir: Gio.File, prefix: string): SourceFile[] {
    const files: SourceFile[] = [];
    const en = dir.enumerate_children('standard::name,standard::type', Gio.FileQueryInfoFlags.NONE, null);
    let info;
    while ((info = en.next_file(null)) !== null) {
        const name = info.get_name();
        const child = dir.get_child(name);
        if (info.get_file_type() === Gio.FileType.DIRECTORY) {
            files.push(...readSources(child, `${prefix}/${name}`));
        } else if (name.endsWith('.ts')) {
            const [, bytes] = child.load_contents(null);
            files.push({path: `${prefix}/${name}`, text: new TextDecoder().decode(bytes)});
        }
    }
    en.close(null);
    return files;
}
