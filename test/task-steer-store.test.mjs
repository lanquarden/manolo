import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openTaskStore } from '../src/task-store.mjs';
import {
  MAX_PENDING_STEERS, MAX_STEER_TEXT, MAX_STEERS_PER_MINUTE, STEER_TURN_HEADER, defaultDedupeKey, normaliseSteerText,
  steerTurnBlock, steeredText,
} from '../src/task-steer.mjs';

// The durable steer queue on its own: the ledger file is the only state, and every rule the tool leans on is proved here -
// the sequence, the dedupe, the ordering, the supersede, the bounds, and what a terminal transition does to what is left.
// No Pi, no tool: this is the store's own contract, and the pod tests above it read the same rows through the tool.

const T0 = 1_700_000_000_000;
const scope = 'scope';

async function ledger(t) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-steer-store-'));
  const path = join(dir, 'tasks.sqlite');
  const open = () => openTaskStore(new DatabaseSync(path));
  const pod = { dir, path, open, store: open() };
  pod.create = ({ title = 'task', parentSessionId } = {}) => pod.store.create({
    owner: 'owner', agent: 'agent', scope, originTurnId: 'turn', title, input: 'do the work',
    finishRequired: true, parentSessionId, key: `key-${title}-${Math.random()}`, now: T0,
  }).id;
  pod.steer = (taskId, overrides = {}) => pod.store.steers.enqueue({
    taskId, scope, callerKind: 'conversation', callerSessionId: 'conversation-1',
    text: 'check the tests as well', dedupeKey: `key-${Math.random()}`, now: T0, ...overrides,
  });
  t.after(async () => { pod.store.db.close(); await rm(dir, { recursive: true, force: true }); });
  return pod;
}

test('a queued steer survives a store reopen, with its own monotonic sequence', async t => {
  const pod = await ledger(t);
  const taskId = pod.create();
  const first = pod.steer(taskId, { text: 'prefer the smaller change' });
  const second = pod.steer(taskId, { text: 'and run the browser test' });
  assert.deepEqual([first.steer.seq, second.steer.seq], [1, 2]);
  assert.equal(first.steer.state, 'pending');
  assert.equal(first.steer.callerKind, 'conversation');
  assert.equal(first.steer.callerSessionId, 'conversation-1');

  // The restart: a new handle on the same file is the whole recovery path.
  pod.store.db.close();
  pod.store = pod.open();
  const pending = pod.store.steers.pending(taskId);
  assert.deepEqual(pending.map(steer => [steer.seq, steer.text, steer.state]),
    [[1, 'prefer the smaller change', 'pending'], [2, 'and run the browser test', 'pending']]);

  // A different Task has its own sequence: the counter is per Task, not global.
  const other = pod.create({ title: 'other' });
  assert.equal(pod.steer(other, { text: 'unrelated' }).steer.seq, 1);
});

test('one boundary application: a steer is applied once, under the submission that carried it', async t => {
  const pod = await ledger(t);
  const taskId = pod.create();
  pod.steer(taskId, { text: 'extra check: the changelog' });
  pod.steer(taskId, { text: 'and the docs page' });

  const offered = pod.store.steers.pending(taskId);
  assert.equal(offered.length, 2);
  const holder = 'task-admission-1';
  assert.deepEqual(pod.store.steers.reserve({ taskId, seqs: offered.map(steer => steer.seq), holder, now: T0 }).map(steer => steer.seq), [1, 2]);
  const applied = pod.store.steers.claim({ taskId, turn: 'submission-7', holder, now: T0 + 1 });
  assert.deepEqual(applied.map(steer => [steer.seq, steer.state, steer.appliedTurn]), [[1, 'applied', 'submission-7'], [2, 'applied', 'submission-7']]);
  assert.deepEqual(pod.store.steers.pending(taskId), []);

  // The same claim again carries nothing: `applied` is a ledger event, and a replay cannot apply it twice.
  assert.deepEqual(pod.store.steers.claim({ taskId, turn: 'submission-8', holder, now: T0 + 2 }), []);
  const rows = pod.store.steers.list(taskId);
  assert.deepEqual(rows.map(steer => steer.appliedTurn), ['submission-7', 'submission-7']);
});

test('dedupe returns the row the first call wrote, by identity or by the caller-and-text default', async t => {
  const pod = await ledger(t);
  const taskId = pod.create();
  const key = defaultDedupeKey({ callerKind: 'conversation', callerId: 'conversation-1', text: 'check the tests as well' });
  const first = pod.store.steers.enqueue({
    taskId, scope, callerKind: 'conversation', callerSessionId: 'conversation-1', text: 'check the tests as well', dedupeKey: key, now: T0,
  });
  const again = pod.store.steers.enqueue({
    taskId, scope, callerKind: 'conversation', callerSessionId: 'conversation-1', text: 'check the tests as well', dedupeKey: key, now: T0 + 5,
  });
  assert.equal(first.steer.id, again.duplicate.id);
  assert.equal(pod.store.steers.list(taskId).length, 1);
  // The same text from a different caller is a different steer: the key names who asked.
  const parentKey = defaultDedupeKey({ callerKind: 'task', callerId: 'f'.repeat(32), text: 'check the tests as well' });
  assert.notEqual(parentKey, key);
  const parent = pod.store.steers.enqueue({
    taskId, scope, callerKind: 'task', callerTaskId: 'f'.repeat(32), callerSessionId: 'conversation-9',
    text: 'check the tests as well', dedupeKey: parentKey, now: T0,
  });
  assert.equal(parent.steer.seq, 2);
  assert.equal(pod.store.steers.list(taskId).length, 2);
});

test('the owner outranks the parent, and a later owner steer supersedes a pending parent one without deleting it', async t => {
  const pod = await ledger(t);
  const taskId = pod.create();
  const parentTaskId = 'f'.repeat(32);
  const parent = (text, extra = {}) => pod.store.steers.enqueue({
    taskId, scope, callerKind: 'task', callerTaskId: parentTaskId, callerSessionId: 'conversation-9',
    text, dedupeKey: `parent-${text}`, now: T0, ...extra,
  });
  parent('first from the parent', { priority: 'high' });
  parent('second from the parent');
  const owner = pod.steer(taskId, { text: 'the owner now wants the other approach' });

  // The owner's steer superseded both pending parent steers, and they are still there to read.
  assert.deepEqual(owner.superseded.length, 2);
  const rows = pod.store.steers.list(taskId);
  assert.deepEqual(rows.map(steer => steer.state), ['superseded', 'superseded', 'pending']);
  assert.equal(rows[0].reason, 'A later steer from the owner replaced this one.');
  assert.deepEqual(pod.store.steers.pending(taskId).map(steer => steer.seq), [3]);

  // Ordering when both are pending: the owner's first, then priority, then arrival.
  const task2 = pod.create({ title: 'second' });
  // The owner speaks first here, so nothing is superseded: the two authorities wait in one queue.
  pod.store.steers.enqueue({
    taskId: task2, scope, callerKind: 'conversation', callerSessionId: 'conversation-1', text: 'owner normal', dedupeKey: 'a', now: T0,
  });
  pod.store.steers.enqueue({
    taskId: task2, scope, callerKind: 'conversation', callerSessionId: 'conversation-1', text: 'owner high', dedupeKey: 'b',
    priority: 'high', now: T0,
  });
  pod.store.steers.enqueue({
    taskId: task2, scope, callerKind: 'task', callerTaskId: parentTaskId, callerSessionId: 'conversation-9',
    text: 'parent normal', dedupeKey: 'c', now: T0,
  });
  pod.store.steers.enqueue({
    taskId: task2, scope, callerKind: 'task', callerTaskId: parentTaskId, callerSessionId: 'conversation-9',
    text: 'parent high', dedupeKey: 'd', priority: 'high', now: T0,
  });
  assert.deepEqual(pod.store.steers.pending(task2).map(steer => steer.text),
    ['owner high', 'owner normal', 'parent high', 'parent normal']);
});

test('the queue bounds hold: eight pending per Task, ten per caller per minute, and the text bound', async t => {
  const pod = await ledger(t);
  const taskId = pod.create();
  for (let index = 0; index < MAX_PENDING_STEERS; index += 1) {
    assert.ok(pod.steer(taskId, { text: `steer ${index}` }).steer, `steer ${index} queued`);
  }
  assert.equal(pod.steer(taskId, { text: 'one too many' }).refused, 'queue_full');
  // Applying one frees a slot: the bound is on what the Task has not read.
  pod.store.steers.reserve({ taskId, seqs: [1], holder: 'bound-holder', now: T0 });
  pod.store.steers.claim({ taskId, turn: 'submission-1', holder: 'bound-holder', now: T0 });
  assert.ok(pod.steer(taskId, { text: 'after one was applied' }).steer);

  // The rate is per caller, and it counts what that caller queued in the last minute - on this Task or any other.
  const caller = { callerKind: 'conversation', callerSessionId: 'conversation-chatty' };
  const targets = [pod.create({ title: 'rate-a' }), pod.create({ title: 'rate-b' })];
  const accepted = [];
  for (let index = 0; index < MAX_STEERS_PER_MINUTE; index += 1) {
    accepted.push(pod.steer(targets[index % 2], { ...caller, text: `rapid ${index}` }));
  }
  assert.equal(accepted.filter(result => result.steer).length, MAX_STEERS_PER_MINUTE);
  assert.equal(pod.steer(targets[0], { ...caller, text: 'over the rate' }).refused, 'rate_limited');
  // Another caller is unaffected, and so is the same caller a minute later.
  assert.ok(pod.steer(targets[0], { text: 'a different caller', callerSessionId: 'conversation-2' }).steer);
  assert.ok(pod.steer(targets[0], { ...caller, text: 'a minute later', now: T0 + 61_000 }).steer);

  // The text is the ledger's own bound, independent of the tool's schema.
  const longTask = pod.create({ title: 'long' });
  const tooLong = 'x'.repeat(MAX_STEER_TEXT + 50);
  assert.equal(pod.steer(longTask, { text: tooLong }).steer.text.length, MAX_STEER_TEXT);
});

test('one steer, one carrier: a row composed into a submission cannot also be delivered live', async t => {
  const pod = await ledger(t);
  const taskId = pod.create();
  const { steer } = pod.steer(taskId, { text: 'also verify the exact commands' });

  // What a fresh turn does: reserve inside the admission it is about to place, then compose its text from what the ledger
  // gave this holder. The reservation is idempotent for the holder that took it, so a re-drive of the same admission
  // composes the same text instead of composing nothing.
  const composed = pod.store.steers.reserve({ taskId, seqs: [steer.seq], holder: 'task-admission-1', now: T0 });
  assert.deepEqual(composed.map(entry => entry.seq), [1]);
  assert.deepEqual(pod.store.steers.reserve({ taskId, seqs: [steer.seq], holder: 'task-admission-1', now: T0 }).map(entry => entry.seq), [1]);
  const content = steeredText('do the work', composed);
  assert.equal(content.split('also verify the exact commands').length - 1, 1, 'the text appears exactly once in the submission');

  // A live delivery of the same row asks as its own holder - the steer request id - and takes nothing, so the run this
  // submission starts can never carry the same steer a second time. Neither can a delivery that got as far as a claim.
  assert.deepEqual(pod.store.steers.reserve({ taskId, seqs: [steer.seq], holder: 'manolo.task-steer:1', now: T0 }), []);
  assert.deepEqual(pod.store.steers.claim({ taskId, turn: 'submission-live', holder: 'manolo.task-steer:1', now: T0 }), []);

  // The admission that composed it applies it once, under the submission that carried it, and the ledger ends with one row
  // and one application. A second claim by the same holder carries nothing.
  const [applied] = pod.store.steers.claim({ taskId, turn: 'submission-1', holder: 'task-admission-1', now: T0 + 1 });
  assert.deepEqual([applied.seq, applied.state, applied.appliedTurn], [1, 'applied', 'submission-1']);
  assert.deepEqual(pod.store.steers.claim({ taskId, turn: 'submission-2', holder: 'task-admission-1', now: T0 + 2 }), []);
  const rows = pod.store.steers.list(taskId);
  assert.equal(rows.length, 1, 'one steer');
  assert.deepEqual(pod.store.steers.pending(taskId), []);
  assert.deepEqual(pod.store.steers.claim({ taskId, turn: 'submission-3', holder: 'task-admission-9', now: T0 + 3 }), [],
    'a holder that composed nothing applies nothing');

  // Applying is also a ledger event, beside the progress note - and it is audit, never a notice the Conversation carries.
  const events = pod.store.db.prepare('SELECT kind, text FROM task_events WHERE task_id=? ORDER BY seq').all(taskId);
  assert.deepEqual(events.map(event => event.kind), ['steer_applied']);
  assert.match(events[0].text, /Steer applied from the owner: also verify the exact commands/);
  assert.ok(!pod.store.pendingNotices(scope).some(event => event.kind.startsWith('steer_')), 'an applied steer is not a notice');
  assert.ok(!pod.store.notices(scope).some(event => event.kind.startsWith('steer_')));
});

test('a reservation whose carrier died is taken by the next turn, and applied exactly once', async t => {
  const pod = await ledger(t);
  const taskId = pod.create();
  pod.steer(taskId, { text: 'the changelog still needs an entry' });

  // The admitting turn: the row is reserved inside the commit that placed the submission, and the process dies before the
  // claim that follows it. While that turn is still carrying the row it is out of every other turn's reach.
  const dead = 'task-admission-1';
  assert.deepEqual(pod.store.steers.reserve({ taskId, seqs: [1], holder: dead, now: T0 }).map(entry => entry.seq), [1]);
  assert.deepEqual(pod.store.steers.reserve({ taskId, seqs: [1], holder: 'task-admission-2', now: T0 + 1 }), [],
    'a turn that is still carrying its row keeps it');

  // The death: the ledger file outlives the handle that was carrying the reservation, and nothing else does. A row left under
  // that holder would otherwise stay pending - acknowledged as queued and never applied - until the Task ended.
  pod.store.db.close();
  pod.store = pod.open();
  assert.deepEqual(pod.store.steers.pending(taskId).map(entry => entry.seq), [1]);

  // The next turn takes it, composes its text from what the ledger gave it, and applies it under its own turn id.
  const composed = pod.store.steers.reserve({ taskId, seqs: [1], holder: 'task-admission-2', now: T0 + 2 });
  assert.deepEqual(composed.map(entry => entry.seq), [1]);
  assert.equal(steeredText('do the work', composed).split('the changelog still needs an entry').length - 1, 1,
    'the text rides one submission, once');
  const applied = pod.store.steers.claim({ taskId, turn: 'submission-2', holder: 'task-admission-2', now: T0 + 3 });
  assert.deepEqual(applied.map(entry => [entry.seq, entry.state, entry.appliedTurn]), [[1, 'applied', 'submission-2']]);

  // Applied is applied: the dead holder cannot claim it afterwards, and no later turn is offered it again.
  assert.deepEqual(pod.store.steers.claim({ taskId, turn: 'submission-1', holder: dead, now: T0 + 4 }), []);
  assert.deepEqual(pod.store.steers.reserve({ taskId, seqs: [1], holder: 'task-admission-3', now: T0 + 5 }), []);
  assert.deepEqual(pod.store.steers.pending(taskId), []);
  assert.deepEqual(pod.store.steers.list(taskId).map(entry => [entry.state, entry.appliedTurn]),
    [['applied', 'submission-2']]);
});

test('two writers can never share a sequence: (task_id, seq) is unique on the ledger file', async t => {
  const pod = await ledger(t);
  const taskId = pod.create();
  // A second handle on the same file is a second writer: every mutation takes the write lock for its own transaction, so the
  // sequence is allocated against committed state - and the unique index is what makes a shared sequence impossible even
  // for a writer that computed its number before another committed.
  const second = pod.open();
  t.after(() => second.db.close());
  const fromSecond = text => second.steers.enqueue({
    taskId, scope, callerKind: 'conversation', callerSessionId: 'conversation-2', text, dedupeKey: `second-${text}`, now: T0,
  });
  assert.equal(pod.steer(taskId, { text: 'first' }).steer.seq, 1);
  assert.equal(fromSecond('second, from the other handle').steer.seq, 2, 'the other writer continues the same sequence');
  assert.equal(pod.steer(taskId, { text: 'third' }).steer.seq, 3);

  // The guarantee itself: a row that names a sequence this Task already uses is refused by the ledger, not merged into the
  // row already at that address.
  assert.throws(() => pod.store.db.prepare(`INSERT INTO task_steers(id,task_id,caller_kind,caller_session_id,seq,text,
    dedupe_key,priority,state,created_at) VALUES(?,?,?,?,?,?,?,?,'pending',?)`)
    .run('f'.repeat(32), taskId, 'conversation', 'conversation-1', 2, 'collides', 'collision-key', 'normal', new Date(T0).toISOString()),
  /UNIQUE/i);
  assert.deepEqual(pod.store.steers.list(taskId).map(entry => [entry.seq, entry.text]),
    [[1, 'first'], [2, 'second, from the other handle'], [3, 'third']]);
});

test('a terminal Task expires what is pending, keeps the rows, and states the count in its outcome', async t => {
  const pod = await ledger(t);
  const taskId = pod.create({ title: 'cancelled' });
  pod.steer(taskId, { text: 'this will never be read' });
  pod.store.cancel(scope, taskId, T0 + 10);
  const cancelled = pod.store.steers.list(taskId);
  assert.deepEqual(cancelled.map(steer => steer.state), ['expired']);
  assert.equal(cancelled[0].reason, 'The Task ended before a turn carried this steer.');
  const notes = pod.store.get(scope, taskId, T0 + 10).progress.map(note => note.note);
  assert.ok(notes.some(note => /1 steer\(s\) were not applied/.test(note)), 'a final note says nothing was applied');
  // Expiring is also a ledger event, beside that note - and it never becomes a notice the Conversation carries.
  const events = pod.store.db.prepare('SELECT kind, text FROM task_events WHERE task_id=? ORDER BY seq').all(taskId);
  assert.deepEqual(events.filter(event => event.kind === 'steer_expired').map(event => event.text),
    ['Steer from the owner was not applied: this will never be read']);
  assert.ok(!pod.store.pendingNotices(scope).some(event => event.kind.startsWith('steer_')), 'an expired steer is not a notice');
  assert.ok(!pod.store.notices(scope).some(event => event.kind.startsWith('steer_')));

  // The settle path states the same count in the outcome the owner reads.
  const settled = pod.create({ title: 'settled' });
  pod.steer(settled, { text: 'one' });
  pod.steer(settled, { text: 'two' });
  const claimed = pod.store.claim(T0);
  pod.store.recordAdmission({ taskId: settled, executionId: claimed.execution_id, submissionId: 'submission-9', now: T0 });
  pod.store.acceptFinish({ taskId: settled, executionId: claimed.execution_id, summary: 'done', submissionId: 'submission-9', key: 'finish-key', now: T0 });
  pod.store.settle({ taskId: settled, executionId: claimed.execution_id, outcome: 'done', summary: 'the work is done', submissionId: 'submission-9', key: 'settle-key', now: T0 });
  const detail = pod.store.get(scope, settled, T0);
  assert.equal(detail.outcome, 'the work is done\n\n2 steer(s) not applied.');
  assert.deepEqual(pod.store.steers.list(settled).map(steer => steer.state), ['expired', 'expired']);

  // A Task of another scope is not one this ledger will write a steer for, and it answers as if it did not exist.
  assert.equal(pod.store.steers.enqueue({
    taskId, scope: 'other-scope', callerKind: 'conversation', callerSessionId: 'conversation-1', text: 'x', dedupeKey: 'scope-key', now: T0,
  }).refused, 'not_found');
});

test('a steer text is bounded and normalised on both sides of the redactor, and the turn block keeps the header', () => {
  const redact = text => text.replaceAll('secret-token', '[redacted]');
  assert.equal(normaliseSteerText('  first\r\nsecond  ', redact), 'first\nsecond');
  // A control character inside a secret must not hide it from the redactor's second pass.
  // The control character breaks the token for the first pass; normalising joins it, and the second pass redacts it.
  assert.equal(normaliseSteerText('sec\u0000ret-token', redact), '[redacted]');
  assert.equal(normaliseSteerText('y'.repeat(MAX_STEER_TEXT + 10)).length, MAX_STEER_TEXT);
  assert.equal(normaliseSteerText('   '), '');
  assert.equal(steeredText('assignment text', []), 'assignment text');
  const block = steeredText('assignment text', [
    { callerKind: 'conversation', text: 'emphasise the docs' },
    { callerKind: 'task', text: 'also check the tests' },
  ]);
  assert.ok(block.startsWith('assignment text\n\n'));
  assert.ok(block.includes(STEER_TURN_HEADER));
  assert.ok(block.includes('1. From the owner: emphasise the docs'));
  assert.ok(block.includes('2. From the parent Task: also check the tests'));
  assert.equal(steerTurnBlock(undefined), '');
});
