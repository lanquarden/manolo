import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PLAN_FILING_ACTION, planFilingDigest } from '../src/plan-declaration.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { fixture } from './helpers/plan-decision-fixture.mjs';

// #95 ledger-only plan decisions: real Ed25519 approvals over the filing digest, real SQLite offers and decision receipts,
// and one transaction for the receipt plus local filing. No route, tool or scheduler caller is exercised here.

const count = (db, table) => db.prepare(`SELECT count(*) AS c FROM ${table}`).get().c;

function counts(db) {
  return {
    offers: count(db, 'task_plan_offers'),
    decisions: count(db, 'task_plan_decisions'),
    plans: count(db, 'task_plans'),
    steps: count(db, 'task_plan_steps'),
    tasks: count(db, 'task_ledger'),
  };
}

const rowText = (db, table) => JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all());

test('a signed approval files one plan and records the decision receipt', () => {
  const db = new DatabaseSync(':memory:');
  const { authority, input, answer } = fixture();
  const store = openTaskStore(db, { planAuthority: authority });

  assert.deepEqual(counts(db), { offers: 0, decisions: 0, plans: 0, steps: 0, tasks: 0 });
  const expected = planFilingDigest(input);
  assert.equal(expected.ok, true);

  const offer = store.offerPlan(input);
  assert.equal(offer.offerId, input.offerId);
  assert.equal(offer.digest, expected.digest);
  assert.deepEqual(counts(db), { offers: 1, decisions: 0, plans: 0, steps: 0, tasks: 0 });
  assert.ok(rowText(db, 'task_plan_offers').includes(offer.offerId));
  assert.ok(rowText(db, 'task_plan_offers').includes(offer.digest));

  const approval = answer(offer);
  const decided = store.decidePlan(approval);
  assert.ok(!rowText(db, 'task_plan_decisions').includes(approval.token));
  assert.equal(decided.offerId, offer.offerId);
  assert.equal(decided.digest, offer.digest);
  assert.equal(decided.decision, 'approve');
  assert.equal(typeof decided.planId, 'string');
  assert.ok(decided.planId.length > 0);
  assert.deepEqual(counts(db), { offers: 1, decisions: 1, plans: 1, steps: 1, tasks: 1 });

  const decision = db.prepare('SELECT * FROM task_plan_decisions WHERE offer_id=?').get(offer.offerId);
  assert.equal(decision.digest, offer.digest);
  assert.equal(decision.decision, 'approve');
  assert.equal(decision.plan_id, decided.planId);
  assert.equal(decision.signer_owner, authority.owner);
  assert.equal(decision.signer_agent, authority.agent);
  assert.equal(decision.kid, 'k1');
  assert.equal(decision.approval_action, PLAN_FILING_ACTION);
  assert.equal(decision.token_hash, createHash('sha256').update(approval.token).digest('hex'));

  const plan = db.prepare('SELECT * FROM task_plans WHERE plan_id=?').get(decided.planId);
  assert.equal(plan.scope, input.scope);
  // The mapped identities are for the declaration, not the worker's execution and delivery fences.
  const mapped = db.prepare('SELECT owner, agent FROM task_plan_offers WHERE offer_id=?').get(offer.offerId);
  assert.equal(mapped.owner, authority.planOwner);
  assert.equal(mapped.agent, authority.planAgent);
  assert.equal(plan.owner, authority.owner);
  assert.equal(plan.agent, authority.agent);
  assert.equal(plan.idempotency_key, input.declaration.idempotencyKey);
  const step = db.prepare('SELECT * FROM task_plan_steps WHERE plan_id=?').get(decided.planId);
  const task = db.prepare('SELECT * FROM task_ledger WHERE id=?').get(step.task_id);
  assert.equal(task.owner, authority.owner);
  assert.equal(task.agent, authority.agent);
});

test('offers are immutable: an identical reoffer replays and a changed payload is refused', () => {
  const db = new DatabaseSync(':memory:');
  const { authority, input } = fixture();
  const store = openTaskStore(db, { planAuthority: authority });

  const offer = store.offerPlan(input);
  const reoffer = store.offerPlan(input);
  assert.equal(reoffer.offerId, offer.offerId);
  assert.equal(reoffer.digest, offer.digest);
  assert.deepEqual(counts(db), { offers: 1, decisions: 0, plans: 0, steps: 0, tasks: 0 });

  const changed = structuredClone(input);
  changed.declaration.tasks[0].assignment = 'A different assignment for the same offer';
  assert.throws(() => store.offerPlan(changed));
  assert.deepEqual(counts(db), { offers: 1, decisions: 0, plans: 0, steps: 0, tasks: 0 });
  const stored = rowText(db, 'task_plan_offers');
  assert.ok(stored.includes(offer.offerId));
  assert.ok(stored.includes(offer.digest));
});

test('an identical valid decision replays in place and after a ledger restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'manolo-plan-decisions-'));
  const file = join(dir, 'ledger.sqlite');
  let db = new DatabaseSync(file);
  try {
    const { authority, input, answer } = fixture();
    let store = openTaskStore(db, { planAuthority: authority });
    const offer = store.offerPlan(input);
    const approval = answer(offer);
    // A second ledger connection has already read the same offer. Both answers are validly signed.
    const peer = new DatabaseSync(file);
    const responder = openTaskStore(peer, { planAuthority: authority });
    const decline = answer(responder.offerPlan(input), 'decline');
    const first = store.decidePlan(approval);
    try {
      assert.throws(() => responder.decidePlan(decline));
      assert.deepEqual(responder.decidePlan(approval), first);
    } finally {
      peer.close();
    }
    assert.equal(first.decision, 'approve');

    const expected = { offers: 1, decisions: 1, plans: 1, steps: 1, tasks: 1 };
    const replay = store.decidePlan(approval);
    assert.equal(replay.offerId, first.offerId);
    assert.equal(replay.digest, first.digest);
    assert.equal(replay.decision, first.decision);
    assert.equal(replay.planId, first.planId);
    assert.deepEqual(counts(db), expected);

    db.close();
    db = new DatabaseSync(file);
    store = openTaskStore(db, { planAuthority: authority });
    const restarted = store.decidePlan(approval);
    assert.equal(restarted.offerId, first.offerId);
    assert.equal(restarted.digest, first.digest);
    assert.equal(restarted.decision, first.decision);
    assert.equal(restarted.planId, first.planId);
    assert.deepEqual(counts(db), expected);
  } finally {
    try {
      db.close();
    } catch {
      // Already closed before reopening.
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('two responders with different relay handles cannot record conflicting decisions', () => {
  const { authority, input, answer } = fixture();
  const other = { ...authority, owner: 'owner-b', agent: 'secondary' };

  // Approve first: a decline from the other handle is refused and the approval stays authoritative.
  let db = new DatabaseSync(':memory:');
  let store = openTaskStore(db, { planAuthority: authority });
  let offer = store.offerPlan(input);
  const otherStore = openTaskStore(db, { planAuthority: other });
  const otherDecline = {
    ...answer(offer, 'decline'),
    token: authority.admission.mintApproval({
      owner: other.owner, agent: other.agent, action: 'plan.decline', digest: offer.digest,
    }),
  };
  // Reconfiguring the relay identity must not transfer an outstanding offer, even before anyone answers.
  assert.throws(() => otherStore.decidePlan(otherDecline));
  const approved = store.decidePlan(answer(offer, 'approve'));
  assert.throws(() => otherStore.decidePlan(otherDecline));
  assert.deepEqual(counts(db), { offers: 1, decisions: 1, plans: 1, steps: 1, tasks: 1 });
  const decision = rowText(db, 'task_plan_decisions');
  assert.ok(decision.includes('approve'));
  assert.ok(decision.includes(approved.planId));

  // Decline first: an approve from the other handle is refused and creates no work.
  db = new DatabaseSync(':memory:');
  store = openTaskStore(db, { planAuthority: authority });
  offer = store.offerPlan(input);
  const declined = store.decidePlan(answer(offer, 'decline'));
  assert.equal(declined.planId, null);
  const otherStoreAgain = openTaskStore(db, { planAuthority: other });
  const otherApprove = {
    ...answer(offer, 'approve'),
    token: authority.admission.mintApproval({
      owner: other.owner, agent: other.agent, action: PLAN_FILING_ACTION, digest: offer.digest,
    }),
  };
  assert.throws(() => otherStoreAgain.decidePlan(otherApprove));
  assert.deepEqual(counts(db), { offers: 1, decisions: 1, plans: 0, steps: 0, tasks: 0 });
  assert.ok(rowText(db, 'task_plan_decisions').includes('decline'));
});

test('a signed decline records the decision and creates no plan, step or Task', () => {
  const db = new DatabaseSync(':memory:');
  const { authority, input, answer } = fixture();
  const store = openTaskStore(db, { planAuthority: authority });
  const offer = store.offerPlan(input);

  const declined = store.decidePlan(answer(offer, 'decline'));
  assert.equal(declined.offerId, offer.offerId);
  assert.equal(declined.digest, offer.digest);
  assert.equal(declined.decision, 'decline');
  assert.equal(declined.planId, null);
  assert.deepEqual(counts(db), { offers: 1, decisions: 1, plans: 0, steps: 0, tasks: 0 });
  const decision = rowText(db, 'task_plan_decisions');
  assert.ok(decision.includes(offer.offerId));
  assert.ok(decision.includes(offer.digest));
  assert.ok(decision.includes('decline'));

  const replay = store.decidePlan(answer(offer, 'decline'));
  assert.deepEqual(replay, declined);
  assert.equal(store.reviewPlanOffer(input).decision, 'decline');
  assert.throws(() => store.decidePlan(answer(offer)), { statusCode: 409, code: 'plan_decision_conflict' });
  assert.deepEqual(counts(db), { offers: 1, decisions: 1, plans: 0, steps: 0, tasks: 0 });

  // A new offer for the same declaration can still spend its filing key, without changing the prior receipt.
  const next = store.offerPlan({ ...input, offerId: 'new-offer' });
  assert.ok(store.decidePlan(answer(next)).planId);
  assert.deepEqual(store.decidePlan(answer(offer, 'decline')), declined);
  assert.deepEqual(counts(db), { offers: 2, decisions: 2, plans: 1, steps: 1, tasks: 1 });
});

test('a failed decision receipt rolls back the filing and the same approval succeeds on retry', () => {
  const db = new DatabaseSync(':memory:');
  const { authority, input, answer } = fixture();
  const store = openTaskStore(db, { planAuthority: authority });
  const offer = store.offerPlan(input);
  const approval = answer(offer, 'approve');

  db.exec(`CREATE TRIGGER inject_plan_decision_receipt_failure
    BEFORE INSERT ON task_plan_decisions
    BEGIN
      SELECT RAISE(ABORT, 'injected receipt failure');
    END`);
  assert.throws(() => store.decidePlan(approval), /injected receipt failure/);
  assert.deepEqual(counts(db), { offers: 1, decisions: 0, plans: 0, steps: 0, tasks: 0 });

  db.exec('DROP TRIGGER inject_plan_decision_receipt_failure');
  const decided = store.decidePlan(approval);
  assert.equal(decided.decision, 'approve');
  assert.ok(decided.planId);
  assert.deepEqual(counts(db), { offers: 1, decisions: 1, plans: 1, steps: 1, tasks: 1 });
});

test('a pre-existing legacy filePlan receipt is never adopted as an approved decision', () => {
  const db = new DatabaseSync(':memory:');
  const { authority, input, answer } = fixture();
  const store = openTaskStore(db, { planAuthority: authority });

  const legacy = store.filePlan(input.scope, input.declaration, input.options);
  assert.equal(legacy.idempotentReplay, false);
  assert.deepEqual(counts(db), { offers: 0, decisions: 0, plans: 1, steps: 1, tasks: 1 });

  assert.throws(() => store.decidePlan(answer(store.offerPlan(input))));
  const state = counts(db);
  assert.equal(state.decisions, 0);
  assert.equal(state.plans, 1);
  assert.equal(state.steps, 1);
  assert.equal(state.tasks, 1);
  assert.equal(db.prepare('SELECT plan_id FROM task_plans').get().plan_id, legacy.planId);
});
