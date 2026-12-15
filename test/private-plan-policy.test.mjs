import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PLAN_FILING_ACTION } from '../src/plan-declaration.mjs';
import { createPrivatePlanPolicy } from '../src/private-plan-policy.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { openTurnStore } from '../src/turn-store.mjs';
import { fixture } from './helpers/plan-decision-fixture.mjs';

// #95 private plan policy: one browser owner, one worker and one mapped assignment principal over a real turn store and
// real Task ledger. Every request is exercised without mocking; the host supplies the current grant, catalog and turn.
const count = (db, table) => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
const counts = db => Object.fromEntries([
  'task_plan_offers', 'task_plan_decisions', 'task_plans', 'task_plan_steps', 'task_ledger',
].map(table => [table, count(db, table)]));
const step = (overrides = {}) => ({
  key: 'impl-1', blueprint: 'impl', assignment: 'Implement the approved plan step', ...overrides,
});
const declaration = (tasks = [step()], overrides = {}) => ({
  board: 'private/plan', channel: 'private/plan', idempotencyKey: 'plan-95-policy', tasks, ...overrides,
});
const mappedAgent = fixture().authority.planAgent;
function make(t, opts = {}) {
  const fx = fixture();
  const { owner: baseOwner, agent: baseAgent, planAgent: basePlanAgent, admission } = fx.authority;
  const owner = opts.owner ?? baseOwner;
  const agent = opts.agent ?? baseAgent;
  const planAgent = opts.planAgent ?? basePlanAgent;
  const turns = openTurnStore(':memory:');
  const db = new DatabaseSync(':memory:');
  t.after(() => { turns.db.close(); db.close(); });
  const clientId = 'browser-turn-1';
  const turnKey = turns.key({ owner, agent, id: clientId });
  const scope = turns.sessionKey({ owner, agent });
  turns.admit({ owner, agent, clientId, piTurn: opts.legacyPiTurn ? clientId : turnKey, text: 'Please plan the work' });
  const catalog = structuredClone(fx.input.options.catalog);
  catalog.blueprints.impl.role = 'task';
  catalog.blueprints.review = { ...structuredClone(catalog.blueprints.impl), role: 'task' };
  catalog.blueprints.chat = { ...structuredClone(catalog.blueprints.impl), role: 'conversation' };
  catalog.blueprints.orch = { ...structuredClone(catalog.blueprints.impl), role: 'task', orchestrator: true };
  const state = {
    turn: { workSessions: true, isRoom: false, conversationId: 42, submissionId: 17, sessionId: scope },
    grant: { owner, agent, planAgent, board: 'private/plan', canPost: true, canLabel: true, maxTasks: 3, allowedBlueprints: ['impl'] },
    catalog, globalContextRevision: null,
  };
  const policy = createPrivatePlanPolicy({ owner, agent, planAgent, admission, turnStore: turns, current: () => state });
  const store = openTaskStore(db, { planAuthority: policy.planAuthority });
  return { fx, owner, agent, planAgent, turns, turnKey, scope, state, policy, db, store };
}

let sequence = 0;
const offerId = () => `offer-${++sequence}`;
const signed = (s, digest, decision = 'approve') => s.fx.authority.admission.mintApproval({
  owner: s.owner, agent: s.agent,
  action: decision === 'approve' ? PLAN_FILING_ACTION : 'plan.decline', digest,
});
function refusesOffer(s, label, { plan = declaration(), extra = {}, turnKey = s.turnKey } = {}) {
  const before = count(s.db, 'task_plan_offers');
  assert.throws(() => s.store.offerPlan(s.policy.offerInput(turnKey, { offerId: offerId(), declaration: plan, ...extra })),
    label);
  assert.equal(count(s.db, 'task_plan_offers'), before, `${label}: no offer written`);
}

test('a private policy offers, approves with signed retry, and records a decline', t => {
  const s = make(t);
  const offered = s.policy.offerInput(s.turnKey, { offerId: 'offer-ok', declaration: declaration() });
  assert.equal(offered.scope, s.scope);
  assert.equal(offered.originTurnId, s.turnKey);
  const offer = s.store.offerPlan(offered);
  assert.deepEqual(counts(s.db), { task_plan_offers: 1, task_plan_decisions: 0, task_plans: 0, task_plan_steps: 0, task_ledger: 0 });
  // A later turn cannot answer in place of the origin. A human can still sign the exact pending offer.
  s.turns.advance({ id: s.turnKey, state: 'done' });
  const next = s.turns.key({ owner: s.owner, agent: s.agent, id: 'later' });
  s.turns.admit({ owner: s.owner, agent: s.agent, clientId: 'later', piTurn: next, text: 'Next topic' });
  const request = { ...offer, decision: 'approve', token: signed(s, offer.digest) };
  assert.throws(() => s.store.decidePlan(s.policy.decisionInput(next, request)),
    { statusCode: 404, code: 'plan_offer_not_found' });
  const decide = () => s.store.decidePlan(s.policy.decisionInput(s.turnKey, request));
  const decided = decide();
  assert.equal(decided.decision, 'approve');
  assert.ok(decided.planId);
  const plan = s.db.prepare('SELECT * FROM task_plans WHERE plan_id=?').get(decided.planId);
  assert.deepEqual([plan.owner, plan.agent, plan.scope, plan.origin_turn_id, plan.board, plan.channel],
    [s.owner, s.agent, s.scope, s.turnKey, 'private/plan', 'private/plan']);
  const task = s.db.prepare(`SELECT t.* FROM task_ledger t JOIN task_plan_steps p ON p.task_id=t.id
    WHERE p.plan_id=?`).get(decided.planId);
  assert.deepEqual([task.owner, task.agent, task.scope, task.parent_session_id, task.origin_turn_id],
    [s.owner, s.agent, s.scope, '42', s.turnKey]);
  const approved = counts(s.db);
  assert.deepEqual(approved, { task_plan_offers: 1, task_plan_decisions: 1, task_plans: 1, task_plan_steps: 1, task_ledger: 1 });
  assert.deepEqual(decide(), decided, 'the signed retry returns the original filing');
  assert.deepEqual(counts(s.db), approved);
  const second = s.store.offerPlan(s.policy.offerInput(s.turnKey, { offerId: 'offer-decline', declaration: declaration() }));
  const declined = s.store.decidePlan(s.policy.decisionInput(s.turnKey, {
    offerId: second.offerId, digest: second.digest, decision: 'decline', token: signed(s, second.digest, 'decline'),
  }));
  assert.equal(declined.decision, 'decline');
  assert.equal(declined.planId, null);
  assert.deepEqual(counts(s.db), {
    task_plan_offers: 2, task_plan_decisions: 2, task_plans: 1, task_plan_steps: 1, task_ledger: 1,
  });
});
test('the policy refuses caller options, foreign or non-browser turns and unavailable grants', t => {
  refusesOffer(make(t), 'caller options', { extra: { options: { owner: 'forged' } } });
  assert.throws(() => make(t, { owner: 'device:pad' }), /invalid private plan identities/);
  {
    const s = make(t);
    const foreign = s.turns.key({ owner: 'owner-b', agent: s.agent, id: 'foreign-turn' });
    s.turns.admit({ owner: 'owner-b', agent: s.agent, clientId: 'foreign-turn', piTurn: foreign, text: 'foreign' });
    refusesOffer(s, 'foreign owner', { turnKey: foreign });
    refusesOffer(s, 'unadmitted turn', { turnKey: '0'.repeat(64) });
  }
  refusesOffer(make(t, { legacyPiTurn: true }), 'legacy Pi turn id');
  for (const [label, patch] of [
    ['wrong grant owner', s => { s.state.grant.owner = 'owner-b'; }],
    ['wrong grant agent', s => { s.state.grant.agent = 'secondary'; }],
    ['wrong grant actor', s => { s.state.grant.planAgent = 'pilot:user:other'; }],
    ['room', s => { s.state.turn.isRoom = true; }],
    ['work sessions off', s => { s.state.turn.workSessions = false; }],
    ['unplaced conversation', s => { s.state.turn.conversationId = null; }],
    ['unplaced submission', s => { s.state.turn.submissionId = undefined; }],
    ['wrong scope', s => { s.state.turn.sessionId = '0'.repeat(64); }],
    ['missing grant', s => { s.state.grant = undefined; }],
    ['posting revoked', s => { s.state.grant.canPost = false; }],
    ['labelling revoked', s => { s.state.grant.canLabel = false; }],
    ['cross-board grant', s => { s.state.grant.board = 'other/board'; }],
  ]) {
    const s = make(t);
    patch(s);
    refusesOffer(s, label);
  }
});
test('the policy refuses wrong actors, blueprint roles, widening and oversize declarations', t => {
  for (const [label, plan] of [
    ['declaration agent', declaration(undefined, { agent: mappedAgent })],
    ['declaration actor', declaration(undefined, { actor: `${mappedAgent}+impl` })],
    ['step for actor', declaration([step({ for: `${mappedAgent}+impl` })])],
    ['step wrong actor', declaration([step({ actor: 'pilot:user:other+impl' })])],
  ]) refusesOffer(make(t), label, { plan });
  refusesOffer(make(t), 'blueprint outside grant', { plan: declaration([step({ blueprint: 'review' })]) });
  for (const [label, blueprint] of [['conversation role', 'chat'], ['orchestrator task', 'orch']]) {
    const s = make(t);
    s.state.grant.allowedBlueprints = ['impl', blueprint];
    refusesOffer(s, `${label} named by grant`, { plan: declaration([step({ blueprint })]) });
  }
  const widened = Array.from({ length: 4 }, (_, i) => step({ key: `impl-${i + 1}` }));
  refusesOffer(make(t), 'widening grant maxTasks', { plan: declaration(widened) });
  const oversized = make(t);
  oversized.state.grant.maxTasks = 100;
  const many = Array.from({ length: 101 }, (_, i) => step({ key: `impl-${i + 1}` }));
  refusesOffer(oversized, 'oversize plan', { plan: declaration(many) });
});
test('the policy re-reads catalog, Conversation and global context before review and decision', t => {
  const s = make(t);
  const offer = s.store.offerPlan(s.policy.offerInput(s.turnKey, { offerId: 'offer-recheck', declaration: declaration() }));
  const review = () => s.store.reviewPlanOffer(s.policy.reviewInput(s.turnKey, offer.offerId));
  assert.equal(review().digest, offer.digest);
  assert.equal(review().decision, null);
  const baseline = structuredClone(s.state);
  const restore = () => { Object.assign(s.state, structuredClone(baseline)); };
  const token = signed(s, offer.digest);
  const input = extra => ({ offerId: offer.offerId, digest: offer.digest, decision: 'approve', token, ...extra });
  assert.throws(() => s.store.decidePlan(s.policy.decisionInput(s.turnKey, input({ options: { owner: 'forged' } }))),
    'decision caller options');
  assert.equal(count(s.db, 'task_plan_decisions'), 0);
  for (const [label, patch] of [
    ['blueprint no longer granted', () => { s.state.grant.allowedBlueprints = ['review']; }],
    ['changed catalog', () => { s.state.catalog.blueprints.impl.instructions += ' Changed after offer.'; }],
    ['moved Conversation', () => { s.state.turn.conversationId = 43; }],
    ['changed context', () => { s.state.globalContextRevision = 'b'.repeat(64); }],
    ['revoked grant', () => { s.state.grant.canPost = false; }],
  ]) {
    patch();
    assert.throws(review, label);
    assert.throws(() => s.store.decidePlan(s.policy.decisionInput(s.turnKey, input({}))), label);
    assert.equal(count(s.db, 'task_plan_decisions'), 0, `${label}: no decision written`);
    restore();
  }
  assert.ok(s.store.decidePlan(s.policy.decisionInput(s.turnKey, input({}))).planId);
  assert.equal(review().decision, 'approve');
  // A committed receipt is not a grant. Do not recover it through changed execution pins or policy.
  const committed = counts(s.db);
  s.state.catalog.blueprints.impl.instructions += ' Changed after approval.';
  assert.throws(() => s.store.decidePlan(s.policy.decisionInput(s.turnKey, input({}))), { code: 'offer_revision_mismatch' });
  restore();
  s.state.grant.canPost = false;
  assert.throws(() => s.store.decidePlan(s.policy.decisionInput(s.turnKey, input({}))), /invalid or revoked/);
  assert.deepEqual(counts(s.db), committed);
});
