import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inventoryTrial } from './inventory/synthetic.mjs';
import { askTrial, provisionAsk } from './settings/ask.mjs';

const owner = { person: 'owner', signIn: 'session' };
async function fixture(t, pause) {
  const dir = mkdtempSync(join(tmpdir(), 'asks-'));
  const file = join(dir, 'one.sqlite');
  provisionAsk(file);
  const vault = 'v'.repeat(26);
  const auth = { home: 'first', requester: 'Private project / Lead / task 7', owner: 'owner', live: true, generation: 1 };
  const access = { home: 'first', owner: true, shared: [vault], revision: 1, epoch: 1, time: 100 };
  const item = { id: 'i'.repeat(26), version: 1, publicLabel: 'Office', vault: { id: vault } };
  const inventory = inventoryTrial('first', () => access, () => ({ revision: 1, items: [item] }), 'isolated-test');
  const set = policy => inventory.owner.apply(inventory.owner.preview(vault, null, policy));
  set('Ask');
  const ref = inventory.agent.list_secrets().items[0].ref;
  const connections = [];
  function restart() {
    const api = askTrial({ file, inventory, ref, authority: () => auth, now: () => access.time, pause });
    connections.push(api);
    return api;
  }
  t.after(() => {
    for (const api of connections) api.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const api = restart();
  const review = await api.review(owner);
  const approve = () => api.decide(owner, { review, decision: 'approve' });
  return { api, review, approve, access, item, auth, set, restart };
}

test('exact review, same signed owner, no edited inputs; concurrent and replayed use refused', async t => {
  const { api, review, approve } = await fixture(t);
  for (const key of Object.keys(review)) {
    await assert.rejects(api.decide(owner, { review: { ...review, [key]: 'other' }, decision: 'approve' }));
  }
  for (const actor of [undefined, { person: 'owner' }, { ...owner, person: 'other' }, { ...owner, signIn: 'new' }]) {
    await assert.rejects(api.decide(actor, { review, decision: 'approve' }));
  }
  await assert.rejects(api.decide(owner, { review, decision: 'approve', redirect: 'other' }));
  assert.equal(api.reads(), 0);
  const outcomes = await Promise.allSettled([approve(), approve()]);
  assert.deepEqual(outcomes.map(x => x.status), ['fulfilled', 'rejected']);
  assert.equal(outcomes[0].value.status, 'done');
  await assert.rejects(approve());
  assert.equal(api.reads(), 1);
});

test('denial burns the request; policy ABA, withdrawal, expiry and scope changes defeat approval', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.api.decide(owner, { review: f.review, decision: 'deny' }), { status: 'denied' });
  await assert.rejects(f.approve());
  assert.equal(f.api.reads(), 0);
  for (const change of [
    x => x.set('Allow'), x => { x.set('Deny'); x.set('Ask'); }, x => x.item.version++,
    x => x.access.time += 30000, x => x.access.shared = [], x => x.auth.live = false,
    x => x.auth.owner = 'other', x => x.auth.requester = 'other', x => x.auth.generation++,
  ]) {
    const x = await fixture(t);
    change(x);
    await assert.rejects(x.approve());
    assert.equal(x.api.reads(), 0);
    assert.equal(x.api.state(), 'retired');
  }
});

test('revocation before dispatch and lost response after dispatch never permit retry', async t => {
  for (const phase of ['spent', 'dispatch']) {
    const f = await fixture(t, async stage => {
      if (stage !== phase) return;
      if (stage === 'spent') f.set('Deny');
      else throw Error('lost receipt');
    });
    assert.deepEqual(await f.approve(), { status: 'unknown' });
    assert.equal(f.api.reads(), phase === 'spent' ? 0 : 1);
    assert.equal(f.restart().state(), 'unknown');
    await assert.rejects(f.approve());
  }
});

test('restart retires pending decisions and fences interrupted continuations', async t => {
  const pending = await fixture(t);
  assert.equal(pending.restart().state(), 'retired');
  await assert.rejects(pending.approve());
  assert.equal(pending.api.reads(), 0);
  for (const phase of ['spent', 'dispatch']) {
    const f = await fixture(t, async stage => {
      if (stage === phase) {
        const reopened = f.restart();
        assert.equal(reopened.state(), 'unknown');
        await assert.rejects(reopened.review(owner));
      }
    });
    assert.equal((await f.approve()).status, 'unknown');
    assert.equal(f.api.reads(), phase === 'spent' ? 0 : 1);
  }
});

test('lost native admission invalidates a decision despite same person and sign-in', async t => {
  const f = await fixture(t);
  await assert.rejects(f.api.decide(owner, { review: f.review, decision: 'approve' }, () => true, Symbol()));
  assert.equal(f.api.reads(), 0);
});
