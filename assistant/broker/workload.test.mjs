import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { required, review, simulation } from './workload/synthetic.mjs';

test('entry point refuses even with legacy discovery enabled or fake host claims', () => {
  const file = fileURLToPath(new URL('./workload/refuse.mjs', import.meta.url));
  for (const env of [{}, { MANOLO_STATUS_V1: 'enabled', HOST_ATTESTATION: JSON.stringify(review) }]) {
    const r = spawnSync(process.execPath, [file, '--enable'], {
      env,
      input: JSON.stringify(review),
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, 'check-status unavailable: protected host attestation absent\n');
  }
});

test('no caller data substitutes for missing protected invocation', (t) => {
  const { worker, control, hops } = simulation(t);
  delete control.host;
  for (const claim of [
    review,
    { scope: review, live: required },
    { uid: 0, socket: 'home' },
    { headers: { owner: 'owner' } },
    { kind: 'worker', session: review.session },
    { tool: 'check-status' },
    { type: 'execute', id: review.request },
    { operation: 'proxy' },
  ]) {
    assert.equal(worker.begin(claim), null);
  }
  assert.equal(worker.begin(), null);
  assert.deepEqual(hops, { connect: 0, target: 0 });
});

test('neither a matching host alone nor legacy or partial approval is enough', (t) => {
  for (const field of ['decision', 'todayIntent', 'ownerMTLS', 'webAuthnUV', ...Object.keys(review)]) {
    const { control, worker } = simulation(t);
    if (field === 'decision') delete control.decision;
    else if (field in control.decision) delete control.decision[field];
    else delete control.decision.scope[field];
    assert.equal(worker.begin(), null, field);
  }
});

for (const stage of ['before spend', 'before Connect', 'before target']) {
  test(`loss of evidence or exact scope ${stage} stops the next hop permanently`, (t) => {
    const faults = {
      host: (c) => delete c.host,
      intent: (c) => {
        c.decision.todayIntent = false;
      },
      approval: (c) => delete c.decision,
      expired: (c) => {
        c.now = review.expires;
      },
      premature: (c) => {
        c.now = review.issued - 1;
      },
      unknown: (c) => delete c.host.live.frozen,
      extra: (c) => {
        c.host.scope.url = 'https://other.invalid';
      },
    };
    for (const field of Object.keys(review))
      faults['scope.' + field] = (c) => {
        c.host.scope[field] = 'other';
      };
    for (const field of Object.keys(required))
      faults['live.' + field] = (c) => {
        c.host.live[field] = !required[field];
      };
    for (const [name, fault] of Object.entries(faults)) {
      const { control, worker, hops } = simulation(t);
      let next = worker.begin;
      if (stage !== 'before spend') next = next();
      if (stage === 'before target') next = next();
      const original = structuredClone(control);
      fault(control);
      assert.ok(!next(), name);
      Object.assign(control, original);
      assert.ok(!next(), name);
      assert.equal(worker.state(), 'denied');
      assert.deepEqual(hops, { connect: Number(stage === 'before target'), target: 0 });
    }
  });
}

test('independent revocation wins at every pre-dispatch fence', (t) => {
  for (const phase of [0, 1, 2]) {
    const { worker, hops, restart } = simulation(t);
    let next = worker.begin;
    for (let i = 0; i < phase; i++) next = next();
    assert.equal(worker.revoke(), true);
    assert.ok(!next());
    assert.equal(restart().state(), 'revoked');
    assert.equal(hops.target, 0);
  }
});

test('competing invocations share one durable spend, one first hop and one dispatch', async (t) => {
  const { worker, hops, restart } = simulation(t);
  let next = worker.begin;
  for (const state of ['spent', 'connecting', 'dispatched']) {
    const results = await Promise.all(Array.from({ length: 10 }, () => Promise.resolve().then(() => next())));
    const successes = results.filter(Boolean);
    assert.equal(successes.length, 1);
    next = successes[0];
    assert.equal(worker.state(), state);
  }
  assert.equal(worker.revoke(), false);
  assert.equal(restart().state(), 'unknown');
  assert.equal(restart().begin(), null);
  assert.deepEqual(hops, { connect: 1, target: 1 });
});

test('reopen retires old approvals, consumed work and stale writer continuations', (t) => {
  for (const phase of [0, 1, 2]) {
    const { worker, hops, restart } = simulation(t);
    let next = worker.begin;
    for (let i = 0; i < phase; i++) next = next();
    const replacement = restart();
    assert.equal(replacement.state(), 'retired');
    assert.ok(!next());
    assert.equal(replacement.begin(), null);
    assert.equal(hops.target, 0);
  }
});
