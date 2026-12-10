import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openTaskStore, REVIEW_VERDICTS, REVIEW_VERDICT_UNSTATED } from '../src/task-store.mjs';

// One review of a commit, and a verdict that can be counted. Every assertion here reads the ledger: the dedupe is a rule
// about the (source Task, commit) key, and the only meaningful statement about it is how many review rows exist afterwards.
//
// The measured waste this closes: 33 review runs over 21 sources, every re-review on the commit the first one already
// reviewed, 12 of them re-runs after a mechanical failure. A second request for a key is therefore refused unless it is an
// explicit re-review (`rereview: true`), and a key whose earlier reviews all failed or were cancelled is free to run.

const T0 = 1_700_000_000_000;
const COMMIT = 'a'.repeat(40);
const OTHER_COMMIT = 'b'.repeat(40);
const BASE = 'c'.repeat(40);
const REPOSITORY = {
  id: 'repo', revision: 'r1',
  repository: { remote: 'https://example.invalid/repo.git', base: 'main', handoff: 'origin' },
};

function fixture(store) {
  let count = 0;
  const raw = id => store.db.prepare('SELECT * FROM task_ledger WHERE id=?').get(id);
  const reviews = () => store.db.prepare('SELECT * FROM task_ledger WHERE review_snapshot IS NOT NULL ORDER BY created_at, rowid').all();
  const events = id => store.db.prepare("SELECT kind, text FROM task_events WHERE task_id=? AND kind='review' ORDER BY seq").all(id);

  // A finished source Task with a handed-off commit - the shape `reviewBinding` requires, written the way the finish path
  // writes it rather than by inventing a review binding for a Task that never handed anything off.
  const source = ({ commit = COMMIT, now = T0 } = {}) => {
    const task = store.create({
      owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn-root', title: 'source', input: 'source',
      key: `source-${++count}`, now,
    });
    store.db.prepare("UPDATE task_ledger SET status='done', handoff_evidence=? WHERE id=?")
      .run(JSON.stringify({ commit, base: BASE, branch: `task/${task.id}`, handoff: 'origin' }), task.id);
    return task.id;
  };

  const create = ({ sourceTaskId, commit = COMMIT, ...binding }, now = T0) => store.create({
    owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn-root', title: 'review', input: 'review',
    blueprintSnapshot: REPOSITORY,
    review: { sourceTaskId, commit, baseSha: BASE, handoff: 'origin', ...binding },
    key: `review-${++count}`, now,
  });

  // Claim and admit exactly the row named: the fixture never relies on which row a bare claim would pick, and an
  // admission is what every settlement of a running execution must name.
  const start = (taskId, now = T0) => {
    const claimed = store.claim(now);
    assert.equal(claimed.id, taskId, 'the fixture claims the row it just created');
    const submissionId = `submission-${taskId.slice(0, 8)}`;
    assert.equal(store.recordAdmission({ taskId, executionId: claimed.execution_id, submissionId, now }), true);
    return { executionId: claimed.execution_id, submissionId };
  };
  const run = (taskId, { verdict, now = T0 } = {}) => {
    const { executionId, submissionId } = start(taskId, now);
    return store.acceptFinish({
      taskId, executionId, submissionId, summary: 'reviewed',
      ...(verdict !== undefined && { verdict }), key: `finish-${taskId}`, now,
    });
  };
  const settle = (taskId, outcome, now = T0) => {
    const task = raw(taskId);
    const admitted = task.admitted_submission_id
      ? { executionId: task.execution_id, submissionId: task.admitted_submission_id }
      : start(taskId, now);
    return store.settle({
      taskId, executionId: admitted.executionId, outcome, summary: 'done', key: `settle-${taskId}`,
      submissionId: admitted.submissionId, now,
    });
  };

  return { raw, reviews, events, source, create, run, settle };
}

test('the same source and commit twice makes one review run, and the second is refused', () => {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  try {
    const f = fixture(store);
    const sourceId = f.source();
    const first = f.create({ sourceTaskId: sourceId });
    assert.equal(f.reviews().length, 1);
    const raw = f.raw(first.id);
    assert.equal(raw.review_source_id, sourceId, 'the reviewed source is recorded on the row');
    assert.equal(raw.review_commit, COMMIT, 'the reviewed commit is recorded on the row at creation, not read later');
    assert.equal(raw.review_verdict, null);

    assert.throws(() => f.create({ sourceTaskId: sourceId }),
      error => error.statusCode === 409 && error.code === 'review_exists' && error.reason === 'in_flight'
        && error.existing === first.id && /already reviewing that commit/.test(error.message));
    assert.equal(f.reviews().length, 1, 'a refused duplicate is not a review run');
  } finally { store.db.close(); }
});

test('a different commit of the same source, and the same commit of another source, are different reviews', () => {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  try {
    const f = fixture(store);
    const person = f.source();
    const other = f.source({ commit: OTHER_COMMIT });
    f.create({ sourceTaskId: person, commit: COMMIT });
    // The source moved on and handed off a newer commit: a review of that commit is a review of different work.
    assert.doesNotThrow(() => f.create({ sourceTaskId: person, commit: OTHER_COMMIT }));
    // The same commit on another source is another review, whatever the bytes are: the key is the pair.
    assert.doesNotThrow(() => f.create({ sourceTaskId: other, commit: COMMIT }));
    assert.equal(f.reviews().length, 3);
    // Same commit, same source, once more: still refused.
    assert.throws(() => f.create({ sourceTaskId: person, commit: OTHER_COMMIT }), { code: 'review_exists' });
  } finally { store.db.close(); }
});

test('a finished review refuses a second one unless it is asked for as an explicit re-review', () => {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  try {
    const f = fixture(store);
    const sourceId = f.source();
    const first = f.create({ sourceTaskId: sourceId });
    f.run(first.id, { verdict: 'no_go' });
    f.settle(first.id, 'done');

    assert.throws(() => f.create({ sourceTaskId: sourceId }),
      error => error.code === 'review_exists' && error.reason === 'reviewed' && error.existing === first.id
        && error.existingVerdict === 'no_go' && /with the verdict no_go/.test(error.message));
    assert.equal(f.reviews().length, 1);

    // The explicit re-review: a distinct, named intent, stamped by the ledger with the review it supersedes.
    const again = f.create({ sourceTaskId: sourceId, rereview: true });
    assert.equal(f.reviews().length, 2);
    assert.equal(JSON.parse(f.raw(again.id).review_snapshot).rereviewOf, first.id);
    assert.equal(JSON.parse(f.raw(again.id).review_snapshot).rereview, true);
    // In flight again: even an explicit re-review does not stack on top of one that has not answered.
    assert.throws(() => f.create({ sourceTaskId: sourceId, rereview: true }),
      error => error.code === 'review_exists' && error.reason === 'in_flight');
  } finally { store.db.close(); }
});

// The review a key refuses with, and the review a re-review supersedes, are the same question: which review of this commit
// stands *now*. With one finished review the answer was right by accident; with a re-review in the key the oldest row is a
// superseded verdict, and quoting it refuses the next request in the wrong direction (`go` over the current `no_go`).
test('with two finished reviews the key speaks for the latest one - in the refusal and in what a re-review supersedes', () => {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  try {
    const f = fixture(store);
    const sourceId = f.source();

    // A says `go`; a deliberate re-review B says `no_go`. Both finished, so the key has two `done` rows and only B is the
    // verdict the commit currently carries.
    const a = f.create({ sourceTaskId: sourceId }, T0 + 1000);
    f.run(a.id, { verdict: 'go', now: T0 + 1000 });
    f.settle(a.id, 'done', T0 + 1000);
    const b = f.create({ sourceTaskId: sourceId, rereview: true }, T0 + 2000);
    f.run(b.id, { verdict: 'no_go', now: T0 + 2000 });
    f.settle(b.id, 'done', T0 + 2000);
    assert.equal(JSON.parse(f.raw(b.id).review_snapshot).rereviewOf, a.id, 'B supersedes A');

    // A third request is refused naming B and quoting `no_go`. Refusing with A's `go` would tell a caller to merge the work
    // its current review refused - the merge-direction error this fixes.
    assert.throws(() => f.create({ sourceTaskId: sourceId }, T0 + 3000),
      error => error.code === 'review_exists' && error.reason === 'reviewed' && error.existing === b.id
        && error.existingVerdict === 'no_go'
        && new RegExp(`Task ${b.id} already reviewed that commit with the verdict no_go`).test(error.message));
    assert.equal(f.reviews().length, 2, 'a refused duplicate is still not a review run');
    // The refusal record on the source Task carries the same row and verdict, so the ledger cannot disagree with itself.
    assert.match(f.events(sourceId).at(-1).text,
      new RegExp(`Task ${b.id} already reviewed that commit with the verdict no_go`));

    // C: an explicit re-review supersedes B, the review that stands. Naming A here would leave B - the review whose verdict
    // the commit carried - superseded by nothing, and A superseded twice.
    const c = f.create({ sourceTaskId: sourceId, rereview: true }, T0 + 4000);
    assert.equal(JSON.parse(f.raw(c.id).review_snapshot).rereviewOf, b.id, 'C supersedes B');
    assert.equal(JSON.parse(f.raw(b.id).review_snapshot).rereviewOf, a.id, 'B still supersedes A');
    assert.equal(JSON.parse(f.raw(a.id).review_snapshot).rereviewOf, undefined, 'A supersedes nothing');
    assert.match(f.events(sourceId).at(-1).text, new RegExp(`superseding Task ${b.id}`));
    // C finishes too: `claim` takes the oldest still-queued row, so a row left queued here would be claimed by the chain
    // below instead of the row it just created.
    f.run(c.id, { verdict: 'no_go', now: T0 + 4000 });
    f.settle(c.id, 'done', T0 + 4000);

    // The same chain in one millisecond, which is what a fast re-review actually looks like: `created_at` ties and the
    // rowid tie-break is the only thing keeping "latest" latest.
    const tied = f.source({ commit: OTHER_COMMIT });
    const t1 = f.create({ sourceTaskId: tied, commit: OTHER_COMMIT });
    f.run(t1.id, { verdict: 'go' });
    f.settle(t1.id, 'done');
    const t2 = f.create({ sourceTaskId: tied, commit: OTHER_COMMIT, rereview: true });
    f.run(t2.id, { verdict: 'no_go' });
    f.settle(t2.id, 'done');
    assert.equal(f.raw(t1.id).created_at, f.raw(t2.id).created_at, 'the two rows share one created_at');
    assert.throws(() => f.create({ sourceTaskId: tied, commit: OTHER_COMMIT }),
      error => error.code === 'review_exists' && error.existing === t2.id && error.existingVerdict === 'no_go');
    assert.equal(JSON.parse(f.raw(f.create({ sourceTaskId: tied, commit: OTHER_COMMIT, rereview: true }).id).review_snapshot).rereviewOf, t2.id);
  } finally { store.db.close(); }
});

test('a review whose earlier attempts only failed is free to run again', () => {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  try {
    const f = fixture(store);
    const sourceId = f.source();
    const broken = f.create({ sourceTaskId: sourceId });
    f.settle(broken.id, 'failed');
    // A mechanical failure is not an opinion about the commit, so the retry needs no re-review flag.
    const retry = f.create({ sourceTaskId: sourceId });
    assert.equal(f.reviews().length, 2);
    assert.equal(JSON.parse(f.raw(retry.id).review_snapshot).rereviewOf, undefined);
    // A cancelled attempt is the same fact.
    store.cancel('scope', retry.id, T0);
    assert.doesNotThrow(() => f.create({ sourceTaskId: sourceId }));
    assert.equal(f.reviews().length, 3);
  } finally { store.db.close(); }
});

test('the verdict round-trips through a closed set, and anything else reads as unstated', () => {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  try {
    assert.deepEqual([...REVIEW_VERDICTS], ['go', 'go_with_nits', 'no_go']);
    const f = fixture(store);
    const sourceId = f.source();
    const other = f.source({ commit: OTHER_COMMIT });

    const accepted = f.create({ sourceTaskId: sourceId });
    const result = f.run(accepted.id, { verdict: 'go_with_nits' });
    assert.equal(result.verdict, 'go_with_nits', 'the accepted finish answers with the verdict it recorded');
    assert.equal(f.raw(accepted.id).review_verdict, 'go_with_nits');
    assert.equal(store.get('scope', accepted.id).reviewVerdict, 'go_with_nits');

    // A review that states nothing is recorded as `unstated` rather than refused: a review already in flight when this
    // column arrived must finish exactly as it did before.
    const silent = f.create({ sourceTaskId: other });
    f.run(silent.id);
    assert.equal(f.raw(silent.id).review_verdict, REVIEW_VERDICT_UNSTATED);
    assert.equal(store.get('scope', silent.id).reviewVerdict, REVIEW_VERDICT_UNSTATED);

    // A value outside the set is refused at the boundary, so a typo cannot become a fourth category.
    const third = f.create({ sourceTaskId: f.source({ commit: 'd'.repeat(40) }) });
    assert.throws(() => f.run(third.id, { verdict: 'lgtm' }),
      error => error.statusCode === 400 && /must be one of go, go_with_nits, no_go/.test(error.message));
    // And a value the build does not recognise on a stored row reads as the fallback, never as a verdict.
    store.db.prepare("UPDATE task_ledger SET review_verdict='maybe' WHERE id=?").run(third.id);
    assert.equal(store.get('scope', third.id).reviewVerdict, REVIEW_VERDICT_UNSTATED);
  } finally { store.db.close(); }
});

test('a verdict belongs to a review, so an unbound Task records none - not even unstated', () => {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  try {
    const f = fixture(store);
    const plain = store.create({
      owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn-root', title: 'work', input: 'work',
      key: 'plain', now: T0,
    });
    f.run(plain.id, { verdict: 'go' });
    assert.equal(f.raw(plain.id).review_verdict, null);
    assert.equal(store.get('scope', plain.id).reviewVerdict, undefined);

    // Stating nothing does not change that: `unstated` is the fallback for a *bound* review, so a Task with no review
    // binding must not be recorded as one - the column stays empty and the finish summary is the only record of it.
    const silent = store.create({
      owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn-root', title: 'silent', input: 'silent',
      key: 'silent', now: T0,
    });
    f.run(silent.id);
    assert.equal(f.raw(silent.id).review_verdict, null, 'no verdict is invented for a Task that is not a review');
    assert.equal(store.get('scope', silent.id).reviewVerdict, undefined);
    assert.equal(f.raw(silent.id).finish_summary, 'reviewed', 'the summary is the only record of that Task');

    // The repository Blueprint alone does not bind a review either: a Task that reviews a commit in prose, with no
    // `reviewOf`, has no reviewed commit on its row and so has nowhere to record a verdict.
    const prose = store.create({
      owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn-root', title: 'prose', input: 'prose',
      blueprintSnapshot: REPOSITORY, key: 'prose', now: T0,
    });
    f.run(prose.id, { verdict: 'no_go' });
    assert.equal(f.raw(prose.id).review_verdict, null, 'a Blueprint binding is not a review binding');
    assert.equal(store.get('scope', prose.id).reviewVerdict, undefined);
  } finally { store.db.close(); }
});

test('a review row written before the columns existed is not refused, and gains its key at open', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-review-legacy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'harness.sqlite');
  const LEGACY = 'legacy-review-row';

  let store = openTaskStore(new DatabaseSync(file));
  const sourceId = fixture(store).source();
  // The row the previous build wrote: the binding, and no key columns and no verdict - which is exactly what a row
  // created before this change reads back as, because the columns were added by an additive migration.
  store.db.prepare(`INSERT INTO task_ledger(id,scope,owner,agent,origin_turn_id,title,input,review_snapshot,status,
      finish_required,not_before,execution_kind,created_at,updated_at)
    VALUES(?,'scope','owner','agent','turn-root','legacy review','legacy review',?, 'queued', 1, 0, 'start', ?, ?)`)
    .run(LEGACY, JSON.stringify({ sourceTaskId: sourceId, commit: COMMIT, baseSha: BASE, handoff: 'origin' }),
      new Date(T0).toISOString(), new Date(T0).toISOString());
  store.db.close();

  // Opening with this build runs the additive migration and the backfill. Nothing refuses, nothing is rewritten.
  store = openTaskStore(new DatabaseSync(file));
  try {
    const f = fixture(store);
    const legacy = store.get('scope', LEGACY);
    assert.equal(legacy.review.commit, COMMIT, 'a pre-existing review still reads as the review it was');
    assert.equal(legacy.status, 'queued', 'a pre-existing review is not retro-refused');
    assert.equal(legacy.reviewVerdict, undefined, 'and no verdict is invented for it');
    assert.deepEqual([f.raw(LEGACY).review_source_id, f.raw(LEGACY).review_commit], [sourceId, COMMIT],
      'the key is filled from the binding the row already stores');

    // A pre-existing review in flight finishes exactly as it did before: no verdict, recorded as unstated.
    f.run(LEGACY);
    f.settle(LEGACY, 'done');
    assert.equal(f.raw(LEGACY).review_verdict, REVIEW_VERDICT_UNSTATED);

    // And dedupe now covers it: the reviews of a commit are one set, whether they predate the key or not.
    assert.throws(() => f.create({ sourceTaskId: sourceId }),
      error => error.code === 'review_exists' && error.reason === 'reviewed' && error.existing === LEGACY);
  } finally { store.db.close(); }
});

test('two connections asking for the same (source, commit) produce one run', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-review-race-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'harness.sqlite');
  const writer = openTaskStore(new DatabaseSync(file));
  const sourceId = fixture(writer).source();
  const second = openTaskStore(new DatabaseSync(file));
  t.after(() => { second.db.close(); writer.db.close(); });
  try {
    // Two independent connections to one ledger. `node:sqlite` is synchronous, so the two writers cannot interleave inside
    // one process - what is exercised here is the property that makes that safe: the rule runs inside the create's own
    // immediate transaction, so whichever writer goes second sees the first row and is refused, never both.
    let count = 0;
    const attempt = store => {
      try {
        return { ok: true, id: store.create({
          owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn-root', title: 'review', input: 'review',
          blueprintSnapshot: REPOSITORY, review: { sourceTaskId: sourceId, commit: COMMIT, baseSha: BASE, handoff: 'origin' },
          key: `race-${++count}`, now: T0,
        }).id };
      } catch (error) { return { ok: false, code: error.code, reason: error.reason }; }
    };
    const outcomes = [attempt(writer), attempt(second), attempt(second), attempt(writer)];
    assert.equal(outcomes.filter(outcome => outcome.ok).length, 1, JSON.stringify(outcomes));
    assert.deepEqual(outcomes.filter(outcome => !outcome.ok).map(outcome => outcome.code),
      ['review_exists', 'review_exists', 'review_exists']);
    assert.equal(writer.db.prepare('SELECT count(*) AS n FROM task_ledger WHERE review_snapshot IS NOT NULL').get().n, 1);
  } finally { /* closed by the after hook */ }
});

test('the refusal and the re-review are recorded on the source Task as ledger records, not as notices', () => {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  try {
    const f = fixture(store);
    const sourceId = f.source();
    const first = f.create({ sourceTaskId: sourceId });
    assert.throws(() => f.create({ sourceTaskId: sourceId }), { code: 'review_exists' });
    f.run(first.id, { verdict: 'go' });
    f.settle(first.id, 'done');
    assert.throws(() => f.create({ sourceTaskId: sourceId }), { code: 'review_exists' });
    f.create({ sourceTaskId: sourceId, rereview: true });

    const recorded = f.events(sourceId);
    assert.equal(recorded.length, 3, JSON.stringify(recorded));
    assert.match(recorded[0].text, /was refused: Task .* is queued and already reviews that commit/);
    assert.match(recorded[1].text, new RegExp(`was refused: Task ${first.id} already reviewed that commit with the verdict go`));
    assert.match(recorded[2].text, /deliberate re-review/);
    // Ledger records: the owner's notice list and the model's notice path both leave them out, so a refusal costs no
    // conversational turn.
    assert.deepEqual(store.notices('scope').filter(event => event.kind === 'review'), []);
    assert.deepEqual(store.pendingNotices('scope').filter(event => event.kind === 'review'), []);
  } finally { store.db.close(); }
});
