import { test } from 'node:test';
import assert from 'node:assert/strict';
import { editor } from './settings/editor.mjs';
import { inventoryTrial } from './inventory/synthetic.mjs';

const actor = { person: 'owner', signIn: 'session' };
async function fixture() {
  const vault = 'v'.repeat(26);
  const state = { home: 'demo', shared: [vault], revision: 1, epoch: 1, owner: true, generation: 1, now: 0 };
  const item = { vault: { id: vault }, id: 'i'.repeat(26), version: 1, publicLabel: 'Office' };
  const trial = inventoryTrial(state.home, () => state, () => ({ revision: state.revision, items: [item] }), 'isolated-test');
  const policy = editor(trial.owner, a => a.person === actor.person && state.owner && state.generation, () => state.now);
  const list = await policy.list(actor);
  const args = { revision: list.revision, ref: list.choices[1].ref, policy: 'Allow' };
  return { state, trial, policy, args, item, list };
}

test('opaque owner choices and single-spend previews never authorize use', async () => {
  const { policy, args, list, trial } = await fixture();
  assert.doesNotMatch(JSON.stringify(list), /v{26}|i{26}/);
  await assert.rejects(() => policy.preview(actor, { ...args, ref: list.choices[0].ref, policy: 'Inherit' }));
  await assert.rejects(() => policy.preview(actor, { ...args, ref: 'i'.repeat(26) }));
  const first = await policy.preview(actor, args);
  const review = await policy.preview(actor, args);
  await assert.rejects(() => policy.commit(actor, first));
  assert.deepEqual(review.before, { policy: 'Deny', source: 'fallback' });
  assert.deepEqual(review.after, { policy: 'Allow', source: 'item' });
  assert.equal(trial.recheck(args.ref).policy, 'Deny');
  const saved = await policy.commit(actor, { ticket: review.ticket });
  assert.deepEqual(saved, { status: 'saved' });
  assert.equal((await policy.list(actor)).choices[1].policy, 'Allow');
  await assert.rejects(() => policy.commit(actor, review));
  await assert.rejects(() => policy.preview(actor, args));
  assert.deepEqual(Object.keys(policy), ['list', 'preview', 'commit']);
});

test('forged actor, missing sign-in, session substitution and non-owner writes fail', async () => {
  const { policy, args } = await fixture();
  const review = await policy.preview(actor, args);
  for (const bad of [{ ...actor, person: 'other' }, { person: actor.person }, {}]) {
    await assert.rejects(() => policy.list(bad));
    await assert.rejects(() => policy.preview(bad, args));
    await assert.rejects(() => policy.commit(bad, review));
  }
  await assert.rejects(() => policy.commit({ ...actor, signIn: 'another' }, review));
  assert.equal((await policy.list(actor)).choices[1].policy, 'Deny');
});

test('expiry, access drift, stale policy edits and version changes cannot spend previews', async () => {
  for (const change of [
    f => f.state.now = 30000,
    f => f.state.owner = false,
    f => f.state.generation += 2,
    f => f.state.epoch++,
    f => f.state.home = 'other',
    f => f.state.shared = [],
    f => f.state.revision++,
    f => f.item.version++,
    f => f.trial.owner.apply(f.trial.owner.preview(f.state.shared[0], null, 'Ask')),
  ]) {
    const f = await fixture();
    const review = await f.policy.preview(actor, f.args);
    change(f);
    await assert.rejects(() => f.policy.commit(actor, review));
  }
});

test('lost owner authority burns the matching ticket even after restoration', async () => {
  const { policy, args, state } = await fixture();
  const review = await policy.preview(actor, args);
  state.owner = false;
  await assert.rejects(() => policy.commit(actor, review));
  state.owner = true;
  await assert.rejects(() => policy.commit(actor, review));
  assert.equal((await policy.list(actor)).choices[1].policy, 'Deny');
});

test('lost receipt: reload for reconciliation; never reapply the same ticket', async () => {
  const { policy, args, state } = await fixture();
  const review = await policy.preview(actor, args);
  await policy.commit(actor, review); // drop receipt
  state.owner = false;
  await assert.rejects(() => policy.list(actor));
  state.owner = true;
  assert.equal((await policy.list(actor)).choices[1].policy, 'Allow');
  await assert.rejects(() => policy.commit(actor, review));
});
