import Gio from 'gi://Gio';
import Gst from 'gi://Gst?version=1.0';
import {ASCII_HALVINGS, asciiBloomUniforms, asciiUniforms, type AsciiGeometry, type AsciiSettings}
    from '../common/ascii.js';
import {MissingElementError} from './sources/source.js';

export const ASCII_SHADER_NAME = 'mabel-ascii';
export const ASCII_BLOOM_NAME = 'mabel-ascii-bloom';

/** The two fragment shaders of the effect: the bloom pass on the cell grid and the main pass at screen size. */
export interface AsciiShaders { bloom: string; main: string }

const GL_CAPS = 'video/x-raw(memory:GLMemory),format=RGBA';

/** The shipped fragment shaders, read from the files next to this module. */
export function loadAsciiShader(): AsciiShaders {
    const read = (name: string): string => {
        const [, bytes] = Gio.File.new_for_uri(import.meta.url).get_parent()!.get_child(name).load_contents(null);
        return new TextDecoder().decode(bytes);
    };
    return {bloom: read('ascii-bloom.frag'), main: read('ascii.frag')};
}

type ElementFactory = (name: string) => Gst.Element | null;

/**
 * The GL chain that turns a video into ASCII, wrapped around the real video sink:
 * glupload ! glcolorconvert ! capsfilter ! (glcolorscale ! capsfilter) × ASCII_HALVINGS ! glcolorscale ! capsfilter(grid)
 * ! glshader(bloom) ! capsfilter(2·grid width) ! glshader(main) ! capsfilter(out) ! sink.
 * The capsfilters start open (the video size passes through) and are fixed by setGeometry once the video size is
 * known; the pipeline must then go through READY to renegotiate (glupload refuses a live size change).
 */
export class AsciiBin {
    readonly bin: Gst.Bin;
    private readonly sink: Gst.Element;
    private readonly shader: Gst.Element;
    private readonly bloomShader: Gst.Element;
    private readonly bloomFilter: Gst.Element;
    private readonly stageFilters: Gst.Element[] = [];
    private readonly gridFilter: Gst.Element;
    private readonly outFilter: Gst.Element;

    private constructor(sink: Gst.Element, shaders: AsciiShaders, make: ElementFactory) {
        const need = (factory: string, name?: string): Gst.Element => {
            const element = make(factory);
            if (!element)
                throw new MissingElementError(factory);
            if (name)
                element.set_property('name', name);
            return element;
        };
        const filter = (): Gst.Element => {
            const f = need('capsfilter');
            f.set_property('caps', Gst.Caps.from_string(GL_CAPS));
            return f;
        };
        const chain: Gst.Element[] = [need('glupload'), need('glcolorconvert'), filter()];
        for (let i = 0; i < ASCII_HALVINGS; i++) {
            const f = filter();
            this.stageFilters.push(f);
            chain.push(need('glcolorscale'), f);
        }
        this.gridFilter = filter();
        this.bloomShader = need('glshader', ASCII_BLOOM_NAME);
        this.bloomShader.set_property('fragment', shaders.bloom);
        this.bloomFilter = filter();
        this.shader = need('glshader', ASCII_SHADER_NAME);
        this.shader.set_property('fragment', shaders.main);
        this.outFilter = filter();
        chain.push(need('glcolorscale'), this.gridFilter, this.bloomShader, this.bloomFilter, this.shader, this.outFilter,
            sink);

        this.bin = new Gst.Bin({name: 'mabel-ascii-bin'});
        for (const element of chain)
            this.bin.add(element);
        for (let i = 0; i + 1 < chain.length; i++) {
            if (!chain[i].link(chain[i + 1]))
                throw new Error(`cannot link ${chain[i].get_name()} to ${chain[i + 1].get_name()}`);
        }
        this.bin.add_pad(Gst.GhostPad.new('sink', chain[0].get_static_pad('sink')!));
        this.sink = sink;
    }

    /** Throws MissingElementError when a GL element is not installed. */
    static create(sink: Gst.Element, shaders: AsciiShaders,
        make: ElementFactory = name => Gst.ElementFactory.make(name, null)): AsciiBin {
        return new AsciiBin(sink, shaders, make);
    }

    /** Fixes the chain's sizes; null opens them again (the video size passes through). */
    setGeometry(g: AsciiGeometry | null): void {
        const caps = (w?: number, h?: number): Gst.Caps =>
            Gst.Caps.from_string(w === undefined ? GL_CAPS : `${GL_CAPS},width=${w},height=${h}`)!;
        this.stageFilters.forEach((f, i) => f.set_property('caps', g ? caps(...g.stages[i]) : caps()));
        this.gridFilter.set_property('caps', g ? caps(g.gridW, g.gridH) : caps());
        this.bloomFilter.set_property('caps', g ? caps(2 * g.gridW, g.gridH) : caps());
        this.outFilter.set_property('caps', g ? caps(g.outW, g.outH) : caps());
    }

    /** Applied live: bloom and dark characters need no renegotiation (a new cell size also needs new caps). */
    setUniforms(s: AsciiSettings): void {
        // GJS returns [structure, end] although the typings say Structure.
        const structure = (text: string): unknown => {
            const parsed = Gst.Structure.from_string(text) as unknown;
            return Array.isArray(parsed) ? parsed[0] : parsed;
        };
        this.shader.set_property('uniforms', structure(asciiUniforms(s)));
        this.bloomShader.set_property('uniforms', structure(asciiBloomUniforms(s)));
    }

    /** Whether a bus message came from inside this chain. */
    contains(element: Gst.Object | null): boolean {
        for (let o: Gst.Object | null = element; o; o = o.get_parent())
            if (o === this.bin)
                return true;
        return false;
    }

    /** Takes the real sink back out of the chain (the bin must be out of the pipeline or in NULL/READY). */
    releaseSink(): Gst.Element {
        const pad = this.sink.get_static_pad('sink')!;
        pad.get_peer()?.unlink(pad);
        this.bin.remove(this.sink);
        return this.sink;
    }
}
