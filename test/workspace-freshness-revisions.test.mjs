import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openInboxStore } from '../src/inbox-store.mjs';
import { openRelayStore } from '../src/relay-store.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import {
  ALL_TOPICS, INBOX_TOPIC, MAX_EVENT_TOPICS, MAX_FRAME_BYTES, MAX_PENDING_TOPICS, MAX_WORKER_EVENT_TOPICS, NOTES_TOPIC,
  QUESTIONS_TOPIC, TASKS_TOPIC, dirtyFrame, eventRevisions, frameText, isEventTopic, mintEpoch, parseEventFrame, pingFrame,
  readyFrame, resetFrame,
} from '../src/workspace-events-contract.mjs';
import { bindRevisionPublisher, createRevisionFeed, openRevisions } from '../src/workspace-revisions.mjs';
import { createTaskLedgerHarness } from '../fixtures/task-ledger-harness.mjs';

// The freshness feed's foundation: what a revision is, when it moves, and - at least as importantly - when it does not.
//
// Every case here is deterministic. There is no stream, no clock and no sleep: a store is driven directly, and the only
// observable is the durable vector plus what the in-process feed heard. That separation is what makes "zero dirty frames
// while idle" a property of the code rather than of a machine.

const T0 = 1_700_000_000_000;
const OWNER = 'owner';
// The vector a store configured with the deployment's default topic set reports for a scope that has never changed: every
// topic it projects, at zero. It is the store's shape, not a wire vocabulary.
const EMPTY_VECTOR = { tasks: 0, inbox: 0, questions: 0, notes: 0 };
// A full topic name: 24 characters, the bound the contract enforces.
const longestTopic = at => `topic-${String(at).padEnd(18, 'x')}`;

function recordingFeed(epoch = 'epoch-000000001') {
  const heard = [];
  const feed = createRevisionFeed({ epoch, now: () => T0 });
  feed.subscribe(({ scope, topics }) => heard.push({ scope, topics: [...topics] }));
  return { feed, heard };
}

test('the frame contract is small, strict and content-free', () => {
  // A topic is a **shape**, not a name this build happens to know: the four names the deployment ships and any other short
  // lower-case slug a process owns travel the same way. A capital, a space, an underscore, a leading digit, a name past the
  // bound, and the three names that are object plumbing rather than data are all not topics.
  for (const name of ['tasks', 'inbox', 'questions', 'notes', 'builds', 'work-sessions', 'a', 'topic-2']) {
    assert.equal(isEventTopic(name), true, name);
  }
  for (const refused of [
    '', 'Tasks', 'tasks ', ' tasks', '-tasks', '1tasks', 'work_sessions', 'a'.repeat(25), 'constructor', 'prototype', '__proto__',
  ]) {
    assert.equal(isEventTopic(refused), false, JSON.stringify(refused));
  }
  // The map's bound, and the worker's: one slot inside it is left for the relay's own `notes`.
  assert.equal(MAX_EVENT_TOPICS, 16);
  assert.equal(MAX_WORKER_EVENT_TOPICS, MAX_EVENT_TOPICS - 1);
  assert.equal(MAX_PENDING_TOPICS, MAX_EVENT_TOPICS);
  assert.deepEqual(ALL_TOPICS, [TASKS_TOPIC, INBOX_TOPIC, QUESTIONS_TOPIC, NOTES_TOPIC]);
  const fullNames = Array.from({ length: MAX_EVENT_TOPICS }, (_, at) => longestTopic(at));
  const fullRevisions = Object.fromEntries(fullNames.map(name => [name, Number.MAX_SAFE_INTEGER]));

  // A revision map is validated and canonical: sorted, so the same vector is always the same bytes, and carrying exactly
  // the topics it was given (nothing is filled in - a missing topic is the reader's zero).
  assert.deepEqual(Object.keys(eventRevisions({ inbox: 1, builds: 2, tasks: 3 })), ['builds', 'inbox', 'tasks']);
  assert.deepEqual(eventRevisions({ builds: 0 }), { builds: 0 });
  assert.deepEqual(eventRevisions({}), {});
  // The writer's side is strict: an invalid name, a counter that is not a revision, or a map past the bound throws here
  // rather than travelling as a frame a peer must refuse.
  for (const [values, why] of [
    [{ Tasks: 1 }, 'a capital is not a topic'],
    [{ tasks: -1 }, 'a negative revision'],
    [{ tasks: 1.5 }, 'a fractional revision'],
    [{ tasks: '1' }, 'a string revision'],
    [{ ['a'.repeat(25)]: 1 }, 'a topic past the bound'],
  ]) assert.throws(() => eventRevisions(values), TypeError, why);
  assert.equal(Object.keys(eventRevisions(fullRevisions)).length, MAX_EVENT_TOPICS);
  assert.throws(() => eventRevisions({ ...fullRevisions, extra: 1 }), TypeError, 'a map past the bound throws');

  const ready = readyFrame({ epoch: 'epoch-abc12345', revisions: { builds: 4, tasks: 1, notes: 2 } });
  assert.deepEqual(ready, { v: 1, type: 'ready', epoch: 'epoch-abc12345', revisions: { builds: 4, notes: 2, tasks: 1 } });
  // The wire is one `event:` line and one `data:` line: an intermediary only has to forward bytes.
  const text = frameText(ready);
  assert.match(text, /^event: ready\ndata: \{.*\}\n\n$/);
  assert.deepEqual(parseEventFrame(text.split('data: ')[1].trim()), ready);
  assert.deepEqual(parseEventFrame(ready), ready);
  assert.deepEqual(parseEventFrame(pingFrame()), { v: 1, type: 'ping' });
  assert.deepEqual(parseEventFrame(resetFrame('rotate')), { v: 1, type: 'reset', reason: 'rotate' });
  assert.deepEqual(parseEventFrame(resetFrame('nonsense')), { v: 1, type: 'reset', reason: 'invalid' });

  // A dirty frame names the topics that moved, in the canonical order, whatever order the writer used - and every name is
  // in the vector the frame carries.
  const dirty = dirtyFrame({ topics: ['inbox', 'builds', 'tasks'], revisions: { tasks: 4, builds: 1, inbox: 2 } });
  assert.deepEqual(dirty.topics, ['builds', 'inbox', 'tasks']);
  assert.deepEqual(parseEventFrame(dirty), dirty);
  // A dirty frame that names nothing, names one topic twice, names a non-topic or names a topic its vector does not carry
  // is a writer's bug, and the writer's side refuses to build it.
  for (const topics of [[], ['tasks', 'tasks'], ['Tasks'], ['builds']]) {
    assert.throws(() => dirtyFrame({ topics, revisions: { tasks: 1 } }), TypeError, JSON.stringify(topics));
  }

  // A legitimately extended frame survives the round trip: `builds` is a name this build never shipped, and parse carries it
  // rather than dropping it - the point of the generic envelope is that a reader does not enumerate the far end's topics.
  const extended = parseEventFrame('{"v":1,"type":"dirty","topics":["builds","tasks"],"revisions":{"builds":7,"tasks":1}}');
  assert.deepEqual(extended, { v: 1, type: 'dirty', topics: ['builds', 'tasks'], revisions: { builds: 7, tasks: 1 } });
  assert.deepEqual(parseEventFrame(extended), extended);

  // Refusals: an unknown version, an unknown type, a topic past the bound or outside the grammar, a duplicate or uncarried
  // dirty name, a fractional or negative revision, a missing epoch, a prototype-slot name, and a body past the frame bound
  // are all "not this contract", which the relay turns into a reset.
  for (const refused of [
    { v: 2, type: 'ready', epoch: 'epoch-abc12345', revisions: {} },
    { v: 1, type: 'payload', revisions: {} },
    { v: 1, type: 'dirty', topics: ['tasks', 'secrets'], revisions: { tasks: 1 } },
    { v: 1, type: 'dirty', topics: ['tasks', 'tasks'], revisions: { tasks: 1 } },
    { v: 1, type: 'dirty', topics: [], revisions: {} },
    { v: 1, type: 'ready', epoch: 'short', revisions: {} },
    { v: 1, type: 'ready', epoch: 'epoch-abc12345', revisions: { tasks: 1.5 } },
    { v: 1, type: 'ready', epoch: 'epoch-abc12345', revisions: { tasks: -1 } },
    { v: 1, type: 'ready', epoch: 'epoch-abc12345' },
    { v: 1, type: 'ready', epoch: 'epoch-abc12345', revisions: { Tasks: 1 } },
    { v: 1, type: 'ready', epoch: 'epoch-abc12345', revisions: { constructor: 1 } },
    { v: 1, type: 'ready', epoch: 'epoch-abc12345', revisions: { ...fullRevisions, extra: 1 } },
  ]) {
    assert.equal(parseEventFrame(refused), undefined, JSON.stringify(refused).slice(0, 80));
  }
  assert.equal(parseEventFrame('{"v":1,"type":"dirty","topics":["tasks"],"revisions":{},"x":"' + 'y'.repeat(MAX_FRAME_BYTES) + '"}'), undefined);

  // Fields the schema does not define are dropped by re-encoding, so nothing but revisions, topics and flags can travel.
  assert.deepEqual(parseEventFrame({ v: 1, type: 'ready', epoch: 'epoch-abc12345', revisions: { tasks: 1 }, content: 'a title' }),
    { v: 1, type: 'ready', epoch: 'epoch-abc12345', revisions: { tasks: 1 } });
  assert.deepEqual(parseEventFrame({ v: 1, type: 'dirty', topics: ['tasks'], revisions: { tasks: 1 }, token: 'secret' }),
    { v: 1, type: 'dirty', topics: ['tasks'], revisions: { tasks: 1 } });

  // A full frame - sixteen topics of the longest name and the largest counter, under the longest epoch - is inside the one
  // bound that lets a relay refuse a body instead of forwarding it.
  const full = readyFrame({ epoch: 'e'.repeat(64), revisions: fullRevisions });
  const fullText = frameText(full);
  assert.ok(fullText.length <= MAX_FRAME_BYTES, `a maximal frame fits the bound (${fullText.length} bytes)`);
  assert.deepEqual(parseEventFrame(fullText.split('data: ')[1].trim()), full);
  const fullDirty = dirtyFrame({ topics: fullNames, revisions: fullRevisions });
  assert.equal(fullDirty.topics.length, MAX_EVENT_TOPICS);
  assert.ok(frameText(fullDirty).length <= MAX_FRAME_BYTES, 'a maximal dirty frame fits too');
  // No frame a real build writes carries a Task id, a title or a note body: four topics, five numbers, one reason.
  for (const frame of [ready, dirty, pingFrame(), resetFrame('epoch')]) {
    const body = frameText(frame);
    assert.ok(body.length < 300, `a frame is small (${body.length} bytes)`);
    assert.doesNotMatch(body, /[0-9a-f]{32}/);
  }
  assert.match(mintEpoch(), /^[A-Za-z0-9_-]{8,64}$/);
  assert.notEqual(mintEpoch(), mintEpoch());
});

test('the revision publisher commits with the change and announces only after it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-revisions-'));
  const db = new DatabaseSync(join(dir, 'revisions.sqlite'));
  try {
    const revisions = openRevisions(db);
    const { feed, heard } = recordingFeed();
    const publisher = bindRevisionPublisher(db, { revisions, feed });
    assert.deepEqual(revisions.read(OWNER), EMPTY_VECTOR);

    // A committed transaction: the row is durable and the feed heard it once, with the topics it moved.
    publisher.transaction(() => publisher.bump(OWNER, [TASKS_TOPIC, INBOX_TOPIC]));
    assert.deepEqual(revisions.read(OWNER), { tasks: 1, inbox: 1, questions: 0, notes: 0 });
    assert.deepEqual(heard, [{ scope: OWNER, topics: [TASKS_TOPIC, INBOX_TOPIC] }]);

    // A rolled-back transaction: neither the row nor the announcement exists.
    assert.throws(() => publisher.transaction(() => {
      publisher.bump(OWNER, TASKS_TOPIC);
      throw new Error('rollback');
    }), /rollback/);
    assert.deepEqual(revisions.read(OWNER), { tasks: 1, inbox: 1, questions: 0, notes: 0 }, 'a rollback takes the revision with it');
    assert.equal(heard.length, 1, 'a rollback announces nothing');

    // A bump without a listener is still durable: this is the commit-before-notify crash window. The process that would
    // have been told is gone, the number it needed is not.
    const silent = bindRevisionPublisher(db, { revisions });
    silent.transaction(() => silent.bump(OWNER, QUESTIONS_TOPIC));
    const late = recordingFeed('epoch-late-0001');
    assert.deepEqual(revisions.read(OWNER), { tasks: 1, inbox: 1, questions: 1, notes: 0 });
    assert.equal(late.heard.length, 0, 'attaching is not a publication');
    assert.deepEqual(late.feed.epoch, 'epoch-late-0001');
    // A restart mints a different epoch, which is what makes an old cursor a reset rather than a silent gap.
    assert.notEqual(mintEpoch(), mintEpoch());

    // Scopes are owners: one owner's write is not another's news.
    publisher.transaction(() => publisher.bump('other', TASKS_TOPIC));
    assert.deepEqual(revisions.read('other'), { tasks: 1, inbox: 0, questions: 0, notes: 0 });
    assert.deepEqual(revisions.read(OWNER), { tasks: 1, inbox: 1, questions: 1, notes: 0 });
    assert.deepEqual(heard.at(-1), { scope: 'other', topics: [TASKS_TOPIC] });
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('every visible Task mutation moves its topic exactly once, and bookkeeping moves nothing', async t => {
  const { feed, heard } = recordingFeed();
  const harness = await createTaskLedgerHarness(t, { feed });
  const store = harness.store;
  const scope = harness.scope;
  const revisions = () => openRevisions(store.db).read(OWNER);
  const heardCount = () => heard.filter(entry => entry.scope === OWNER).length;

  let tasks = 0;
  let inbox = 0;
  // One visible change: it moves the topics it names by exactly one each, and says so once.
  const moved = ({ tasks: t = 0, inbox: i = 0 }, note = '') => {
    tasks += t;
    inbox += i;
    assert.deepEqual(revisions(), { tasks, inbox, questions: 0, notes: 0 }, note);
  };
  const steady = note => moved({}, note);
  const taskChange = note => moved({ tasks: 1 }, note);
  const itemChange = note => moved({ tasks: 1, inbox: 1 }, note);

  // create (root)
  const taskId = harness.createTask({ key: 'create-root' });
  taskChange('create');
  assert.deepEqual(heard.at(-1).topics, [TASKS_TOPIC]);
  // a replayed create is a receipt, not a change
  harness.createTask({ key: 'create-root' });
  steady('create replay');

  // A read moves nothing, whatever it reads.
  store.counts(scope); store.active(scope); store.history(scope); store.get(scope, taskId);
  store.openItems(scope); store.openItemCounts(scope); store.list(scope); store.notices(scope); store.pendingNotices(scope);
  steady('reads');

  // claim
  const claimed = harness.claim();
  assert.equal(claimed.id, taskId);
  taskChange('claim');
  assert.equal(store.claim(T0), undefined, 'no second claim');
  steady('a claim that found nothing');

  const executionId = claimed.execution_id;
  // The admission window and the admission itself: the window is bookkeeping, the admission is visible.
  assert.deepEqual(store.beginAdmission({ taskId, executionId, now: T0 }), { allowed: true });
  steady('admission window');
  assert.equal(store.recordAdmission({ taskId, executionId, submissionId: 'submission-1', now: T0 }), true);
  taskChange('admission');

  // A block with a new reason is visible; repeating the same reason (a retry horizon) is not.
  assert.equal(store.block({ taskId, executionId, reason: 'workspace is unavailable', now: T0, expectedSubmissionId: 'submission-1' }), true);
  taskChange('block');
  store.block({ taskId, executionId, reason: 'workspace is unavailable', now: T0, expectedSubmissionId: 'submission-1' });
  steady('a repeated block is a retry horizon');

  // progress: one visible note per first receipt; a replay writes nothing.
  assert.deepEqual(store.progress({ taskId, executionId, note: 'working', key: 'p-1', submissionId: 'submission-1', now: T0 }), { ok: true });
  taskChange('progress');
  store.progress({ taskId, executionId, note: 'working', key: 'p-1', submissionId: 'submission-1', now: T0 });
  steady('progress replay');

  // park: the Task moved to waiting and the Inbox gained an item.
  const parked = store.park({ taskId, executionId, kind: 'question', title: 'Which?', body: 'Which?', key: 'i-1', submissionId: 'submission-1', now: T0 });
  itemChange('park');
  assert.throws(() => store.park({ taskId, executionId, kind: 'question', title: 'Again?', body: 'Again?', key: 'i-2', submissionId: 'submission-1', now: T0 }), { statusCode: 409 });
  steady('a refused park');

  // respond: the item closed and the Task is queued. A repeat and a conflict change nothing.
  const receipt = store.respond(scope, parked.itemId, 'Answer', T0);
  itemChange('respond');
  assert.deepEqual(store.respond(scope, parked.itemId, 'Answer', T0), receipt);
  steady('respond replay');
  assert.throws(() => store.respond(scope, parked.itemId, 'Other', T0), { statusCode: 409 });
  steady('respond conflict');

  // The resume: claim again, then an admission that delivers the answer stamps the item and clears the block.
  const resumed = harness.claim();
  assert.equal(resumed.execution_id, executionId);
  taskChange('resume claim');
  assert.equal(store.recordAdmission({ taskId, executionId, submissionId: 'submission-2', itemId: parked.itemId, clearBlock: true, now: T0 }), true);
  itemChange('a delivering admission');

  // acceptFinish and settle.
  assert.deepEqual(store.acceptFinish({ taskId, executionId, summary: 'Done', key: 'f-1', submissionId: 'submission-2', now: T0 }), { accepted: true });
  taskChange('finish');
  store.acceptFinish({ taskId, executionId, summary: 'Done', key: 'f-1', submissionId: 'submission-2', now: T0 });
  steady('finish replay');
  const settled = store.settle({ taskId, executionId, outcome: 'done', summary: 'Done', key: 's-1', submissionId: 'submission-2', now: T0 });
  assert.equal(settled.status, 'done');
  taskChange('settle');
  store.settle({ taskId, executionId, outcome: 'done', summary: 'Done', key: 's-1', submissionId: 'submission-2', now: T0 });
  steady('settle replay');

  // cancel is a visible tombstone; a second cancellation is the same tombstone.
  const second = harness.createTask({ key: 'create-second' });
  taskChange('create second');
  assert.equal(store.cancel(scope, second, T0).task.status, 'cancelled');
  taskChange('cancel');
  assert.deepEqual(heard.at(-1).topics, [TASKS_TOPIC], 'a Task with no Inbox item moves the list only');
  store.cancel(scope, second, T0);
  steady('cancel replay');

  // A cancelled Task that holds the owner's open item closes it in the same commit, so the card cannot outlive its badge by a
  // fallback interval: both topics, one announcement.
  const third = harness.createTask({ key: 'create-third' });
  taskChange('create third');
  const thirdClaim = harness.claim();
  assert.equal(thirdClaim.id, third);
  taskChange('third claim');
  assert.equal(store.recordAdmission({ taskId: third, executionId: thirdClaim.execution_id, submissionId: 'submission-3', now: T0 }), true);
  taskChange('admission third');
  const thirdItem = store.park({
    taskId: third, executionId: thirdClaim.execution_id, kind: 'question', title: 'Still needed?',
    body: 'Still needed?', key: 'i-third', submissionId: 'submission-3', now: T0,
  });
  itemChange('park third');
  assert.equal(store.cancel(scope, third, T0).task.status, 'cancelled');
  itemChange('cancel with an open item');
  assert.deepEqual(heard.at(-1).topics, [TASKS_TOPIC, INBOX_TOPIC],
    'a tombstone that closes an Inbox item announces both topics');
  assert.equal(store.db.prepare('SELECT status FROM task_inbox_items WHERE id=?').get(thirdItem.itemId).status, 'cancelled');

  // Discharging the abort debt moves the detail's `abortPending` and `stopConfirmedAt`, not the list row: `tasks`, once. A
  // replay of a discharge that is no longer owed writes nothing and announces nothing.
  assert.equal(store.dischargeAbort({ taskId: third, reason: 'aborted', now: T0 }), true);
  taskChange('discharge abort');
  assert.deepEqual(heard.at(-1).topics, [TASKS_TOPIC], 'a discharged abort is a Task detail change');
  assert.equal(store.dischargeAbort({ taskId: third, reason: 'aborted', now: T0 }), false);
  steady('discharge replay');

  // Nothing above published twice: every mutation that moved a topic announced exactly once, for this scope only.
  const visible = { tasks, inbox };
  assert.deepEqual(revisions(), { ...visible, questions: 0, notes: 0 });
  assert.equal(heard.length, heardCount(), 'every publication was for this scope');
  assert.equal(heard.length, tasks, 'one announcement per visible Task change');
  assert.equal(heard.filter(entry => entry.topics.includes(INBOX_TOPIC)).length, inbox, 'and one per Inbox change');
});

test('a settle replay announces a delivery only when it actually stamps one', async t => {
  // The replay of a settle is a no-op *by receipt* - it repeats no outward effect and is answered by what the first attempt
  // recorded. But its evidence is still written: a delivery item that is not yet stamped is stamped by the replay, and that
  // is a visible change (the Task detail stops saying "delivery not confirmed"). So the rule is the durable one - announce
  // when a row moved, announce nothing when it did not - and this asserts both halves of it, because "bump on replay" would
  // be a spurious frame and "never bump on replay" was a missed one.
  const { feed, heard } = recordingFeed();
  const harness = await createTaskLedgerHarness(t, { feed });
  const store = harness.store;
  const scope = harness.scope;
  const revisions = () => openRevisions(store.db).read(OWNER);

  const taskId = harness.createTask({ key: 'create-replay-settle' });
  const claimed = harness.claim();
  const executionId = claimed.execution_id;
  assert.equal(store.recordAdmission({ taskId, executionId, submissionId: 'submission-1', now: T0 }), true);
  const item = store.park({
    taskId, executionId, kind: 'question', title: 'Which bin?', body: 'Which bin?',
    key: 'i-replay', submissionId: 'submission-1', now: T0,
  });
  assert.equal(store.respond(scope, item.itemId, 'The green one', T0).status, 'answered');
  assert.equal(harness.items(taskId)[0].delivered_at, null, 'the answer is queued and nothing has proved a delivery');

  // The resume and the settlement. The settle names no delivered item, so it moves the list only.
  assert.equal(harness.claim().execution_id, executionId);
  assert.equal(store.recordAdmission({ taskId, executionId, submissionId: 'submission-2', now: T0 }), true);
  const settled = store.settle({ taskId, executionId, outcome: 'failed', summary: 'stopped', key: 's-1', submissionId: 'submission-2', now: T0 });
  assert.equal(settled.status, 'failed');
  const before = { ...revisions() };
  const heardBefore = heard.length;

  // A replay that carries the delivery: it stamps the still-undelivered item, so it moves `tasks` and `inbox` in this commit.
  // Before the fix this wrote the row and announced nothing, so the open tab kept saying "delivery not confirmed" until its
  // next fallback tick.
  assert.deepEqual(
    store.settle({ taskId, executionId, outcome: 'failed', summary: 'stopped', key: 's-1', submissionId: 'submission-2', deliveredItems: [item.itemId], now: T0 + 1 }),
    settled,
  );
  assert.notEqual(harness.items(taskId)[0].delivered_at, null, 'the replay recorded the delivery it carried');
  assert.deepEqual(revisions(), { ...before, tasks: before.tasks + 1, inbox: before.inbox + 1 });
  assert.deepEqual(heard.at(-1), { scope: OWNER, topics: [TASKS_TOPIC, INBOX_TOPIC] });
  assert.equal(heard.length, heardBefore + 1, 'exactly one announcement for the row the replay moved');

  // And a replay that stamps nothing changed nothing: no revision, no frame. This is the half that keeps a retried settle
  // from being traffic.
  store.settle({ taskId, executionId, outcome: 'failed', summary: 'stopped', key: 's-1', submissionId: 'submission-2', deliveredItems: [item.itemId], now: T0 + 2 });
  assert.deepEqual(revisions(), { ...before, tasks: before.tasks + 1, inbox: before.inbox + 1 });
  assert.equal(heard.length, heardBefore + 1, 'a replay that stamped nothing announced nothing');
});

test('excluded bookkeeping and reads move nothing at all', async t => {
  const { feed, heard } = recordingFeed();
  const harness = await createTaskLedgerHarness(t, { feed });
  const store = harness.store;
  const before = () => openRevisions(store.db).read(OWNER);
  const taskId = harness.createTask({ key: 'create' });
  const claimed = harness.claim();
  const executionId = claimed.execution_id;
  store.beginAdmission({ taskId, executionId, now: T0 });
  store.recordAdmission({ taskId, executionId, submissionId: 'submission-1', now: T0 });
  const baseline = before();
  const announcements = heard.length;

  // A lease read and renewal is not a change; neither is a deferred intent or an abort retry ladder.
  store.dueLease(0);
  store.dueIntents(0);
  store.admitLease?.({ taskId, executionId, now: T0 });
  store.deferIntent({ taskId, executionId, ms: 1_000, now: T0 });
  store.retryAbort({ taskId, now: T0 });
  store.unstampedNotices();
  store.noticeClaims();
  store.unclassifiedNoticeTurns();
  store.classifyNoticeTurn('turn', true);
  store.claimNotices('scope', { turn: 'turn', beforeAdmission: true, now: T0 });
  store.stampNotices({ seqs: [], submissionId: 'submission-1', turnId: 'turn', turn: 'turn', now: T0 });
  store.releaseNotices({ seqs: [], turn: 'turn' });
  store.prunePreviewAssets({ now: T0 });
  store.dueAbort(0);
  store.dueConversationOutcomes(0);
  store.meta(taskId); store.task(taskId); store.status(taskId); store.children('scope', 'no-session');
  store.inboxBody('scope', taskId, 'f'.repeat(32));
  store.inboxItem('f'.repeat(32));

  assert.deepEqual(before(), baseline, 'bookkeeping and reads moved no topic');
  assert.equal(heard.length, announcements, 'and announced nothing');

  // A refused mutation is a caller's error, not a change: a create with a foreign parent throws before it writes.
  assert.throws(() => store.create({
    owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title: 'x', input: 'y',
    parentSessionId: 'session-of-nothing', parentExecution: { taskId, executionId }, key: 'create-child-bad', now: T0,
  }), { statusCode: 409 });
  assert.deepEqual(before(), baseline);
  assert.equal(heard.length, announcements);
});

test('the question store publishes open, answer and admission, and nothing on a replay', async t => {
  const { feed, heard } = recordingFeed();
  const harness = await createTaskLedgerHarness(t, { feed });
  const store = harness.store;
  const inbox = openInboxStore(store.db, { feed });
  const revisions = () => openRevisions(store.db).read(OWNER);
  const owner = 'owner';
  const agent = 'agent';
  const parentTurn = 'a'.repeat(64);

  const asked = inbox.ask({ agent, owner, parentTurn, parentClientId: 'turn-1', prompt: 'Ready?', idempotencyKey: 'k-1', now: T0 });
  assert.deepEqual(revisions(), { tasks: 0, inbox: 0, questions: 1, notes: 0 });
  assert.deepEqual(heard.at(-1), { scope: owner, topics: [QUESTIONS_TOPIC] });
  // A replay of the same idempotency key is the same question and no change.
  inbox.ask({ agent, owner, parentTurn, parentClientId: 'turn-1', prompt: 'Ready?', idempotencyKey: 'k-1', now: T0 });
  assert.equal(revisions().questions, 1);

  const receipt = inbox.respond({ owner, agent, id: asked.id, answer: 'Yes', now: T0 });
  assert.equal(receipt.status, 'answered');
  assert.equal(revisions().questions, 2);
  // The same judgement again is the recorded receipt, and a different one is a conflict: neither moves the topic.
  inbox.respond({ owner, agent, id: asked.id, answer: 'Yes', now: T0 });
  assert.throws(() => inbox.respond({ owner, agent, id: asked.id, answer: 'No', now: T0 }), { statusCode: 409 });
  assert.equal(revisions().questions, 2);

  // The drain's own reads are invisible; the admission it records is the visible half.
  inbox.pending(T0);
  inbox.intent(receipt.continuationTurnId);
  assert.equal(revisions().questions, 2);
  assert.equal(inbox.admitted(receipt.continuationTurnId), true);
  assert.equal(revisions().questions, 3);
  assert.equal(inbox.admitted(receipt.continuationTurnId), false, 'a second admission discharges nothing');
  assert.equal(revisions().questions, 3);

  // A foreign owner sees none of it.
  assert.deepEqual(openRevisions(store.db).read('other'), EMPTY_VECTOR);
});

test('a relay note commits with its revision, for the recipient only, and a replay does not', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-note-revisions-'));
  const { feed, heard } = recordingFeed();
  const store = openRelayStore(join(dir, 'relay.sqlite'), { feed });
  t.after(async () => {
    store.db.close();
    await rm(dir, { recursive: true, force: true });
  });
  assert.deepEqual(store.revisions.read('agent'), EMPTY_VECTOR);
  const first = store.inbox('peer', 'agent', 'a note', 'key-1');
  assert.deepEqual(store.revisions.read('agent'), { tasks: 0, inbox: 0, questions: 0, notes: 1 });
  assert.deepEqual(heard, [{ scope: 'agent', topics: [NOTES_TOPIC] }]);
  // A replay of the same note under the same key writes nothing and announces nothing.
  assert.deepEqual(store.inbox('peer', 'agent', 'a note', 'key-1'), first);
  assert.equal(store.revisions.read('agent').notes, 1);
  assert.equal(heard.length, 1);
  // A different body under a used key is the same 409 it always was, and still no change.
  assert.throws(() => store.inbox('peer', 'agent', 'another note', 'key-1'), { statusCode: 409 });
  assert.equal(store.revisions.read('agent').notes, 1);
  // Reads are reads.
  store.messages('agent');
  store.conversationRows('agent', 10);
  assert.equal(store.revisions.read('agent').notes, 1);
  // The topic is keyed by the recipient, which is the audience `/api/inbox` reads: another agent is untouched.
  store.inbox('peer', 'someone-else', 'private', 'key-2');
  assert.equal(store.revisions.read('agent').notes, 1);
  assert.equal(store.revisions.read('someone-else').notes, 1);
});

test('a ledger restarted on the same file reports the committed revision, and a fresh epoch', async t => {
  const { feed } = recordingFeed();
  const harness = await createTaskLedgerHarness(t, { feed });
  harness.createTask({ key: 'create', title: 'before restart' });
  const committed = openRevisions(harness.store.db).read(OWNER);
  assert.equal(committed.tasks, 1);
  harness.restart();
  assert.deepEqual(openRevisions(harness.store.db).read(OWNER), committed, 'the revision is durable, not in memory');
  // The process that restarted mints a new epoch; a cursor from the old one is a reset, and the next ready carries this.
  const restarted = createRevisionFeed({ epoch: mintEpoch() });
  assert.notEqual(restarted.epoch, feed.epoch);
});

test('a cancelled parent announces the Inbox its child was holding, and a child-wait park and wake announce theirs', async t => {
  const { feed, heard } = recordingFeed();
  const harness = await createTaskLedgerHarness(t, { feed });
  const store = harness.store;
  const revisions = () => openRevisions(store.db).read(OWNER);
  const ORCHESTRATOR = { id: 'orchestrator', revision: 'r1', orchestrator: true };
  const pendingEvents = new Map();
  // The child-wait boundary shares this ledger's publisher: its two visible writes are announced through it, in the same
  // transaction, for the row's own owner.
  const waits = store.waits;
  assert.ok(waits, 'the ledger exposes its child-wait boundary');

  const parent = store.create({
    owner: OWNER, agent: 'agent', scope: harness.scope, originTurnId: 'turn', title: 'parent', input: 'parent',
    blueprintSnapshot: ORCHESTRATOR, parentSessionId: 'conversation-1', key: 'create-parent', now: T0,
  });
  const parentClaim = store.claim(T0);
  assert.equal(parentClaim.id, parent.id);
  assert.equal(store.bindTaskSession({ taskId: parent.id, executionId: parentClaim.execution_id, sessionId: 'pi-1', now: T0 }), true);
  assert.equal(store.recordAdmission({ taskId: parent.id, executionId: parentClaim.execution_id, submissionId: 'sub-parent', now: T0 }), true);
  const child = store.create({
    owner: OWNER, agent: 'agent', scope: harness.scope, originTurnId: 'turn', title: 'child', input: 'child',
    parentSessionId: 'pi-1', key: 'create-child', now: T0,
    parentExecution: { taskId: parent.id, executionId: parentClaim.execution_id, submissionId: 'sub-parent' },
  });
  const childClaim = store.claim(T0);
  assert.equal(childClaim.id, child.id);
  assert.equal(store.recordAdmission({ taskId: child.id, executionId: childClaim.execution_id, submissionId: 'sub-child', now: T0 }), true);
  const item = store.park({
    taskId: child.id, executionId: childClaim.execution_id, kind: 'report', title: 'Review this',
    body: 'A report the owner has not read yet.', key: 'park-child', submissionId: 'sub-child', now: T0,
  });

  // Cancelling the parent cancels the child with it, and the child was holding the owner's open item: the tombstone is two
  // topics, not the list alone.
  const before = { ...revisions() };
  assert.deepEqual(store.cancel(harness.scope, parent.id, T0).descendants, [child.id]);
  assert.deepEqual(revisions(), { ...before, tasks: before.tasks + 1, inbox: before.inbox + 1 });
  assert.deepEqual(heard.at(-1).topics, [TASKS_TOPIC, INBOX_TOPIC],
    'the cascade closes a descendant item, so the Inbox moves with the tombstone');
  assert.equal(store.db.prepare('SELECT status FROM task_inbox_items WHERE id=?').get(item.itemId).status, 'cancelled');

  // A second family for the child-wait writes: arming is bookkeeping, the park is a visible waiting state, and the wake is a
  // visible return to `queued`.
  const orchestrator = store.create({
    owner: OWNER, agent: 'agent', scope: harness.scope, originTurnId: 'turn', title: 'waiter', input: 'waiter',
    blueprintSnapshot: ORCHESTRATOR, parentSessionId: 'conversation-2', key: 'create-waiter', now: T0,
  });
  const waitingClaim = store.claim(T0);
  assert.equal(waitingClaim.id, orchestrator.id);
  assert.equal(store.bindTaskSession({ taskId: orchestrator.id, executionId: waitingClaim.execution_id, sessionId: 'pi-2', now: T0 }), true);
  assert.equal(store.recordAdmission({ taskId: orchestrator.id, executionId: waitingClaim.execution_id, submissionId: 'sub-wait', now: T0 }), true);
  store.create({
    owner: OWNER, agent: 'agent', scope: harness.scope, originTurnId: 'turn', title: 'grandchild', input: 'work',
    parentSessionId: 'pi-2', key: 'create-grandchild', now: T0,
    parentExecution: { taskId: orchestrator.id, executionId: waitingClaim.execution_id, submissionId: 'sub-wait' },
  });

  const armedAt = heard.length;
  const armed = waits.armChildWait({ taskId: orchestrator.id, executionId: waitingClaim.execution_id, submissionId: 'sub-wait', key: 'wait', now: T0 });
  assert.equal(armed.state, 'armed');
  assert.equal(heard.length, armedAt, 'arming a wait changes nothing the owner reads');

  const parkAt = revisions();
  assert.equal(waits.completeChildWait({ taskId: orchestrator.id, executionId: waitingClaim.execution_id, submissionId: 'sub-wait', now: T0 }).state, 'waiting');
  assert.deepEqual(revisions(), { ...parkAt, tasks: parkAt.tasks + 1 }, 'the park moved the Task list');
  assert.deepEqual(heard.at(-1).topics, [TASKS_TOPIC], 'and announced it once, on `tasks`');
  const parkedAt = heard.length;
  waits.completeChildWait({ taskId: orchestrator.id, executionId: waitingClaim.execution_id, submissionId: 'sub-wait', now: T0 + 1 });
  assert.equal(heard.length, parkedAt, 'a repeated completion of the same park writes nothing');

  // A pending event wakes the parent: `waiting` -> `queued`, which the list and the counts show.
  pendingEvents.set(orchestrator.id, [{ seq: 7 }]);
  const beforeWake = revisions();
  const promoted = waits.promoteChildWaits({ now: T0 + 2, pendingEvent: ({ taskId }) => pendingEvents.get(taskId) });
  assert.deepEqual(promoted, [{ taskId: orchestrator.id, executionId: waitingClaim.execution_id, wakeSeq: 7 }]);
  assert.deepEqual(revisions(), { ...beforeWake, tasks: beforeWake.tasks + 1 }, 'the wake moved the Task list');
  assert.deepEqual(heard.at(-1).topics, [TASKS_TOPIC], 'and announced it once, on `tasks`');
  const wokenAt = heard.length;
  waits.promoteChildWaits({ now: T0 + 3, pendingEvent: ({ taskId }) => pendingEvents.get(taskId) });
  assert.equal(heard.length, wokenAt, 'a wait that is already woken is never promoted twice');
});
