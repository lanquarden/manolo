import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  MAX_PLAN_NEEDS, MAX_PLAN_TASKS, PLAN_FILING_ACTION, planFilingDigest,
} from '../src/plan-declaration.mjs';
import { planOfferReceipt, planOfferReview } from '../src/plan-offer-view.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { fixture } from './helpers/plan-decision-fixture.mjs';

// #95 relay plan-offer view: real signed offers in the real SQLite ledger, then adversarial wire mutations.
const OFFER_FIELDS = ['offerId', 'digest', 'board', 'channel', 'finishRequired', 'decision', 'steps'];
const STEP_FIELDS = [
  'key', 'assignment', 'blueprint', 'needs', 'inputs', 'requires',
  'model', 'catalogRevision', 'snapshotRevision', 'tools', 'repository',
];

function signedLedger(t, { decision } = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const { authority, input } = fixture();
  const work = structuredClone(input);
  const actor = `${authority.planAgent}+impl`;
  work.declaration.tasks = [
    { key: 'impl-1', blueprint: 'impl', assignment: 'Implement the private slice', for: actor },
    { key: 'review-1', blueprint: 'impl', assignment: 'Review the private slice', for: actor,
      needs: ['impl-1'], inputs: { reviewOf: 'impl-1.handoff' } },
    { key: 'integration', blueprint: 'impl', assignment: 'Integrate the reviewed slice', for: actor,
      needs: ['review-1'], requires: { 'review-1.verdict': ['go', 'go_with_nits'] } },
  ];
  work.options.catalog.blueprints.impl.instructions = 'SECRET_INSTRUCTION_95';
  work.options.catalog.blueprints.impl.repository = { remote: '/private/offered-repository-95', base: 'main' };
  work.options.catalog.profiles.standard.description = 'SECRET_PROFILE_95';
  const store = openTaskStore(db, { planAuthority: authority });
  const digest = planFilingDigest(work).digest;
  const token = authority.admission.mintApproval({
    owner: authority.owner, agent: authority.agent, action: 'plan.offer', digest,
  });
  const offer = store.offerSignedPlan(work, token);
  if (decision) {
    const action = decision === 'approve' ? PLAN_FILING_ACTION : 'plan.decline';
    store.decidePlan({
      ...offer,
      decision,
      token: authority.admission.mintApproval({
        owner: authority.owner, agent: authority.agent, action, digest: offer.digest,
      }),
      scope: work.scope,
      options: work.options,
    });
  }
  const review = store.reviewPlanOffer({ scope: work.scope, options: work.options, offerId: work.offerId });
  return { offer, review, store, work };
}

test('shared approval requires an exact filing state and exposes no reservation details', t => {
  const { review } = signedLedger(t);
  const shared = { ...review, board: 'shared/team', channel: 'team/work', decision: 'approve' };
  for (const filing of ['pending', 'linked']) {
    const view = { ...shared, filing };
    assert.deepEqual(planOfferReview(view, review.offerId), view);
    for (const patch of [{ decision: null }, { decision: 'decline' }, { request: 'private' }]) {
      assert.equal(planOfferReview({ ...view, ...patch }, review.offerId), undefined);
    }
  }
  assert.equal(planOfferReview(shared, review.offerId), undefined);
  assert.equal(planOfferReview({ ...shared, filing: 'done' }, review.offerId), undefined);
});

test('planOfferReceipt projects only the exact signed/preview receipt for the requested safe offer id', t => {
  const { offer, review } = signedLedger(t);
  assert.deepEqual(planOfferReceipt(offer, offer.offerId), { offerId: offer.offerId, digest: offer.digest });
  assert.deepEqual(planOfferReceipt(structuredClone(offer), offer.offerId), offer);
  assert.equal(planOfferReview(review, review.offerId).offerId, offer.offerId);

  const badReceipts = [
    null, undefined, [], 'offer', 42,
    { ...offer, offerId: 'other-offer' },
    { offerId: offer.offerId },
    { digest: offer.digest },
    { ...offer, extra: true },
    { ...offer, digest: offer.digest.toUpperCase() },
    { ...offer, digest: offer.digest.slice(0, 63) },
    { ...offer, digest: `${offer.digest}0` },
    { ...offer, digest: 'g'.repeat(64) },
    { ...offer, digest: 7 },
    Object.assign(Object.create({ inherited: true }), offer),
  ];
  for (const raw of badReceipts) assert.equal(planOfferReceipt(raw, offer.offerId), undefined);
  for (const offerId of [undefined, '', 'bad id', 'offer/bad', 'offer.bad', 'a'.repeat(129), 'offer\n']) {
    assert.equal(planOfferReceipt(offer, offerId), undefined);
  }
  const withSymbol = { ...offer, [Symbol('extra')]: 1 };
  assert.equal(planOfferReceipt(withSymbol, offer.offerId), undefined);
});

test('planOfferReview projects the exact ledger review for null, approve and decline decisions', t => {
  for (const decision of [null, 'approve', 'decline']) {
    const { offer, review } = signedLedger(t, decision ? { decision } : {});
    assert.deepEqual(planOfferReview(review, offer.offerId), review);
    assert.equal(review.decision, decision);
    const serialized = JSON.stringify(planOfferReview(review, offer.offerId));
    for (const secret of [
      'SECRET_INSTRUCTION_95', 'SECRET_PROFILE_95', '/private/offered-repository-95',
      'instructions', 'remote', 'declaration', 'options', 'scope',
    ]) assert.equal(serialized.includes(secret), false, secret);
  }
});

test('planOfferReview rejects malformed top-level shapes, identifiers and decisions', t => {
  const { offer, review } = signedLedger(t);
  assert.deepEqual(Object.keys(review).sort(), [...OFFER_FIELDS].sort());
  assert.deepEqual(Object.keys(review.steps[0]).sort(), [...STEP_FIELDS].sort());
  assert.deepEqual(review.steps.map(step => [step.key, step.needs, step.inputs, step.requires]), [
    ['impl-1', [], {}, {}],
    ['review-1', ['impl-1'], { reviewOf: 'impl-1.handoff' }, {}],
    ['integration', ['review-1'], {}, { 'review-1.verdict': ['go', 'go_with_nits'] }],
  ]);

  for (const raw of [null, undefined, [], 'review', 42, {}, structuredClone(offer)]) {
    assert.equal(planOfferReview(raw, offer.offerId), undefined);
  }
  for (const field of OFFER_FIELDS) {
    const missing = structuredClone(review);
    delete missing[field];
    assert.equal(planOfferReview(missing, offer.offerId), undefined, `missing ${field}`);
  }
  for (const field of ['instructions', 'repository', 'declaration', 'options', 'token', 'parentSessionId']) {
    const extra = { ...structuredClone(review), [field]: 'leak' };
    assert.equal(planOfferReview(extra, offer.offerId), undefined, `extra ${field}`);
  }
  assert.equal(planOfferReview({ ...review, [Symbol('x')]: 1 }, offer.offerId), undefined);
  assert.equal(planOfferReview({ ...review, offerId: 'other' }, offer.offerId), undefined);
  assert.equal(planOfferReview(review, 'other-offer'), undefined);
  assert.equal(planOfferReview(review, 'offer/bad'), undefined);
  assert.equal(planOfferReview(review, undefined), undefined);
  assert.equal(planOfferReview({ ...review, digest: review.digest.toUpperCase() }, offer.offerId), undefined);
  assert.equal(planOfferReview({ ...review, board: 'other/board' }, offer.offerId), undefined);
  assert.equal(planOfferReview({ ...review, channel: 'other/channel' }, offer.offerId), undefined);
  assert.equal(planOfferReview({ ...review, channel: 'private/plan/extra' }, offer.offerId), undefined);
  for (const bad of [false, 0, 1, 'true', null, undefined]) {
    assert.equal(planOfferReview({ ...review, finishRequired: bad }, offer.offerId), undefined, String(bad));
  }
  for (const bad of ['approved', '', 'APPROVE', true, undefined]) {
    assert.equal(planOfferReview({ ...review, decision: bad }, offer.offerId), undefined, String(bad));
  }
  for (const decision of [null, 'approve', 'decline']) {
    assert.equal(planOfferReview({ ...review, decision }, offer.offerId)?.decision, decision);
  }
  const inherited = Object.assign(Object.create({ extra: true }), review);
  assert.equal(planOfferReview(inherited, offer.offerId), undefined);
});

test('planOfferReview rejects malformed steps, nested keys, models, tools and repositories', t => {
  const { offer, review } = signedLedger(t);
  const reject = mutate => {
    const raw = structuredClone(review);
    mutate(raw);
    assert.equal(planOfferReview(raw, offer.offerId), undefined);
  };
  for (const field of STEP_FIELDS) reject(raw => { delete raw.steps[0][field]; });
  for (const field of ['instructions', 'for', 'labels', 'blueprintRevision', 'remote', 'tokens', 'scope']) {
    reject(raw => { raw.steps[0][field] = 'leak'; });
  }
  for (const steps of [null, [], 'steps', {}, Array.from({ length: MAX_PLAN_TASKS + 1 }, (_, i) => ({
    ...structuredClone(review.steps[0]), key: `step-${i}`,
  }))]) reject(raw => { raw.steps = steps; });
  reject(raw => { delete raw.steps[0].key; });
  reject(raw => { raw.steps[1].key = raw.steps[0].key; });
  for (const key of ['Bad', 'bad key', '../bad', 'toString', 'a'.repeat(65), 7]) {
    reject(raw => { raw.steps[0].key = key; });
  }
  for (const assignment of ['', '   ', '/home/ada/private', 'PRIVATE-plan', 'Bearer token', 'a'.repeat(4001),
    'Implement\u0000slice', 'Implement\u202eslice', ' Implement trimmed', 'Line\r\nbreak']) {
    reject(raw => { raw.steps[0].assignment = assignment; });
  }

  reject(raw => { raw.steps[0].blueprint = '../impl'; });
  reject(raw => { raw.steps[0].blueprint = 'Impl'; });
  reject(raw => { raw.steps[0].needs = ['missing']; });
  reject(raw => { raw.steps[0].needs = ['impl-1']; });
  reject(raw => { raw.steps[1].needs = ['impl-1', 'impl-1']; });
  reject(raw => { raw.steps[1].needs = ['../impl-1']; });
  reject(raw => { raw.steps[1].needs = new Array(MAX_PLAN_NEEDS + 1).fill('impl-1'); });
  reject(raw => {
    raw.steps[0].needs = ['review-1'];
    raw.steps[1].needs = ['impl-1'];
    raw.steps[1].inputs = {};
  });
  reject(raw => { raw.steps[1].needs = ['integration']; });

  reject(raw => { raw.steps[1].inputs = { reviewOf: 'review-1.handoff' }; });
  reject(raw => { raw.steps[1].inputs = { reviewOf: '../impl-1.handoff' }; });
  reject(raw => { raw.steps[1].inputs = { reviewOf: '/private/impl-1.handoff' }; });
  reject(raw => { raw.steps[1].inputs = { reviewOf: 'impl-1.handoff', other: 'x' }; });
  reject(raw => { raw.steps[1].inputs = []; });
  reject(raw => { raw.steps[0].requires = { 'impl-1.verdict': ['go'] }; });
  reject(raw => { raw.steps[2].requires = { 'review-1.verdict': ['unstated'] }; });
  reject(raw => { raw.steps[2].requires = { 'review-1.verdict': ['go', 'go'] }; });
  reject(raw => { raw.steps[2].requires = { 'review-1.verdict': ['no_go', 'go'] }; });
  reject(raw => { raw.steps[2].requires = { 'review-1.verdict': [] }; });
  reject(raw => { raw.steps[2].requires = { 'review-1.verdict': ['go', 'not_a_verdict'] }; });
  reject(raw => { raw.steps[2].requires = { 'other.verdict': ['go'] }; });
  reject(raw => { raw.steps[2].requires = { 'review-1.other': ['go'] }; });

  for (const model of [
    { profile: 'standard' },
    { model: 'plan-model' },
    { profile: 'standard', model: 'plan-model', provider: 'extra' },
    { profile: 'Standard', model: 'plan-model' },
    { profile: 'standard', model: '../plan-model' },
    { profile: 'standard', model: '/plan-model' },
    { profile: 'standard', model: 'plan-model//x' },
    { profile: 'standard', model: 'PRIVATE-plan-model' },
    { profile: 'standard', model: 'plan-model', thinkingLevel: 'extreme' },
    { profile: 'standard', model: 'plan-model', thinkingLevel: 'medium', extra: true },
    [],
  ]) reject(raw => { raw.steps[0].model = model; });

  for (const tools of [
    null, [], 'tools', ['read', 'read'], ['../tool'], ['Good'], ['a'.repeat(65)],
    Array.from({ length: 65 }, (_, i) => `tool_${i}`), [1],
  ]) reject(raw => { raw.steps[0].tools = tools; });

  for (const repository of ['/private/offered-repository-95', '../repo', 'https://example.invalid/repo',
    'owner/repo', 'Bad', { name: 'impl' }]) {
    reject(raw => { raw.steps[0].repository = repository; });
  }
  for (const field of ['catalogRevision', 'snapshotRevision']) {
    reject(raw => { raw.steps[0][field] = raw.steps[0][field].toUpperCase(); });
    reject(raw => { raw.steps[0][field] = 'not-sha'; });
  }
  const noRepo = structuredClone(review);
  noRepo.steps[0].repository = null;
  assert.equal(planOfferReview(noRepo, offer.offerId).steps[0].repository, null);
});
