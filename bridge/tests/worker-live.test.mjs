/* Tests for the bridge endpoint in worker/index.js, run against the real code.
   node --import ./bridge/tests/register.mjs --test bridge/tests/ */
import test from 'node:test';
import assert from 'node:assert/strict';
import { worker, makeEnv, joinSocket } from './fake-do.mjs';

const KEY = 'abcd1234-efgh5678-ijkl9012';
const base = 'https://sync.test/team/' + KEY;
const post = (env, body, key = KEY) => worker.fetch(new Request('https://sync.test/team/' + key + '/live', {
  method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body)
}), env);

test('a bridge patch is stored, broadcast to app sockets and echoed back', async () => {
  const env = makeEnv();
  const { ws } = joinSocket(env, KEY);
  const now = Date.now();
  const r = await post(env, { source: 'Michael rig', patches: [
    { path: 'e/car27/live/fuel', value: { fuel: 61.2, fpl: 3.71 }, ts: now }
  ] });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.ok, true);
  assert.equal(j.results[0].status, 'ok');
  assert.deepEqual(j.live['e/car27/live/fuel'].value, { fuel: 61.2, fpl: 3.71 });
  const p = ws.last('patch');
  assert.equal(p.path, 'e/car27/live/fuel');
  assert.equal(p.clientId, 'bridge:Michael rig');
  const snap = await (await worker.fetch(new Request(base + '/state'), env)).json();
  assert.equal(snap.state['e/car27/live/fuel'].fpl, 3.71);
});

test('the bridge cannot write anything outside live/', async () => {
  const env = makeEnv();
  const j = await (await post(env, { source: 'x', patches: [
    { path: 'e/car27/config/fpl', value: 99, ts: Date.now() },
    { path: 'e/car27/stint/3/driver', value: 'evil', ts: Date.now() },
    { path: 'team/name', value: 'evil', ts: Date.now() },
    { path: 'e/car27/live/../config', value: 1, ts: Date.now() },
    { path: 'e/car27/live/swap/2', value: { lap: 40 }, ts: Date.now() }
  ] })).json();
  assert.deepEqual(j.results.map(r => r.status), ['bad path', 'bad path', 'bad path', 'bad path', 'ok']);
  const snap = await (await worker.fetch(new Request(base + '/state'), env)).json();
  assert.deepEqual(Object.keys(snap.state), ['e/car27/live/swap/2']);
});

test('older data loses to newer data, per field', async () => {
  const env = makeEnv();
  const t = Date.now();
  await post(env, { source: 'a', patches: [{ path: 'e/c/live/track', value: { lap: 10 }, ts: t }] });
  const j = await (await post(env, { source: 'b', patches: [{ path: 'e/c/live/track', value: { lap: 9 }, ts: t - 5000 }] })).json();
  assert.equal(j.results[0].status, 'stale');
  assert.equal(j.live['e/c/live/track'].value.lap, 10);
});

test('a bridge clock running fast cannot claim the future', async () => {
  const env = makeEnv();
  const j = await (await post(env, { source: 'a', patches: [{ path: 'e/c/live/track', value: { lap: 1 }, ts: Date.now() + 3600e3 }] })).json();
  assert.ok(j.live['e/c/live/track'].ts <= Date.now());
});

test('app socket patches still work after the refactor (ack, reject stale, broadcast)', async () => {
  const env = makeEnv();
  const a = joinSocket(env, KEY, 'phone');
  const b = joinSocket(env, KEY, 'pc');
  const t = Date.now();
  await a.room.webSocketMessage(a.ws, JSON.stringify({ type: 'patch', path: 'e/c/config/fpl', value: '3.8', ts: t }));
  assert.equal(a.ws.last('ack').path, 'e/c/config/fpl');
  assert.equal(b.ws.last('patch').value, '3.8');
  assert.equal(a.ws.sent.filter(m => m.type === 'patch').length, 0, 'sender does not get its own echo');
  await b.room.webSocketMessage(b.ws, JSON.stringify({ type: 'patch', path: 'e/c/config/fpl', value: '9', ts: t - 1 }));
  const rej = b.ws.last('rejected');
  assert.equal(rej.value, '3.8');
});

test('runaway bridges are rate limited, other bridges are not', async () => {
  const env = makeEnv();
  const body = { source: 'loop', patches: [{ path: 'e/c/live/track', value: { lap: 1 }, ts: Date.now() }] };
  for (let i = 0; i < 10; i++) assert.equal((await post(env, body)).status, 200);
  assert.equal((await post(env, body)).status, 429);
  assert.equal((await post(env, { ...body, source: 'other' })).status, 200);
});

test('bad requests are refused cleanly', async () => {
  const env = makeEnv();
  assert.equal((await post(env, 'not json')).status, 400);
  assert.equal((await post(env, { patches: [] })).status, 400);
  assert.equal((await post(env, { patches: Array(21).fill({ path: 'e/c/live/track', value: 1 }) })).status, 400);
  assert.equal((await post(env, 'x'.repeat(17000))).status, 413);
  assert.equal((await post(env, { patches: [{ path: 'e/c/live/fuel', value: 'x'.repeat(3000) }] }).then(r => r.json())).results[0].status, 'too large');
  assert.equal((await worker.fetch(new Request(base + '/live'), env)).status, 405);
  assert.equal((await post(env, { patches: [{ path: 'e/c/live/fuel', value: 1 }] }, 'BAD KEY!')).status, 400);
});
