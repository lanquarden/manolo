import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openTaskStore } from '../src/task-store.mjs';
import { fixture } from './helpers/plan-decision-fixture.mjs';

function noWork(db, offers) {
  for (const table of ['task_plan_offers', 'task_plan_decisions', 'task_plans', 'task_plan_steps', 'task_ledger']) {
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, table === 'task_plan_offers' ? offers : 0, table);
  }
}

const parentExecution = { taskId: 'parent-task', executionId: 'parent-execution' };

test('offers require a configured identity mapping, a trusted catalog and a Conversation root', t => {
  const { authority, input } = fixture();
  for (const [label, planAuthority, changes] of [
    ['no authority', undefined, {}],
    ['missing mapping', { ...authority, planOwner: undefined }, {}],
    ['wrong owner', { ...authority, planOwner: 'pilot:user:other' }, {}],
    ['wrong agent', { ...authority, planAgent: 'pilot:user:other' }, {}],
    ['no catalog', authority, { catalog: undefined }],
    ['parent execution', authority, { parentExecution }],
  ]) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const store = openTaskStore(db, { planAuthority });
    assert.throws(() => store.offerPlan({ ...input, options: { ...input.options, ...changes } }), label);
    noWork(db, 0);
  }
});

test('a signed decision cannot move across identities, actions, offers or revisions', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const { authority, input, answer } = fixture();
  const store = openTaskStore(db, { planAuthority: authority });
  const offer = store.offerPlan(input);
  const second = store.offerPlan({ ...input, offerId: `${input.offerId}-other` });
  assert.notEqual(offer.digest, second.digest);
  const approval = answer(offer);
  const [kid, payload, sig] = approval.token.split('.');
  const corrupt = `${kid}.${payload}.${sig[0] === 'A' ? 'B' : 'A'}${sig.slice(1)}`;
  const mint = claims => authority.admission.mintApproval({
    owner: authority.owner, agent: authority.agent, action: 'plan.file', digest: offer.digest, ...claims,
  });
  for (const [label, changes] of [
    ['corrupt signature', { token: corrupt }],
    ['wrong owner', { token: mint({ owner: 'other-owner' }) }],
    ['wrong agent', { token: mint({ agent: 'other-agent' }) }],
    ['unrelated action', { token: mint({ action: 'runtime.enrol' }) }],
    ['proposal as approval', { token: mint({ action: 'plan.offer' }) }],
    ['proposal as decline', { decision: 'decline', token: mint({ action: 'plan.offer' }) }],
    ['approve as decline', { decision: 'decline' }],
    ['decline as approve', { token: answer(offer, 'decline').token }],
    ['unknown decision', { decision: 'discuss' }],
    ['another offer', { offerId: second.offerId }],
    ['another signature', { token: answer(second).token }],
    ['signed but wrong revision', { digest: second.digest, token: answer(second).token }],
    ['another scope', { scope: `${input.scope}-other` }],
    ['no current options', { options: null }],
  ]) {
    assert.throws(() => store.decidePlan({ ...approval, ...changes }), label);
    noWork(db, 2);
  }
  assert.ok(store.decidePlan(approval).planId, 'refusals do not spend the valid decision');
});

test('a different turn or Conversation cannot probe a pending offer or replay its receipt', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const { authority, input, answer } = fixture();
  const store = openTaskStore(db, { planAuthority: authority });
  const request = answer(store.offerPlan(input), 'decline');
  function assertHidden() {
    for (const key of ['originTurnId', 'parentSessionId']) {
      const options = { ...input.options, [key]: 'other' };
      assert.throws(() => store.decidePlan({ ...request, options }), { statusCode: 404, code: 'plan_offer_not_found' });
    }
  }
  assertHidden();
  noWork(db, 1);
  store.decidePlan(request);
  assertHidden();
});

test('narrowing the channel applies to a stored offer even if the declaration specified a channel', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const { authority, input, answer } = fixture();
  const store = openTaskStore(db, { planAuthority: authority });
  input.declaration.channel = 'other/channel';
  const approval = answer(store.offerPlan(input));
  approval.options.policy = { requiredChannel: 'private/plan' };
  assert.throws(() => store.decidePlan(approval), { statusCode: 403, code: 'channel_not_allowed' });
  noWork(db, 1);
});

test('the signed offer cannot override changed execution inputs, revoked access or policy', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const { authority, input, answer } = fixture();
  const store = openTaskStore(db, { planAuthority: authority });
  const approval = answer(store.offerPlan(input));
  const { options } = approval;
  const catalog = structuredClone(options.catalog);
  const id = input.declaration.tasks[0].blueprint;
  const recipe = catalog.blueprints[id];
  recipe.instructions += ' Changed after offer.';
  for (const changes of [
    { catalog }, { finishRequired: options.finishRequired === false }, { parentExecution },
    { parentSessionId: `${options.parentSessionId}-other` }, { originTurnId: `${options.originTurnId}-other` },
    { owner: 'pilot:user:other' }, { agent: 'pilot:user:other' },
    ...['authorized', 'canPost', 'canLabel'].map(key => ({ access: { ...options.access, [key]: false } })),
    { access: { ...options.access, principal: 'pilot:user:other' },
      identities: { ...options.identities, agents: [...options.identities.agents, 'pilot:user:other'] } },
    { consent: { ...options.consent, grantedBy: 'pilot:user:other' } },
    { consent: { ...options.consent, granted: false } }, { consent: { ...options.consent, board: 'other' } },
  ]) {
    assert.throws(() => store.decidePlan({ ...approval, options: { ...options, ...changes } }), Object.keys(changes)[0]);
    noWork(db, 1);
  }
  assert.ok(store.decidePlan(approval).planId);
});
