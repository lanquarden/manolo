import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { COMPONENT, PROTOCOL_VERSION, createProtocolWatch, healthz, protocolSkew } from '../src/protocol.mjs';
import { RELAY_ENV } from '../fixtures/admission.mjs';

// Stage 7b of slice S1 (design docs/relay-split.md §3, §8): both components report one wire version on `/healthz`, and the
// relay refuses a worker that reports a version it does not speak instead of forwarding into a half-working turn. What is
// proven here is the version mechanism itself, the refusal's shape, and that the refusal is not cached forever - the
// re-check is driven by an injected clock here, and by a real upgrade in the integration case at the bottom.

const password = 'opaque-fixture-owner-password-0000000000';
// The stubbed answer, shaped like a `fetch` response: the probe body is read as a stream, so the body is one too.
const json = value => ({ status: 200, ok: true, headers: new Headers({ 'content-type': 'application/json; charset=utf-8' }), body: new Response(JSON.stringify(value)).body });

// A stand-in for the worker's probe: the same bytes the real handler writes, and the same knobs an operator's rollout
// turns - the reported number, or no answer at all.
function stub({ protocol, status = 200 } = {}) {
  const calls = { healthz: 0 };
  const fetchImpl = async url => {
    assert.match(String(url), /\/healthz$/);
    calls.healthz += 1;
    if (status !== 200) return { status, ok: false, headers: new Headers(), body: null };
    return json(protocol === undefined ? { status: 'ok', component: 'worker' } : { status: 'ok', component: 'worker', protocol });
  };
  return { calls, fetchImpl };
}

test('both components report the same protocol version, and the body stays tiny', () => {
  assert.deepEqual(healthz(COMPONENT.worker), { status: 'ok', component: 'worker', protocol: PROTOCOL_VERSION });
  assert.deepEqual(healthz(COMPONENT.relay), { status: 'ok', component: 'relay', protocol: PROTOCOL_VERSION });
  assert.deepEqual(Object.keys(healthz(COMPONENT.relay)), ['status', 'component', 'protocol']);
  // The refusal carries the reason and both numbers, and nothing else: it is read by a machine on the other side.
  assert.deepEqual(protocolSkew(2), { error: 'protocol_skew', protocol: PROTOCOL_VERSION, worker: 2 });
});

test('the watch refuses a skewing worker, serves a matching one, and never caches the refusal forever', async t => {
  let clock = 0;
  const now = () => clock;
  const matching = stub({ protocol: PROTOCOL_VERSION });
  const watch = createProtocolWatch({ fetchImpl: matching.fetchImpl, now });
  t.after(() => watch.forget());
  assert.equal(await watch.check('http://matching'), undefined);
  assert.equal(matching.calls.healthz, 1);
  // A compatible answer is short-cached: one probe per window, not one per proxied request.
  clock += 1_000;
  assert.equal(await watch.check('http://matching'), undefined);
  assert.equal(matching.calls.healthz, 1);
  clock += 30_000;
  assert.equal(await watch.check('http://matching'), undefined);
  assert.equal(matching.calls.healthz, 2, 'a matching worker is re-probed once the window closes');

  const skewing = stub({ protocol: PROTOCOL_VERSION + 1 });
  const refusing = createProtocolWatch({ fetchImpl: skewing.fetchImpl, now });
  t.after(() => refusing.forget());
  assert.deepEqual(await refusing.check('http://skewing'), protocolSkew(PROTOCOL_VERSION + 1));
  clock += 100;
  assert.deepEqual(await refusing.check('http://skewing'), protocolSkew(PROTOCOL_VERSION + 1));
  assert.equal(skewing.calls.healthz, 1, 'the refusal is cached briefly, so a request is not two probes');
  clock += 2_000;
  assert.deepEqual(await refusing.check('http://skewing'), protocolSkew(PROTOCOL_VERSION + 1));
  assert.equal(skewing.calls.healthz, 2, 'and re-checked, so a rollout recovers without a relay restart');
});

test('a probe that fails is unknown, never compatible, and is re-probed within seconds', async t => {
  let clock = 0;
  // The worker is down for the first probe and speaks another version by the time it is asked again: exactly the rollout
  // this must not look past. Caching the failure as `compatible` for the 30 s compatible window was the defect - a worker
  // that was unreachable at probe time was then trusted for half a minute after it came back.
  let reported = undefined;
  const calls = { healthz: 0 };
  const fetchImpl = async () => {
    calls.healthz += 1;
    if (reported === undefined) throw new Error('ECONNREFUSED');
    return json({ status: 'ok', component: 'worker', protocol: reported });
  };
  const watch = createProtocolWatch({ fetchImpl, now: () => clock });
  t.after(() => watch.forget());

  // Nothing was heard, so nothing is claimed: this is `unknown`, which refuses no request of its own accord.
  assert.equal(await watch.check('http://flapping'), undefined);
  assert.equal(calls.healthz, 1);
  // The unknown answer is short-cached - a request is not two probes while a worker is down - but only for seconds, not for
  // the compatible window.
  clock += 1_000;
  assert.equal(await watch.check('http://flapping'), undefined);
  assert.equal(calls.healthz, 1, 'an unknown answer is cached briefly, not probed per request');

  // The worker came back speaking a version this relay does not speak. A failed probe cached as compatible would have
  // trusted it for the rest of the 30 s window; instead the very next probe after the brief window sees it.
  reported = PROTOCOL_VERSION + 1;
  clock += 2_000;
  assert.deepEqual(await watch.check('http://flapping'), protocolSkew(PROTOCOL_VERSION + 1));
  assert.equal(calls.healthz, 2, 'a failed probe is not remembered as a healthy one');

  // And once it answers with this relay's version, the compatible answer is the one that gets the long window.
  reported = PROTOCOL_VERSION;
  clock += 2_000;
  assert.equal(await watch.check('http://flapping'), undefined);
  assert.equal(calls.healthz, 3);
  clock += 29_000;
  assert.equal(await watch.check('http://flapping'), undefined);
  assert.equal(calls.healthz, 3, 'a compatible worker is probed once per compatible window');
});

test('a worker that reports no version, or cannot be reached, is not skew', async t => {
  const silent = stub({ protocol: undefined });
  const watch = createProtocolWatch({ fetchImpl: silent.fetchImpl, now: () => 0 });
  t.after(() => watch.forget());
  // A worker older than this contract has no `/healthz` protocol: the request itself refuses it, with the answer that
  // surface already used. Treating it as skew would silently change what a pre-S1 deployment sees during a rollout.
  assert.equal(await watch.check('http://old'), undefined);
  const gone = createProtocolWatch({ fetchImpl: async () => { throw new Error('ECONNREFUSED'); }, now: () => 0 });
  t.after(() => gone.forget());
  assert.equal(await gone.check('http://down'), undefined);
  const missing = createProtocolWatch({ fetchImpl: stub({ status: 404 }).fetchImpl, now: () => 0 });
  t.after(() => missing.forget());
  assert.equal(await missing.check('http://no-healthz'), undefined);
});

// S1b has to be separable from S1 on the wire, not just in behaviour: an S1 worker still forwards its own `200` as a
// pairing success, and an S1b relay reports success only for a claim it approved itself. Both advertise `1` before this
// bump, so neither could refuse the other. The number moves, and both directions refuse.
test('S1b is protocol 2, and a v1 worker and a v2 relay refuse each other', async t => {
  // The promotion itself: a version that did not move is a version that cannot separate the two changes.
  assert.equal(PROTOCOL_VERSION, 2);
  assert.deepEqual(healthz(COMPONENT.relay), { status: 'ok', component: 'relay', protocol: 2 });

  // A worker that is still S1 (version 1) under this relay.
  const oldWorker = createProtocolWatch({ fetchImpl: stub({ protocol: 1 }).fetchImpl, now: () => 0 });
  t.after(() => oldWorker.forget());
  assert.deepEqual(await oldWorker.check('http://s1-worker'), { error: 'protocol_skew', protocol: 2, worker: 1 });

  // The reverse, which is a rolled-back relay: a worker that speaks 2 under a relay that speaks 1.
  const oldRelay = createProtocolWatch({ fetchImpl: stub({ protocol: 2 }).fetchImpl, now: () => 0, speaks: 1 });
  t.after(() => oldRelay.forget());
  assert.deepEqual(await oldRelay.check('http://s1b-worker'), { error: 'protocol_skew', protocol: 1, worker: 2 });

  // Each speaks to its own: the refusal is the disagreement, not the version number.
  const same = createProtocolWatch({ fetchImpl: stub({ protocol: 2 }).fetchImpl, now: () => 0 });
  t.after(() => same.forget());
  assert.equal(await same.check('http://s1b-worker'), undefined);
  const sameOld = createProtocolWatch({ fetchImpl: stub({ protocol: 1 }).fetchImpl, now: () => 0, speaks: 1 });
  t.after(() => sameOld.forget());
  assert.equal(await sameOld.check('http://s1-worker'), undefined);
});

test('the relay reports its version and refuses a skewing worker end to end, then serves it once upgraded', { timeout: 20_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-protocol-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // A stand-in pod whose reported version the test turns, which is what a rollout does. It answers the one route the relay
  // will proxy, so a served request is visibly the worker's own answer and not the relay's.
  let reported = PROTOCOL_VERSION + 1;
  const pod = createServer((req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/healthz') return send(200, { status: 'ok', component: 'worker', protocol: reported });
    if (req.url === '/v1/turns/t1') return send(200, { status: 'done', text: 'served by the pod' });
    send(404, { error: 'not_found' });
  }).listen(0, '127.0.0.1');
  await once(pod, 'listening');
  t.after(() => { pod.closeAllConnections(); pod.close(); });
  const config = join(dir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { pilot: { url: `http://127.0.0.1:${pod.address().port}`, tokenEnv: 'TEST_TOKEN' } },
    owners: { owner: { agent: 'pilot', passwordEnv: 'TEST_PASSWORD' } }, routes: [], inbox: [],
  }));
  const child = spawn(process.execPath, ['src/relay.mjs'], {
    cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, ...RELAY_ENV, MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: join(dir, 'relay'),
      PORT: '0', MANOLO_INTERNAL_PORT: '0', TEST_TOKEN: 'opaque-fixture-worker-token-0000000000', TEST_PASSWORD: password,
    },
  });
  const exited = once(child, 'close');
  t.after(async () => { child.kill('SIGKILL'); await exited; });
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });
  async function until(check) {
    for (let i = 0; i < 100; i++) {
      assert.equal(child.exitCode, null, logs);
      const result = await check();
      if (result) return result;
      await sleep(45);
    }
    assert.fail(logs);
  }
  const port = await until(() => /web listening on .*:(\d+)/.exec(logs)?.[1]);
  const on = (path, headers = {}) => fetch(`http://127.0.0.1:${port}${path}`, { headers, signal: AbortSignal.timeout(4000) });
  const basic = { authorization: `Basic ${Buffer.from(`owner:${password}`).toString('base64')}` };

  // The probe is unauthenticated, and both components say the same thing in the same shape.
  const probe = await on('/healthz');
  assert.equal(probe.status, 200);
  assert.deepEqual(await probe.json(), { status: 'ok', component: 'relay', protocol: PROTOCOL_VERSION });

  // A worker one version ahead is refused before anything is forwarded, with the documented shape.
  const refused = await on('/api/turns/t1', basic);
  assert.equal(refused.status, 503);
  assert.deepEqual(await refused.json(), { error: 'protocol_skew', protocol: PROTOCOL_VERSION, worker: PROTOCOL_VERSION + 1 });

  // The same worker rolled back to S1, which is the other half of this boundary: version 1 is refused by name too, and the
  // answer says which side reported what.
  reported = 1;
  await sleep(2_100);
  const oldWorker = await on('/api/turns/t1', basic);
  assert.equal(oldWorker.status, 503);
  assert.deepEqual(await oldWorker.json(), { error: 'protocol_skew', protocol: 2, worker: 1 });

  // The worker is upgraded. The refusal is still cached for its short window, then the very next request is served
  // normally - the relay does not refuse until it restarts.
  reported = PROTOCOL_VERSION;
  assert.equal((await on('/api/turns/t1', basic)).status, 503);
  await sleep(2_100);
  const served = await on('/api/turns/t1', basic);
  assert.equal(served.status, 200);
  assert.deepEqual(await served.json(), { status: 'done', text: 'served by the pod' });
});
