import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inventoryTrial } from './inventory/synthetic.mjs';
import { provisionPolicy } from './inventory/policy-store.mjs';
import { dispatchFacts, independentTrial, initializeTrial, invocation, readiness } from './inventory/owner-review.mjs';
import { required } from './workload/synthetic.mjs';

function fixture(t, policy = 'Ask', pause, { epoch = 1, ownership = 1 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'independent-ask-'));
  const file = join(dir, 'decision.sqlite');
  const vault = 'v'.repeat(26);
  const binding = provisionPolicy(join(dir, 'policy.sqlite'), 'first', epoch, [vault]);
  const access = { home: 'first', epoch, owner: true, shared: [vault], revision: 1, ownership };
  const item = { id: 'i'.repeat(26), version: 1, publicLabel: 'Office', vault: { id: vault } };
  const hooks = {};
  const inventory = inventoryTrial('first', () => access, () => {
    hooks.scan?.();
    return { revision: access.revision, items: [item] };
  }, binding);
  const set = value => inventory.owner.apply(inventory.owner.preview(vault, null, value));
  if (policy) set(policy);
  const ref = inventory.agent.list_secrets().items[0].ref;
  const witness = join(dir, 'witness.sqlite');
  const recovery = initializeTrial({ file, witness, ref });
  const control = {
    action: { ...dispatchFacts },
    time: 100, host: { scope: { ...invocation }, live: { ...required }, todayIntent: true },
    owner: { home: 'first', person: 'owner', origin: 'https://owner.invalid', independentSession: 'owner-1', generation: 1, live: true },
  };
  const connections = [];
  t.after(() => {
    for (const api of connections) api.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function boot(source = inventory, itemRef = ref, binding = recovery) {
    const api = independentTrial({ file, recovery: binding, inventory: source, ref: itemRef, control, pause });
    connections.push(api);
    return api;
  }
  const api = boot();
  function prepare(choice = 'approve') {
    assert.deepEqual(api.worker.begin(), { status: 'owner-review' });
    const review = api.owner.review();
    control.proof = { choice, review: { ...review }, independentSession: 'owner-1', verified: true, present: true };
    return review;
  }
  return { api, control, boot, set, access, item, prepare, inventory, hooks, file, witness };
}

test('no caller scope, home evidence or Today intent substitutes for a separate owner decision', async t => {
  const { api, control, boot, inventory } = fixture(t);
  assert.deepEqual(Object.keys(api.worker), ['begin']);
  assert.throws(() => boot({ ...inventory, home: 'first' }));
  assert.throws(() => api.worker.begin({ ...invocation, destination: 'https://other.invalid' }));
  control.host.live.frozen = true;
  assert.throws(() => api.worker.begin());
  control.host.live.frozen = false;
  api.worker.begin();
  control.owner.independentSession = invocation.signIn;
  assert.throws(() => api.owner.review());
  control.owner.independentSession = 'owner-1';
  assert.throws(() => api.owner.review({ person: 'owner' }));
  const review = api.owner.review();
  await assert.rejects(api.finish({ review, choice: 'approve' }));
  assert.deepEqual(await api.finish(), { status: 'refused' });
  assert.equal(api.effects(), 0);
});

test('exact independent review binds every field, including parameters, item and audience', async t => {
  const first = fixture(t).prepare();
  assert.equal(first.audience, 'first/owner only');
  assert.equal(first.parameters, 'no query, body or redirects; 204 only');
  assert.equal(Object.isFrozen(first), true);
  assert.doesNotMatch(JSON.stringify(first), /v{26}|i{26}/);
  for (const key of Object.keys(first)) {
    const x = fixture(t);
    x.prepare();
    x.control.proof.review[key] = 'substituted';
    assert.equal((await x.api.finish()).status, 'refused', key);
    assert.equal(x.api.effects(), 0);
  }
  for (const mutate of [
    x => x.control.proof.review = first, x => x.control.proof.verified = false,
    x => x.control.proof.present = false, x => x.control.proof.independentSession = 'today-1',
    x => x.control.owner.origin = 'https://other.invalid', x => x.control.owner.person = 'other',
    x => x.control.host.scope.task = 'other', x => x.control.host.scope.home = 'second',
    x => x.control.host.todayIntent = false, x => x.control.time += 30000, x => x.control.time--,
    x => { x.set('Deny'); x.set('Ask'); }, x => x.access.ownership++, x => x.access.shared = [],
    x => { x.item.version++; x.access.revision++; }, x => x.control.proof.redirect = true,
  ]) {
    const x = fixture(t);
    x.prepare();
    mutate(x);
    assert.equal((await x.api.finish()).status, 'refused');
    assert.equal(x.api.state(), 'retired');
    assert.equal(x.api.effects(), 0);
  }
});

test('Deny is final, Allow still requires live authority, no provisioning after simulated success', async t => {
  for (const policy of [null, 'Deny']) {
    const { api } = fixture(t, policy);
    assert.match(api.worker.begin().reason, /Settings → Secrets/);
    assert.throws(() => api.owner.review());
    await assert.rejects(api.finish());
    assert.equal(api.effects(), 0);
  }
  const denied = fixture(t);
  denied.prepare('deny');
  assert.equal((await denied.api.finish()).status, 'denied');
  await assert.rejects(denied.api.finish());
  assert.equal(denied.boot().state(), 'denied');
  for (const frozen of [false, true]) {
    const { api, control } = fixture(t, 'Allow');
    assert.equal(api.worker.begin().status, 'eligible');
    assert.throws(() => api.owner.review());
    control.host.live.frozen = frozen;
    assert.equal((await api.finish()).status, frozen ? 'refused' : 'simulated');
    assert.equal(api.effects(), frozen ? 0 : 1);
  }
  assert.deepEqual(readiness, { ready: false, provision: false, reason: 'protected host attestation absent' });
  assert.throws(() => { readiness.ready = true; });
});

test('spend once across contenders; reopen retires pending and fences interrupted work', async t => {
  const f = fixture(t);
  const second = f.boot();
  assert.throws(() => f.api.worker.begin()); // even a ready row has an exclusive writer
  assert.equal(second.worker.begin().status, 'owner-review');
  const review = second.owner.review();
  f.control.proof = { choice: 'approve', review, independentSession: 'owner-1', verified: true, present: true };
  const result = await Promise.allSettled([second.finish(), second.finish(), f.api.finish()]);
  assert.deepEqual(result.map(r => r.status), ['fulfilled', 'rejected', 'rejected']);
  assert.equal(result[0].value.status, 'simulated');
  assert.equal(second.effects(), 1);
  assert.equal(f.api.effects(), 0);
  assert.equal(f.boot().state(), 'done');
  const pending = fixture(t);
  pending.prepare();
  assert.equal(pending.boot().state(), 'retired');
  await assert.rejects(pending.api.finish());
  for (const stage of ['spent', 'dispatch']) {
    for (const change of [x => x.set('Deny'), x => x.control.owner.live = false,
      x => x.control.host.live.revoked = true, x => x.control.time += 30000, x => x.boot()]) {
      const x = fixture(t, 'Ask', phase => { if (phase === stage) change(x); });
      x.prepare();
      assert.deepEqual(await x.api.finish(), { status: 'unknown' });
      assert.equal(x.api.effects(), stage === 'spent' ? 0 : 1);
      assert.equal(x.boot().state(), 'unknown');
      await assert.rejects(x.api.finish());
    }
  }
});

test('inventory epoch and owner generation must agree with the protected invocation at admission', t => {
  for (const generations of [{ epoch: 2 }, { ownership: 2 }, { epoch: 2, ownership: 2 }]) {
    const x = fixture(t, 'Ask', undefined, generations);
    assert.throws(() => x.api.worker.begin(), /unavailable/);
    assert.equal(x.api.effects(), 0);
  }
});

test('inventory owner withdrawal denies display, spend and dispatch even with intact independent proof', async t => {
  const display = fixture(t);
  display.api.worker.begin();
  display.access.owner = false;
  assert.throws(() => display.api.owner.review(), /unavailable/);
  display.access.owner = true;
  assert.equal(display.api.state(), 'retired');
  assert.throws(() => display.api.owner.review());
  await assert.rejects(display.api.finish());
  for (const stage of ['review', 'spent', 'dispatch']) {
    for (const drift of [x => x.access.owner = false, x => x.access.ownership++, x => x.access.epoch++,
      x => x.control.owner.generation++, x => x.control.host.scope.generation++]) {
      const x = fixture(t, 'Ask', phase => { if (phase === stage) drift(x); });
      x.prepare();
      if (stage === 'review') drift(x);
      assert.equal((await x.api.finish()).status, stage === 'review' ? 'refused' : 'unknown');
      assert.equal(x.api.effects(), stage === 'dispatch' ? 1 : 0);
      x.access.owner = true;
      await assert.rejects(x.api.finish());
      assert.throws(() => x.boot().worker.begin());
    }
  }
});

test('final inventory check refuses inventory owner loss during the rescan', async t => {
  const x = fixture(t, 'Ask', phase => {
    let calls = 0;
    if (phase === 'spent') x.hooks.scan = () => { if (++calls === 2) x.access.owner = false; };
  });
  x.prepare();
  assert.equal((await x.api.finish()).status, 'unknown');
  assert.equal(x.api.effects(), 0);
  await assert.rejects(x.api.finish());
});

for (const [label, change] of [
  ['owner loss', x => x.control.owner.live = false],
  ['invocation revocation', x => x.control.host.live.revoked = true],
  ['expiry', x => x.control.time += 30000],
  ['decision withdrawal', x => x.control.proof = undefined],
  ['changed audience', x => x.control.proof.review.audience = 'another'],
]) {
  test(`final dispatch rescan: ${label} prevents the effect and burns the spend`, async t => {
    let scans = 0;
    const x = fixture(t, 'Ask', stage => {
      if (stage === 'spent') x.hooks.scan = () => { if (++scans === 2) change(x); };
    });
    x.prepare();
    assert.deepEqual(await x.api.finish(), { status: 'unknown' });
    assert.equal(scans, 2);
    assert.equal(x.api.effects(), 0);
    assert.equal(x.boot().state(), 'unknown');
    await assert.rejects(x.api.finish());
  });
}

test('no final proof getter or proxy can run between authority checks and dispatch', async t => {
  for (const field of ['proof', 'host']) {
    let called = false;
    const x = fixture(t, 'Ask', stage => {
      if (stage !== 'spent') return;
      const record = x.control[field];
      if (field === 'proof') Object.defineProperty(record, 'choice', {
        get() { called = true; return 'approve'; },
      });
      else x.control.host = new Proxy(record, { ownKeys() { called = true; return Reflect.ownKeys(record); } });
    });
    x.prepare();
    assert.equal((await x.api.finish()).status, 'unknown');
    assert.equal(called, false);
    assert.equal(x.api.effects(), 0);
  }
});

test('independent dispatcher binds action, parameters, peer and audience through release', async t => {
  for (const key of Object.keys(dispatchFacts)) {
    const x = fixture(t, 'Ask', stage => { if (stage === 'spent') x.control.action[key] = 'substitute'; });
    x.prepare();
    assert.deepEqual(await x.api.finish(), { status: 'unknown' }, key);
    assert.equal(x.api.effects(), 0, key);
    x.control.action[key] = dispatchFacts[key];
    assert.throws(() => x.boot().worker.begin(), /unavailable/);
  }
  const x = fixture(t);
  assert.throws(() => x.boot(x.inventory, 'other-ref'), /unavailable/);
  assert.throws(() => x.boot(x.inventory, undefined, {}), /unavailable/);
});

test('intact older decision database restored in place cannot revive an invocation', async t => {
  const x = fixture(t);
  const old = readFileSync(x.file);
  x.prepare();
  assert.deepEqual(await x.api.finish(), { status: 'simulated' });
  x.api.close();
  writeFileSync(x.file, old); // keep the inode; SQLite image is still valid
  assert.throws(() => x.boot(), /unavailable/);
});

test('witness loss between spend and dispatch denies, without initializing a replacement', async t => {
  const x = fixture(t, 'Ask', stage => { if (stage === 'spent') rmSync(x.witness); });
  x.prepare();
  assert.deepEqual(await x.api.finish(), { status: 'unknown' });
  assert.equal(x.api.effects(), 0);
  assert.throws(() => x.boot());
});


test('a local commit failure after the witness write quarantines on restart', t => {
  const x = fixture(t);
  const reader = new DatabaseSync(x.file);
  try {
    let scanned = false;
    x.hooks.scan = () => {
      if (scanned) return;
      scanned = true;
      reader.exec('BEGIN');
      reader.prepare('SELECT state FROM decision').get(); // blocks local COMMIT only
    };
    assert.throws(() => x.api.worker.begin());
    assert.equal(scanned, true);
    assert.equal(reader.prepare('SELECT state FROM decision').get().state, 'ready');
    const authority = new DatabaseSync(x.witness, { readOnly: true });
    try { assert.equal(authority.prepare('SELECT state FROM decision').get().state, 'review'); }
    finally { authority.close(); }
  } finally { reader.close(); }
  assert.equal(x.api.effects(), 0);
  assert.throws(() => x.boot(), /unavailable/);
});
