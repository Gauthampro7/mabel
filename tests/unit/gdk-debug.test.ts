import {test, assertEqual} from '../harness.js';
import {withGdkDebugFlag} from '../../src/renderer/gdk-debug.js';

test('withGdkDebugFlag sets the flag alone when GDK_DEBUG is unset or empty', () => {
    assertEqual(withGdkDebugFlag(null, 'color-mgmt'), 'color-mgmt');
    assertEqual(withGdkDebugFlag('', 'color-mgmt'), 'color-mgmt');
});

test('withGdkDebugFlag keeps flags already set and appends its own', () => {
    assertEqual(withGdkDebugFlag('offload', 'color-mgmt'), 'offload,color-mgmt');
});

test('withGdkDebugFlag does not duplicate a flag already present', () => {
    assertEqual(withGdkDebugFlag('offload,color-mgmt', 'color-mgmt'), 'offload,color-mgmt');
});

test('withGdkDebugFlag trims spaces and drops empty entries', () => {
    assertEqual(withGdkDebugFlag(' offload , ,', 'color-mgmt'), 'offload,color-mgmt');
});
