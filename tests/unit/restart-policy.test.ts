import {test, assertEqual} from '../harness.js';
import {RestartPolicy} from '../../src/core/restart-policy.js';

test('delays grow 1s, 2s, 4s then give up', () => {
    const p = new RestartPolicy();
    assertEqual([p.nextDelay(0), p.nextDelay(1000), p.nextDelay(3000), p.nextDelay(7000)],
        [1000, 2000, 4000, null]);
});
test('failures older than 60s are forgotten', () => {
    const p = new RestartPolicy();
    p.nextDelay(0); p.nextDelay(1000); p.nextDelay(2000);
    assertEqual(p.nextDelay(62001), 1000);
});
test('partial expiry: only the oldest failure is forgotten', () => {
    const p = new RestartPolicy();
    assertEqual([p.nextDelay(0), p.nextDelay(30000), p.nextDelay(59000), p.nextDelay(60001)],
        [1000, 2000, 4000, 4000]);
});
test('a failure exactly windowMs old still counts', () => {
    const p = new RestartPolicy();
    assertEqual([p.nextDelay(0), p.nextDelay(30000), p.nextDelay(59000), p.nextDelay(60000)],
        [1000, 2000, 4000, null]);
});
