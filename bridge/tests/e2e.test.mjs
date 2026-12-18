/* End to end: the real bridge (mock race) posts to the real worker code, and a
   fake app socket in the same team room receives what the Pit Wall would.
   node --import ./bridge/tests/register.mjs --test bridge/tests/e2e.test.mjs */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { startLocalWorker } from './local-worker.mjs';

const KEY = 'e2e00000-bridge00-test0000';

test('mock race through the bridge lands in the team room', async () => {
  const { server, env, port, joinSocket } = await startLocalWorker();
  const { ws } = joinSocket(env, KEY, 'phone');
  try {
    const py = await new Promise(resolve => {
      // spawnSync would block the event loop that serves the worker, so run async.
      import('node:child_process').then(({ spawn }) => {
        const p = spawn('python3', ['bridge/luminary_bridge.py', '--mock', '--mock-laps', '26', '--mock-lap-seconds', '120',
          '--mock-speed', '120', '--no-queue-file', '--team-key', KEY, '--server', 'http://127.0.0.1:' + port,
          '--entry', 'car27', '--source', 'Michael rig']);
        let out = '';
        p.stdout.on('data', d => out += d); p.stderr.on('data', d => out += d);
        p.on('close', code => resolve({ code, out }));
      });
    });
    assert.equal(py.code, 0, py.out);
    assert.match(py.out, /Mock race done: 26 laps/);

    const snap = await (await fetch(`http://127.0.0.1:${port}/team/${KEY}/state`)).json();
    const st = snap.state;
    const keys = Object.keys(st).sort();
    assert.deepEqual(keys, ['e/car27/live/fuel', 'e/car27/live/swap/12', 'e/car27/live/swap/24', 'e/car27/live/track'], py.out);
    assert.equal(st['e/car27/live/track'].lap, 26);
    assert.equal(st['e/car27/live/track'].drv, 'Michael Test');
    assert.equal(st['e/car27/live/swap/12'].to, 'Ana Teammate');
    assert.equal(st['e/car27/live/swap/24'].stintLaps, 12);
    assert.ok(st['e/car27/live/fuel'].fpl > 3.7 && st['e/car27/live/fuel'].fpl < 3.9, JSON.stringify(st['e/car27/live/fuel']));

    const got = ws.sent.filter(m => m.type === 'patch').map(m => m.path);
    assert.ok(got.includes('e/car27/live/swap/12') && got.includes('e/car27/live/fuel'), 'the app socket was sent the updates');
    assert.ok(ws.sent.filter(m => m.type === 'patch').every(m => m.clientId === 'bridge:Michael rig'));
  } finally {
    server.close();
  }
});
