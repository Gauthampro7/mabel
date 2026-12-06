import GLib from 'gi://GLib';
import {connectControl, type ControlService, type RendererControl} from '../../src/renderer/control-service.js';

// Test double for the renderer process: logs each control call as one JSON line on stdout.
const idx = ARGV.indexOf('--control');
const address = ARGV[idx + 1];
if (idx < 0 || !address)
    throw new Error('usage: fake-renderer.js --control <address>');

const loop = new GLib.MainLoop(null, false);
let service: ControlService | null = null;
let first = true;

// Test hooks (env): MABEL_FAKE_SIGNAL_MONITOR=<n> sends Decoder/AudioTrack for monitor n (default 0);
// MABEL_FAKE_OUTPUT_FAILED=<n> emits OutputFailed(n) after Ready; MABEL_FAKE_EFFECT_FAILED=<n> emits EffectFailed(n).
const signalMonitor = Number(GLib.getenv('MABEL_FAKE_SIGNAL_MONITOR') ?? '0');
// Test hooks (env): MABEL_FAKE_FAIL=1|<code> fails instead of Ready; MABEL_FAKE_DECODER=<factory>:<hw 0|1>
// emits Decoder (twice, like two monitors); MABEL_FAKE_POSITION=<ns> emits Position(0, ns).
function loaded(): void {
    if (!first)
        return;
    first = false;
    const fail = GLib.getenv('MABEL_FAKE_FAIL');
    if (fail !== null && fail !== '') {
        service?.emitFailed(fail === '1' ? 'gst-error' : fail as 'gst-error', 'fake');
        return;
    }
    service?.emitReady();
    // MABEL_FAKE_AUDIO=0|1 emits AudioTrack (twice, like two monitors) after Ready, BEFORE Decoder (the merge must keep it).
    const audio = GLib.getenv('MABEL_FAKE_AUDIO');
    if (audio === '0' || audio === '1') {
        service?.emitAudioTrack(signalMonitor, audio === '1');
        service?.emitAudioTrack(signalMonitor, audio === '1');
    }
    const decoder = GLib.getenv('MABEL_FAKE_DECODER');
    if (decoder) {
        const [factory, hw] = decoder.split(':');
        service?.emitDecoder(signalMonitor, factory, hw === '1');
        service?.emitDecoder(signalMonitor, factory, hw === '1');
    }
    const failedOutput = GLib.getenv('MABEL_FAKE_OUTPUT_FAILED');
    if (failedOutput)
        service?.emitOutputFailed(Number(failedOutput), 'fake output failure');
    const failedEffect = GLib.getenv('MABEL_FAKE_EFFECT_FAILED');
    if (failedEffect)
        service?.emitEffectFailed(Number(failedEffect), 'fake effect failure');
    const pos = GLib.getenv('MABEL_FAKE_POSITION');
    if (pos)
        service?.emitPosition(0, Number(pos));
    // MABEL_FAKE_TICK=1: keeps emitting Position (increasing) and Decoder/AudioTrack (alternating) every 50 ms, like a chatty old renderer.
    if (GLib.getenv('MABEL_FAKE_TICK') === '1') {
        let n = 0;
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            service?.emitPosition(0, ++n * 1_000_000_000);
            service?.emitDecoder(0, `dec${n}`, true);
            service?.emitAudioTrack(0, n % 2 === 0);
            return GLib.SOURCE_CONTINUE;
        });
    }
}

const handler: RendererControl = {
    setOutputs: outputs => {
        print(JSON.stringify(['setOutputs', outputs]));
        if (outputs.length > 0)
            loaded();
    },
    setPlaying: (monitor, playing) => print(JSON.stringify(['setPlaying', monitor, playing])),
    setFitMode: mode => print(JSON.stringify(['setFitMode', mode])),
    seekStart: monitor => print(JSON.stringify(['seekStart', monitor])),
    setSound: (monitor, volume) => print(JSON.stringify(['setSound', monitor, volume])),
    setMuted: muted => print(JSON.stringify(['setMuted', muted])),
    setOffload: enabled => print(JSON.stringify(['setOffload', enabled])),
    setAscii: (enabled, cellPx, glow, dark) => print(JSON.stringify(['setAscii', enabled, cellPx, glow, dark])),
    quit: () => loop.quit(),
};

service = await connectControl(address, handler, () => loop.quit());
loop.run();
