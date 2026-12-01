import GLib from 'gi://GLib';
import {test, assertEqual, waitFor} from '../harness.js';
import {watchPowerSaver} from '../../src/power/power-profile.js';
import {startFakeService, settle} from './fake-dbus.js';

const IFACE = 'org.freedesktop.UPower.PowerProfiles';
const XML = `<node><interface name="${IFACE}"><property name="ActiveProfile" type="s" access="read"/></interface></node>`;
const PATH = '/org/freedesktop/UPower/PowerProfiles';
const quiet = {info: () => {}, warn: () => {}, error: () => {}};
const s = (v: string): GLib.Variant => GLib.Variant.new_string(v);

test('power-profile: power-saver is true, balanced is false, unknown is false', async () => {
    const fake = await startFakeService(XML, PATH, {ActiveProfile: s('balanced')});
    const calls: boolean[] = [];
    const stop = watchPowerSaver(v => calls.push(v), quiet, {connection: fake.client, busName: null});
    try {
        await settle(200);
        assertEqual(calls, []);
        fake.set('ActiveProfile', s('power-saver'));
        await waitFor(() => calls.length === 1, 3000);
        fake.set('ActiveProfile', s('balanced'));
        await waitFor(() => calls.length === 2, 3000);
        fake.set('ActiveProfile', s('power-saver'));
        await waitFor(() => calls.length === 3, 3000);
        fake.set('ActiveProfile', s('turbo-banana'));
        await waitFor(() => calls.length === 4, 3000);
        assertEqual(calls, [true, false, true, false]);
    } finally {
        stop();
        fake.close();
    }
});

test('power-profile: already power-saver at start reports true', async () => {
    const fake = await startFakeService(XML, PATH, {ActiveProfile: s('power-saver')});
    const calls: boolean[] = [];
    const stop = watchPowerSaver(v => calls.push(v), quiet, {connection: fake.client, busName: null});
    try {
        await waitFor(() => calls.length > 0, 3000);
        await settle(100);
        assertEqual(calls, [true]);
    } finally {
        stop();
        fake.close();
    }
});

test('power-profile: missing service is no error and stays false', async () => {
    const fake = await startFakeService(XML, PATH, null);
    const calls: boolean[] = [];
    const stop = watchPowerSaver(v => calls.push(v), quiet, {connection: fake.client, busName: null});
    try {
        await settle(500);
        assertEqual(calls, []);
    } finally {
        stop();
        fake.close();
    }
});

test('power-profile: nothing after stop', async () => {
    const fake = await startFakeService(XML, PATH, {ActiveProfile: s('balanced')});
    const calls: boolean[] = [];
    const stop = watchPowerSaver(v => calls.push(v), quiet, {connection: fake.client, busName: null});
    try {
        await settle(200);
        stop();
        fake.set('ActiveProfile', s('power-saver'));
        await settle(300);
        assertEqual(calls, []);
    } finally {
        stop();
        fake.close();
    }
});
