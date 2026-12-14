import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { planFilingDigest } from '../src/plan-declaration.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { fixture } from './helpers/plan-decision-fixture.mjs';

// #95 signed worker offers: plan.offer authorizes an immutable offer; review is a read-only projection of that exact
// revalidated filing. Real Ed25519 approvals, real SQLite, no route, scheduler, Board or network caller.
const TABLES = ['task_plan_offers', 'task_plan_decisions', 'task_plans', 'task_plan_steps', 'task_ledger'];
const snapshot = db => TABLES.map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]);
const corrupt = t => { const [k, p, s] = t.split('.'); return `${k}.${p}.${s[0] === 'A' ? 'B' : 'A'}${s.slice(1)}`; };

test('signed offers verify plan.offer on insert and replay; signatures cannot approve or decline', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const { authority, input, answer } = fixture();
  const store = openTaskStore(db, { planAuthority: authority });
  const filing = planFilingDigest(input);
  assert.equal(filing.ok, true);
  const token = authority.admission.mintApproval({
    owner: authority.owner, agent: authority.agent, action: 'plan.offer', digest: filing.digest,
  });
  const offer = store.offerSignedPlan(input, token);
  assert.deepEqual(offer, { offerId: input.offerId, digest: filing.digest });
  assert.deepEqual(snapshot(db).map(([table, rows]) => [table, rows.length]),
    [['task_plan_offers', 1], ['task_plan_decisions', 0], ['task_plans', 0], ['task_plan_steps', 0], ['task_ledger', 0]]);
  assert.equal(JSON.stringify(snapshot(db)).includes(token), false, 'no replayable credential is stored');
  assert.deepEqual(store.offerSignedPlan(input, token), offer);
  const mint = changes => authority.admission.mintApproval({
    owner: authority.owner, agent: authority.agent, action: 'plan.offer', digest: filing.digest, ...changes,
  });
  for (const [label, bad] of [
    ['corrupt signature', corrupt(token)],
    ['wrong owner', mint({ owner: 'owner-b' })],
    ['wrong agent', mint({ agent: 'secondary' })],
    ['wrong digest', mint({ digest: 'b'.repeat(64) })],
    ['approve signature', answer(offer).token],
    ['decline signature', answer(offer, 'decline').token],
  ]) {
    assert.throws(() => store.offerSignedPlan(input, bad), { statusCode: 403 }, label);
    assert.equal(snapshot(db)[0][1].length, 1, `${label}: no offer written`);
  }
  for (const decision of ['approve', 'decline']) {
    assert.throws(() => store.decidePlan({ ...answer(offer, decision), token }), { statusCode: 403, reason: 'action' });
  }
  assert.equal(snapshot(db)[1][1].length, 0);
  // The legacy unsigned offer and signed decision path remain unchanged.
  const legacyDb = new DatabaseSync(':memory:');
  t.after(() => legacyDb.close());
  const legacy = openTaskStore(legacyDb, { planAuthority: authority });
  const legacyOffer = legacy.offerPlan(input);
  assert.deepEqual(legacyOffer, offer);
  assert.equal(legacy.decidePlan(answer(legacyOffer)).decision, 'approve');
});

test('review projects resolved multi-step gates without raw secrets, instructions, paths or writes', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const { authority, input } = fixture();
  const multi = structuredClone(input);
  const actor = `${authority.planAgent}+impl`;
  multi.declaration.tasks = [
    { key: 'impl-1', blueprint: 'impl', assignment: 'Implement the gate slice', for: actor },
    { key: 'review-1', blueprint: 'impl', assignment: 'Review the gate slice', for: actor,
      needs: ['impl-1'], inputs: { reviewOf: 'impl-1.handoff' } },
    { key: 'integration', blueprint: 'impl', assignment: 'Integrate the gate slice', for: actor,
      needs: ['review-1'], requires: { 'review-1.verdict': ['go', 'go_with_nits'] } },
  ];
  multi.options.catalog.blueprints.impl.instructions = 'SECRET_INSTRUCTION_95';
  multi.options.catalog.blueprints.impl.repository.remote = 'secretowner/secretrepo';
  multi.options.catalog.blueprints.impl.repository.base = 'secretbase';
  multi.options.catalog.profiles.standard.description = 'SECRET_PROFILE_95';
  const store = openTaskStore(db, { planAuthority: authority });
  const digest = planFilingDigest(multi).digest;
  const token = authority.admission.mintApproval({
    owner: authority.owner, agent: authority.agent, action: 'plan.offer', digest,
  });
  const offer = store.offerSignedPlan(multi, token);
  const before = snapshot(db);
  const review = store.reviewPlanOffer({ scope: multi.scope, options: multi.options, offerId: multi.offerId });
  assert.deepEqual([review.offerId, review.digest], [offer.offerId, offer.digest]);
  assert.deepEqual([review.board, review.channel], ['private/plan', 'private/plan']);
  assert.equal(review.decision, null);
  assert.equal(review.finishRequired, true);
  assert.deepEqual(review.steps.map(step => step.key), ['impl-1', 'review-1', 'integration']);
  for (const step of review.steps) {
    assert.equal(step.blueprint, 'impl');
    assert.deepEqual(step.tools, multi.options.catalog.blueprints.impl.tools);
    assert.equal(step.model.profile, 'standard');
    assert.equal(step.model.model, 'plan-model');
    assert.equal(step.catalogRevision, 'a'.repeat(64));
    assert.match(step.snapshotRevision, /^[0-9a-f]{64}$/);
  }
  const [root, reviewStep, integration] = review.steps;
  assert.equal(root.assignment, 'Implement the gate slice');
  assert.deepEqual([root.needs, root.inputs, root.requires], [[], {}, {}]);
  assert.deepEqual([reviewStep.needs, reviewStep.inputs, reviewStep.requires],
    [['impl-1'], { reviewOf: 'impl-1.handoff' }, {}]);
  assert.deepEqual([integration.needs, integration.inputs, integration.requires],
    [['review-1'], {}, { 'review-1.verdict': ['go', 'go_with_nits'] }]);
  const text = JSON.stringify(review);
  for (const secret of ['SECRET_INSTRUCTION_95', 'SECRET_PROFILE_95', 'secretowner/secretrepo', 'secretbase', 'instructions']) {
    assert.equal(text.includes(secret), false, secret);
  }
  assert.deepEqual(snapshot(db), before, 'review writes nothing');
});

test('review refuses changed scope, identities, origin, session, policy or stale digest without writes', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const { authority, input } = fixture();
  const store = openTaskStore(db, { planAuthority: authority });
  const digest = planFilingDigest(input).digest;
  const token = authority.admission.mintApproval({
    owner: authority.owner, agent: authority.agent, action: 'plan.offer', digest,
  });
  store.offerSignedPlan(input, token);
  const before = snapshot(db);
  const request = (options = input.options, scope = input.scope) => ({ scope, options, offerId: input.offerId });
  const options = patch => ({ ...structuredClone(input.options), ...patch });
  const catalog = structuredClone(input.options.catalog);
  catalog.blueprints.impl.instructions += ' Changed after offer.';
  for (const [label, review] of [
    ['wrong scope', request(input.options, `${input.scope}-other`)],
    ['wrong owner', request(options({ owner: 'pilot:user:other' }))],
    ['wrong agent', request(options({ agent: 'pilot:user:other' }))],
    ['changed origin', request(options({ originTurnId: 'turn-other' }))],
    ['changed session', request(options({ parentSessionId: '7777' }))],
    ['changed policy', request(options({ policy: { requiredChannel: 'other/channel' } }))],
    ['stale digest', request(options({ catalog }))],
  ]) {
    assert.throws(() => store.reviewPlanOffer(review), label);
    assert.deepEqual(snapshot(db), before, `${label}: no writes`);
  }
  const otherOwner = openTaskStore(db, { planAuthority: { ...authority, owner: 'owner-b' } });
  assert.throws(() => otherOwner.reviewPlanOffer(request()), 'different configured owner');
  const otherAgent = openTaskStore(db, { planAuthority: { ...authority, agent: 'secondary' } });
  assert.throws(() => otherAgent.reviewPlanOffer(request()), 'different configured agent');
  assert.deepEqual(snapshot(db), before);
  assert.equal(store.reviewPlanOffer(request()).digest, digest);
  assert.deepEqual(snapshot(db), before);
});
