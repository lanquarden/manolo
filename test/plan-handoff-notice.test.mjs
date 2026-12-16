import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openTaskStore } from '../src/task-store.mjs';
import { fixture } from './helpers/plan-decision-fixture.mjs';

function plan(t) {
  const { authority, input, answer } = fixture();
  const dir = mkdtempSync(join(tmpdir(), 'handoff-'));
  const path = join(dir, 'ledger.sqlite');
  let db;
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const reopen = () => {
    db?.close();
    db = new DatabaseSync(path);
    return openTaskStore(db, { planAuthority: authority });
  };
  const [first] = input.declaration.tasks;
  input.declaration.tasks.push({ ...first, key: 'inspect', assignment: 'Inspect the handoff',
    needs: [first.key], inputs: { reviewOf: first.key + '.handoff' } });
  const store = reopen();
  const offer = store.offerPlan(input);
  const approval = answer(offer);
  return { store, reopen, input, approval, scope: input.scope, dir };
}

function finish(store, fields = {}, beforeSettle) {
  const task = store.claim(Date.now());
  const ids = { taskId: task.id, executionId: task.execution_id, submissionId: 'sub-' + task.id };
  store.recordAdmission(ids);
  store.acceptFinish({ ...ids, summary: 'accepted', key: 'finish-' + task.id, ...fields });
  const settle = { ...ids, outcome: 'done', summary: 'done', key: 'done-' + task.id };
  beforeSettle?.(settle);
  store.settle(settle);
  store.settle(settle);
  return task.id;
}

const handoff = { evidence: { repository: 'lanquarden/manolo', base: 'b'.repeat(40), commit: 'a'.repeat(40) } };

test('a failed notice write rolls back both release and success; retry makes one notice', t => {
  const { store, approval, scope } = plan(t);
  store.decidePlan(approval);
  finish(store, handoff, settle => {
    store.db.exec(`CREATE TRIGGER cut BEFORE INSERT ON task_events WHEN NEW.kind='plan_handoff'
      BEGIN SELECT RAISE(ABORT, 'notice cut'); END`);
    assert.throws(() => store.settle(settle), /notice cut/);
    assert.deepEqual(store.db.prepare('SELECT status FROM task_ledger ORDER BY rowid').all().map(row => row.status),
      ['running', 'waiting']);
    assert.deepEqual(store.notices(scope), []);
    store.db.exec('DROP TRIGGER cut');
  });
  assert.equal(store.pendingNotices(scope).length, 1);
  assert.ok(store.claim(Date.now()).review_snapshot);
});

test('only the actual binding changes delivery; a missing handoff still steers', t => {
  const { store, approval, scope } = plan(t);
  store.decidePlan(approval);
  const id = finish(store);
  assert.deepEqual(store.dueConversationOutcomes().map(e => e.outcome.taskId), [id]);
  assert.deepEqual(store.pendingNotices(scope), []);
  assert.equal(store.claim(Date.now()), undefined);
});

test('one committed handoff has one private notice, no steer receipt and an ordinary final result', t => {
  const { store, approval, scope, reopen } = plan(t);
  store.decidePlan(approval);
  const source = finish(store, handoff);
  const next = reopen();
  const notes = next.pendingNotices(scope);
  assert.deepEqual(notes.map(e => e.task_id), [source]);
  assert.deepEqual(next.pendingNotices('different-scope'), []);
  assert.deepEqual(next.dueConversationOutcomes(), []);
  assert.throws(() => next.recordConversationOutcome({
    seq: notes[0].seq, sessionId: scope, conversationId: 4242, submissionId: 'not-a-steer',
  }), /No root Task outcome/);
  const leaf = finish(next, { verdict: 'go' });
  assert.deepEqual(next.dueConversationOutcomes().map(e => e.outcome.taskId), [leaf]);
  assert.deepEqual(next.claimNotices(scope, { turn: 'one', beforeAdmission: true }), notes);
  assert.deepEqual(next.claimNotices(scope, { turn: 'two', beforeAdmission: true }), []);
});

test('offline inventory counts a private handoff as terminal notice debt, never a missing outcome or steer', t => {
  const { dir, store, approval, scope } = plan(t);
  store.decidePlan(approval);
  finish(store, handoff);
  const check = (label, notices) => {
    const path = join(dir, label);
    store.db.prepare('VACUUM INTO ?').run(path);
    const script = fileURLToPath(new URL('../scripts/legacy-drain.mjs', import.meta.url));
    const { stdout } = spawnSync(process.execPath, [script, path], { encoding: 'utf8' });
    const report = JSON.parse(stdout);
    assert.equal(report.blockers?.notices, notices, stdout);
    assert.equal(report.blockers.conversationOutcomes, 0);
    assert.equal(report.authorizesDeletion, false);
  };
  check('unpaid', 1);
  const [note] = store.claimNotices(scope, { turn: 'one', beforeAdmission: true });
  store.stampNotices({ seqs: [note.seq], turn: 'one', turnId: 'one', submissionId: 'owner-input', now: Date.now() });
  check('paid', 0);
});

for (const stage of ['offered', 'approved', 'pending', 'deferred', 'accepted']) {
  test('upgrade preserves ' + stage + ' private handoff delivery across replay and restart', t => {
    const { store, approval, scope, input, reopen } = plan(t);
    if (stage !== 'offered') store.decidePlan(approval);
    // Recreate the pre-upgrade schema (including the old producer's default steer path).
    store.db.exec('ALTER TABLE task_plan_offers DROP COLUMN handoff_notice');
    let current = reopen();
    if (stage !== 'offered' && stage !== 'approved') {
      finish(current, handoff);
      const [event] = current.dueConversationOutcomes();
      if (stage === 'accepted') current.recordConversationOutcome({ ...event, submissionId: 'paid-before' });
      if (stage === 'deferred') current.recordConversationOutcome({ ...event, now: 100 });
      current.db.exec('ALTER TABLE task_plan_offers DROP COLUMN handoff_notice');
      current = reopen();
    }
    current.offerPlan(input);
    current.decidePlan(approval);
    if (stage === 'offered' || stage === 'approved') finish(current, handoff);
    const after = reopen();
    assert.deepEqual(after.notices(scope).map(e => e.kind), ['outcome']);
    assert.deepEqual(after.pendingNotices(scope), []);
    if (stage === 'deferred') assert.deepEqual(after.dueConversationOutcomes(101), []);
    assert.equal(after.dueConversationOutcomes().length, stage === 'accepted' ? 0 : 1);
    if (stage === 'accepted') {
      assert.equal(after.db.prepare('SELECT submission_id FROM task_conversation_receipts').get().submission_id, 'paid-before');
    }
  });
}
