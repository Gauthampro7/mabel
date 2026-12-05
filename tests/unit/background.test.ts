import {test, assertEqual} from '../harness.js';
import {BackgroundKeeper} from '../../src/core/background.js';
import {FakeBackgroundSettings, FakeSavedBackgroundStore} from '../fixtures/background-fakes.js';

const isOwn = (u: string): boolean => u.startsWith('file:///cache/mabel/frame-');
const F = 'file:///cache/mabel/frame-aaaa.png';
const OLD = 'file:///cache/mabel/frame-old.png';
const U = 'file:///home/u/a.jpg';
const V = 'file:///home/u/b.jpg';

function setup(settings: Record<string, string>, saved: Record<string, string> | null = null) {
    const s = new FakeBackgroundSettings(settings);
    const store = new FakeSavedBackgroundStore(saved);
    return {s, store, keeper: new BackgroundKeeper(s, store, isOwn)};
}

test('apply saves the user values and writes the frame', () => {
    const {s, store, keeper} = setup({'picture-uri': U, 'picture-options': 'centered'});
    keeper.apply(F);
    assertEqual(store.saved, {'picture-uri': U, 'picture-options': 'centered'});
    assertEqual([s.userValue('picture-uri'), s.userValue('picture-uri-dark'), s.userValue('picture-options')],
        [F, F, 'zoom']);
});

test('restore brings back user values and resets defaults', () => {
    const {s, store, keeper} = setup({'picture-uri': U, 'picture-options': 'centered'});
    keeper.apply(F);
    keeper.restore();
    assertEqual([s.userValue('picture-uri'), s.userValue('picture-uri-dark'), s.userValue('picture-options')],
        [U, null, 'centered']);
    assertEqual(store.load(), null);
    assertEqual(s.watcherCount, 0);
});

test('apply after a crash keeps the saved state', () => {
    const {store, keeper} = setup({'picture-uri': OLD}, {'picture-uri': U});
    keeper.apply(F);
    assertEqual(store.saved, {'picture-uri': U});
});

test('apply recaptures when the user changed the wallpaper while Mabel was off', () => {
    const {store, keeper} = setup({'picture-uri': V, 'picture-options': 'wallpaper'}, {'picture-uri': U});
    keeper.apply(F);
    assertEqual(store.saved, {'picture-uri': V, 'picture-options': 'wallpaper'});
});

test('own frames never enter the saved state', () => {
    const {store, keeper} = setup({'picture-uri': OLD, 'picture-uri-dark': OLD});
    keeper.apply(F);
    assertEqual(store.saved, {});
});

test('a user change while active becomes the previous value', () => {
    const {s, store, keeper} = setup({'picture-uri': U});
    keeper.apply(F);
    const writes = s.writes.length;
    s.userSet('picture-uri', 'file:///w.jpg');
    s.userSet('picture-uri-dark', 'file:///w2.jpg');
    assertEqual(store.saved, {'picture-uri': 'file:///w.jpg', 'picture-uri-dark': 'file:///w2.jpg'});
    assertEqual(s.writes.length, writes);
});

test('own writes are not taken as user changes', () => {
    const {s, store, keeper} = setup({'picture-uri': U, 'picture-options': 'centered'});
    keeper.apply(F);
    s.userSet('picture-options', 'spanned');
    keeper.apply('file:///cache/mabel/frame-bbbb.png');
    assertEqual(store.saved, {'picture-uri': U, 'picture-options': 'spanned'});
});

test('restore does not overwrite a wallpaper the user chose', () => {
    const {s, store, keeper} = setup({'picture-uri': V}, {'picture-uri': U});
    keeper.restore();
    assertEqual(s.writes, []);
    assertEqual(s.userValue('picture-uri'), V);
    assertEqual(store.load(), null);
});

test('restore leaves picture-options alone when the user already replaced the wallpaper', () => {
    const {s, store, keeper} = setup({'picture-uri': V, 'picture-options': 'scaled'},
        {'picture-uri': U, 'picture-options': 'centered'});
    keeper.restore();
    assertEqual(s.writes, []);
    assertEqual(s.userValue('picture-options'), 'scaled');
    assertEqual(store.load(), null);
});

test('detach stops watching and writes nothing', () => {
    const {s, store, keeper} = setup({'picture-uri': U});
    keeper.apply(F);
    const writes = s.writes.length;
    keeper.detach();
    s.userSet('picture-uri', V);
    assertEqual(store.saved, {'picture-uri': U});
    assertEqual(s.writes.length, writes);
    assertEqual(s.watcherCount, 0);
});

test('apply twice with the same frame does not rewrite', () => {
    const {s, keeper} = setup({'picture-uri': U});
    keeper.apply(F);
    const writes = s.writes.length;
    keeper.apply(F);
    assertEqual(s.writes.length, writes);
    assertEqual(s.watcherCount, 1);
});

test('restore without saved state resets a dangling own-frame key and clears nothing else', () => {
    const {s, store, keeper} = setup({'picture-uri': F});
    keeper.restore();
    assertEqual(s.writes, [{op: 'reset', key: 'picture-uri'}, {op: 'reset', key: 'picture-options'}]);
    assertEqual(store.load(), null);
});

const D = 'file:///home/u/dark.jpg';
const W = 'file:///home/u/w.jpg';

test('user sets only picture-uri while active: restore keeps dark and options', () => {
    const {s, store, keeper} = setup({'picture-uri': U, 'picture-uri-dark': D, 'picture-options': 'centered'});
    keeper.apply(F);
    s.userSet('picture-uri', W);
    keeper.restore();
    assertEqual([s.userValue('picture-uri'), s.userValue('picture-uri-dark'), s.userValue('picture-options')],
        [W, D, 'centered']);
    assertEqual(store.load(), null);
});

test('user resets picture-uri while active: restore keeps dark and options', () => {
    const {s, keeper} = setup({'picture-uri': U, 'picture-uri-dark': D, 'picture-options': 'centered'});
    keeper.apply(F);
    s.userReset('picture-uri');
    keeper.restore();
    assertEqual([s.userValue('picture-uri'), s.userValue('picture-uri-dark'), s.userValue('picture-options')],
        [null, D, 'centered']);
});

test('apply while active does not recapture after a partial user change', () => {
    const {store, keeper, s} = setup({'picture-uri': U, 'picture-uri-dark': D, 'picture-options': 'centered'});
    keeper.apply(F);
    s.userSet('picture-uri', W);
    keeper.apply('file:///cache/mabel/frame-bbbb.png');
    assertEqual(store.saved, {'picture-uri': W, 'picture-uri-dark': D, 'picture-options': 'centered'});
});

test('recapture after detach keeps saved values behind own frames', () => {
    const {s, store, keeper} = setup({'picture-uri': U, 'picture-uri-dark': D, 'picture-options': 'centered'});
    keeper.apply(F);
    s.userSet('picture-uri', W);
    keeper.detach();
    keeper.apply('file:///cache/mabel/frame-bbbb.png');
    assertEqual(store.saved, {'picture-uri': W, 'picture-uri-dark': D, 'picture-options': 'centered'});
});

test('apply refuses a URI that is not Mabel\'s frame: nothing written, nothing captured', () => {
    const {s, store, keeper} = setup({'picture-uri': U});
    assertEqual(keeper.apply('file:///usr/share/junk.png'), false);
    assertEqual(s.writes, []);
    assertEqual(store.saved, null);
    assertEqual(s.watcherCount, 0);
    assertEqual(keeper.apply(F), true);
});

test('restore without saved state resets keys that still hold Mabel\'s frame (and the options)', () => {
    const {s, keeper} = setup({'picture-uri': F, 'picture-uri-dark': F, 'picture-options': 'zoom'});
    keeper.restore();
    assertEqual([s.userValue('picture-uri'), s.userValue('picture-uri-dark'), s.userValue('picture-options')],
        [null, null, null]);
});

test('restore without saved state leaves a user value alone and keeps the options', () => {
    const {s, keeper} = setup({'picture-uri': U, 'picture-options': 'centered'});
    keeper.restore();
    assertEqual(s.writes, []);
});

test('apply with spanned writes spanned and restore puts back the user options', () => {
    const {s, keeper} = setup({'picture-uri': U, 'picture-options': 'centered'});
    keeper.apply(F, 'spanned');
    assertEqual(s.userValue('picture-options'), 'spanned');
    keeper.apply(F, 'zoom');
    assertEqual(s.userValue('picture-options'), 'zoom');
    keeper.apply(F, 'spanned');
    keeper.restore();
    assertEqual([s.userValue('picture-uri'), s.userValue('picture-options')], [U, 'centered']);
});
test('apply with spanned and restore resets the options when the user had none', () => {
    const {s, keeper} = setup({'picture-uri': U});
    keeper.apply(F, 'spanned');
    keeper.restore();
    assertEqual([s.userValue('picture-uri'), s.userValue('picture-options')], [U, null]);
});
