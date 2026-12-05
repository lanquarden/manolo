import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openTaskStore } from '../src/task-store.mjs';

// The notice partition at the ledger boundary (design §6). A Task event is a durable row; whether it is a *notice* the
// model must carry is a read-side decision, and this file drives the real reads over rows the real producers wrote:
//
//   * a root Task's terminal outcome travels to its Conversation by the Pi steer (`dueConversationOutcomes`), so the old
//     `taskNotices` path must not carry it a second time - while the owner's own chat read keeps it exactly as it was;
//   * a descendant's outcome/blocked/response is housekeeping inside a root the owner already reads, so neither the chat
//     nor the model selection shows it;
//   * a descendant's Inbox question/report is the owner's own turn and stays visible and promptable, under its own Task id.
//
// Nothing here injects an event, rewrites a notice or touches the frozen claim table except where the test says so: the
// rows come from `settle`, `block`, `park` and `respond`, which are the only writers of `task_events`.

const T0 = 1_700_000_000_000;
const ORCHESTRATOR = { id: 'orchestrator', revision: 'r1', orchestrator: true };

function fixture(db = new DatabaseSync(':memory:')) {
  const store = openTaskStore(db);
  let count = 0;
  const lastEvent = () => store.db.prepare('SELECT seq, kind, task_id, text FROM task_events ORDER BY seq DESC LIMIT 1').get();
  const outcomeSeq = id => store.db.prepare(
    "SELECT seq FROM task_events WHERE task_id=? AND kind='outcome' ORDER BY seq DESC LIMIT 1").get(id)?.seq;

  // The owner asked for this Task directly in a Conversation: `conversation` is the Conversation's own Pi id, never a Task
  // session. A legacy row is the same Task with its lineage erased, which is how a pre-lineage row reads today.
  const root = ({ conversation = 7, title = 'root', scope = 'scope', snapshot, now = T0 } = {}) => {
    const created = store.create({
      owner: 'owner', agent: 'agent', scope, originTurnId: 'turn-root', title, input: 'root input',
      finishRequired: false, parentSessionId: conversation, key: `root-${++count}`, now,
      ...(snapshot && { blueprintSnapshot: snapshot }),
    });
    const claimed = store.claim(now);
    assert.equal(claimed.id, created.id, 'the fixture claims the row it just created');
    const submission = `sub-${created.id}`;
    assert.equal(store.recordAdmission({ taskId: created.id, executionId: claimed.execution_id, submissionId: submission, now }), true);
    return { taskId: created.id, executionId: claimed.execution_id, submission, scope };
  };

  // A Task's own Pi conversation, bound once: what a child names as its parent session.
  const bind = (task, now = T0) => {
    const session = `pi-${task.taskId}`;
    assert.equal(store.bindTaskSession({ taskId: task.taskId, executionId: task.executionId, sessionId: session, now }), true);
    return { ...task, session };
  };

  // A Task the parent launched through the ledger's own fence, so its `parent_session_id` is a Task's session and the
  // ledger has the relation that makes it a descendant.
  const child = (parent, { title = 'child', now = T0 } = {}) => {
    const created = store.create({
      owner: 'owner', agent: 'agent', scope: parent.scope, originTurnId: 'turn-root', title, input: 'child input',
      finishRequired: false, parentSessionId: parent.session, key: `child-${++count}`, now,
      parentExecution: { taskId: parent.taskId, executionId: parent.executionId, submissionId: parent.submission },
    });
    const claimed = store.claim(now);
    assert.equal(claimed.id, created.id, 'the fixture claims the child it just created');
    const submission = `sub-${created.id}`;
    assert.equal(store.recordAdmission({
      taskId: created.id, executionId: claimed.execution_id, submissionId: submission, now,
    }), true);
    return { taskId: created.id, executionId: claimed.execution_id, submission, scope: parent.scope };
  };

  const finish = (task, { outcome = 'done', summary = 'finished', now = T0 } = {}) => {
    assert.equal(store.settle({
      taskId: task.taskId, executionId: task.executionId, outcome, summary,
      key: `settle-${task.taskId}`, submissionId: task.submission, now,
    }).status, outcome);
    return outcomeSeq(task.taskId);
  };

  const block = (task, reason, now = T0) => {
    assert.equal(store.block({ taskId: task.taskId, executionId: task.executionId, reason, now }), true);
    return lastEvent().seq;
  };

  const park = (task, kind, title, now = T0) => {
    store.park({
      taskId: task.taskId, executionId: task.executionId, kind, title, body: title,
      key: `park-${task.taskId}`, submissionId: task.submission, now,
    });
    const item = store.db.prepare("SELECT id FROM task_inbox_items WHERE task_id=? AND status='open'").get(task.taskId);
    return { seq: lastEvent().seq, itemId: item.id };
  };

  const respond = (task, itemId, answer, now = T0) => {
    assert.equal(store.respond(task.scope, itemId, answer, now).status, 'answered');
    return { seq: lastEvent().seq };
  };

  return { store, root, bind, child, finish, block, park, respond, lastEvent, outcomeSeq };
}

// Every shape the partition can meet, built once per test with the real producers. Phases are ordered so a `claim` in the
// fixture always names the row just created (nothing is left queued until the responses at the end).
function scenario() {
  const f = fixture();
  const { store } = f;

  const rootDone = f.root({ conversation: 42, title: 'root done' });
  const rootDoneSeq = f.finish(rootDone, { summary: 'the root finished' });

  const rootDoneTwo = f.root({ conversation: 43, title: 'root done twice' });
  const rootDoneTwoSeq = f.finish(rootDoneTwo);

  const legacy = f.root({ conversation: 7, title: 'legacy root' });
  store.db.prepare('UPDATE task_ledger SET parent_session_id=NULL WHERE id=?').run(legacy.taskId);
  const legacySeq = f.finish(legacy);

  const unaddressable = f.root({ conversation: 'conversation-1', title: 'unaddressable root' });
  const unaddressableSeq = f.finish(unaddressable);

  const parent = f.bind(f.root({ conversation: 7, title: 'orchestrator root', snapshot: ORCHESTRATOR }));

  const childOutcome = f.child(parent, { title: 'child outcome' });
  const childOutcomeSeq = f.finish(childOutcome);

  const childBlocked = f.child(parent, { title: 'child blocked' });
  const childBlockedSeq = f.block(childBlocked, 'waiting on a lost workspace');

  const childQuestion = f.child(parent, { title: 'child question' });
  const childQuestionPark = f.park(childQuestion, 'question', 'Which ledger should I use?');
  const childQuestionSeq = childQuestionPark.seq;

  const childReport = f.child(parent, { title: 'child report' });
  const childReportPark = f.park(childReport, 'report', 'The draft is ready.');
  const childReportSeq = childReportPark.seq;

  const scopedChild = f.child(parent, { title: 'scoped child' });
  const scopedChildSeq = f.finish(scopedChild);

  const rootQuestion = f.root({ conversation: 44, title: 'root question' });
  const rootQuestionSeq = f.park(rootQuestion, 'question', 'Which reviewer?').seq;

  const rootBlocked = f.root({ conversation: 45, title: 'root blocked' });
  const rootBlockedSeq = f.block(rootBlocked, 'waiting on a profile');

  const rootResponse = f.root({ conversation: 46, title: 'root response' });
  const rootResponsePark = f.park(rootResponse, 'question', 'Ship it?');
  const rootResponseSeq = rootResponsePark.seq;

  const otherRoot = f.root({ conversation: 77, title: 'other scope root', scope: 'other' });
  const otherRootSeq = f.finish(otherRoot);

  // The two responses are last, so the sequence order stays the order the tasks above were built in. A response is the
  // other half of an Inbox item, not a new Task.
  const childResponseSeq = f.respond(childQuestion, childQuestionPark.itemId, 'the second ledger').seq;
  const rootResponseAnswerSeq = f.respond(rootResponse, rootResponsePark.itemId, 'yes').seq;

  return {
    store,
    tasks: { rootDone, rootDoneTwo, legacy, unaddressable, parent, childOutcome, childBlocked, childQuestion, childReport, scopedChild, rootQuestion, rootBlocked, rootResponse, otherRoot },
    seq: {
      rootDone: rootDoneSeq, rootDoneTwo: rootDoneTwoSeq, legacy: legacySeq, unaddressable: unaddressableSeq,
      childOutcome: childOutcomeSeq, childBlocked: childBlockedSeq, childQuestion: childQuestionSeq,
      childReport: childReportSeq, scopedChild: scopedChildSeq, rootQuestion: rootQuestionSeq,
      rootBlocked: rootBlockedSeq, rootResponse: rootResponseSeq, otherRoot: otherRootSeq,
      childResponse: childResponseSeq, rootResponseAnswer: rootResponseAnswerSeq,
    },
  };
}

// What the owner's chat read keeps, in ascending sequence order. A root terminal outcome is the notice the Conversation
// already shows; a descendant's Inbox question/report is the owner's turn. Only the descendant's housekeeping is hidden.
const OWNER_SEQUENCE = ['rootDone', 'rootDoneTwo', 'legacy', 'unaddressable', 'childQuestion', 'childReport',
  'rootQuestion', 'rootBlocked', 'rootResponse', 'rootResponseAnswer'];
// What the model may be prompted with: the same list minus every root terminal outcome (the steer delivers those).
const MODEL_SEQUENCE = ['legacy', 'unaddressable', 'childQuestion', 'childReport', 'rootQuestion', 'rootBlocked',
  'rootResponse', 'rootResponseAnswer'];

test('the chat read keeps root outcomes and a descendant’s Inbox turns, and hides only its housekeeping', () => {
  const { store, tasks } = scenario();

  const owner = store.notices('scope');
  assert.deepEqual(owner.map(note => note.text), OWNER_SEQUENCE.map(name => expectText(name)), 'the owner read is exactly the visible set, in order');
  const hidden = ['childOutcome', 'childBlocked', 'childResponse'];
  for (const name of hidden) {
    assert.ok(!owner.some(note => note.text === expectText(name)), `a descendant’s ${name} is housekeeping and is not a chat notice`);
  }

  // The shape the worker serves is unchanged: the same four fields, the Task id and kind the notice always had.
  for (const note of owner) assert.deepEqual(Object.keys(note).sort(), ['createdAt', 'kind', 'taskId', 'text']);
  const question = owner.find(note => note.text === expectText('childQuestion'));
  assert.deepEqual([question.kind, question.taskId], ['inbox', tasks.childQuestion.taskId]);
  assert.match(question.createdAt, /^\d{4}-\d{2}-\d{2}T/);
  // A bounded prompt is what the producer wrote; the read never widens it into raw work logs.
  assert.match(question.text, /^Task “child question” is waiting for input: Which ledger should I use\?$/);

  // A descendant’s question and report are the *same* notice a root would produce: a kind, a Task link and bounded text.
  const report = owner.find(note => note.kind === 'inbox' && note.text.includes('submitted a report'));
  assert.match(report.text, /^Task “child report” submitted a report for review: The draft is ready\.$/);

  // A filter that is not applied before the bound would let hidden rows crowd out the newest visible one.
  assert.deepEqual(store.notices('scope', 1).map(note => note.text), [expectText('rootResponseAnswer')]);
  assert.deepEqual(store.notices('scope', 2).map(note => note.text),
    [expectText('rootResponse'), expectText('rootResponseAnswer')]);
});

test('the model selection excludes root outcomes and descendant housekeeping, and keeps Inbox turns promptable', () => {
  const { store, seq } = scenario();

  const pending = store.pendingNotices('scope');
  assert.deepEqual(pending.map(note => note.text), MODEL_SEQUENCE.map(name => expectText(name)),
    'the model is offered exactly the notices that are not on another delivery path');
  assert.ok(!pending.some(note => note.task_id === seq.rootDone), 'a root outcome is not also a task notice');
  assert.ok(!pending.some(note => note.task_id === seq.childOutcome), 'a child outcome is housekeeping');
  assert.ok(!pending.some(note => note.task_id === seq.childBlocked), 'a child block is housekeeping');
  assert.ok(!pending.some(note => note.task_id === seq.childResponse), 'a child response is housekeeping');
  // The read's row shape is the one the worker forwards today.
  for (const note of pending) assert.deepEqual(Object.keys(note).sort(), ['created_at', 'kind', 'seq', 'task_id', 'text']);

  // The filter runs before the bound: the first visible notice is offered even though hidden rows precede it. The probe
  // turn is never admitted, so the caller releases the reservation it made and the notice is owed again.
  assert.deepEqual(store.pendingNotices('scope', 1).map(note => note.seq), [seq.legacy]);
  assert.deepEqual(store.claimNotices('scope', { turn: 'turn-limited', beforeAdmission: true, limit: 1 }).map(note => note.seq),
    [seq.legacy], 'a hidden row never consumes the one slot');
  assert.equal(store.releaseNotices({ seqs: [seq.legacy], turn: 'turn-limited' }), 1);

  const claimed = store.claimNotices('scope', { turn: 'turn-partition', beforeAdmission: true });
  assert.deepEqual(claimed.map(note => note.text), MODEL_SEQUENCE.map(name => expectText(name)));
  assert.deepEqual(claimed.map(note => note.seq), pending.map(note => note.seq), 'selection and the diagnostic read agree');
  // The Inbox question keeps the original Task id and the scope model: it is promptable under its own Task.
  const question = claimed.find(note => note.kind === 'inbox' && note.text.includes('waiting for input'));
  assert.equal(question.task_id, pending.find(note => note.seq === question.seq).task_id);
  assert.ok(question.task_id !== seq.rootDone, 'a descendant Inbox notice is still its own Task, never folded into the root');
  // Re-reading the same turn returns the frozen set, not a fresh selection.
  assert.deepEqual(store.claimNotices('scope', { turn: 'turn-partition', beforeAdmission: true }).map(note => note.seq),
    claimed.map(note => note.seq));
});

test('a root outcome has exactly one model path, and a claim frozen before the partition is preserved', () => {
  const { store, seq } = scenario();

  // The steer offers every root outcome the ledger holds, and the scope it belongs to travels with it.
  const due = store.dueConversationOutcomes(T0, 8);
  assert.deepEqual(due.filter(item => item.sessionId === 'scope').map(item => item.seq), [seq.rootDone, seq.rootDoneTwo],
    'the root outcomes are the Conversation’s to deliver');
  assert.deepEqual(due.map(item => item.seq), [seq.rootDone, seq.rootDoneTwo, seq.otherRoot],
    'nothing but a root outcome is offered to the steer');
  // Exactly one path: the same event is not also offered to the model.
  const modelSeqs = () => store.pendingNotices('scope').map(note => note.seq);
  assert.ok(!modelSeqs().includes(seq.rootDone) && !modelSeqs().includes(seq.rootDoneTwo));

  // A deferral - the steer asked Pi and Pi could not take it - is not a hand-back to the model.
  const deferred = store.recordConversationOutcome({ seq: seq.rootDoneTwo, sessionId: 'scope', conversationId: 43, now: T0 });
  assert.equal(deferred.accepted, false);
  assert.ok(!modelSeqs().includes(seq.rootDoneTwo), 'a deferred root stays on the steer’s path');
  // And an accepted one is not re-litigated as a notice either.
  const accepted = store.recordConversationOutcome({
    seq: seq.rootDoneTwo, sessionId: 'scope', conversationId: 43, submissionId: 'sub-steer', now: T0,
  });
  assert.equal(accepted.accepted, true);
  assert.ok(!modelSeqs().includes(seq.rootDoneTwo));

  // A claim made before this partition existed is the record of what that turn was actually prompted with. It is re-offered
  // to its own turn although the partition would not select the row now, so a retry keeps its frozen receipt.
  store.db.prepare('INSERT INTO task_notice_claims(seq, turn, created_at, before_admission) VALUES(?,?,?,1)')
    .run(seq.rootDone, 'turn-before-partition', new Date(T0).toISOString());
  assert.deepEqual(
    store.claimNotices('scope', { turn: 'turn-before-partition', beforeAdmission: true }).map(note => note.seq),
    [seq.rootDone], 'the frozen claim is honoured, not filtered away',
  );
  // Stamping it records the delivery the turn really made, and the frozen claim is paid rather than stranded.
  assert.equal(store.stampNotices({
    seqs: [seq.rootDone], submissionId: 'sub-old', turnId: 'turn-old', turn: 'turn-before-partition', now: T0,
  }), 1);
  assert.deepEqual(store.noticeClaimsFor('turn-before-partition'), []);
  const stamped = store.db.prepare('SELECT delivered_at, submission_id FROM task_events WHERE seq=?').get(seq.rootDone);
  assert.deepEqual([stamped.delivered_at !== null, stamped.submission_id], [true, 'sub-old']);
  // The owner read is unaffected by delivery: a delivered notice stays visible.
  assert.ok(store.notices('scope').some(note => note.text === expectText('rootDone')));

  // A legacy unlinked row is not a descendant and not a root outcome, so it keeps its old path end to end.
  const legacyTurn = 'turn-legacy';
  assert.deepEqual(store.claimNotices('scope', { turn: legacyTurn, beforeAdmission: true, limit: 1 }).map(note => note.seq),
    [seq.legacy]);
  assert.equal(store.stampNotices({ seqs: [seq.legacy], submissionId: 'sub-legacy', turnId: legacyTurn, turn: legacyTurn, now: T0 }), 1);
});

test('the descendant relation is bound to its scope, and the reads stay inside the scope they are asked for', () => {
  const { store, seq, tasks } = scenario();

  // A root outcome belongs to the scope that asked for it, and only that scope’s reads see it.
  assert.ok(store.notices('other').some(note => note.text === expectText('otherRoot')));
  assert.ok(!store.notices('scope').some(note => note.text === expectText('otherRoot')));
  assert.deepEqual(store.pendingNotices('other').map(note => note.seq), [],
    'the other scope’s only outcome is its Conversation’s, so its model selection is empty');
  assert.ok(!store.pendingNotices('scope').some(note => note.seq === seq.otherRoot));

  // The relation is `parent_session_id` resolved *in the same scope and owner*. A row moved out of its parent’s scope is
  // no longer a descendant there, so it keeps the legacy notice behaviour instead of being suppressed by a cross-scope
  // match - and it is gone from the scope it left.
  store.db.prepare("UPDATE task_ledger SET scope='other' WHERE id=?").run(tasks.scopedChild.taskId);
  store.db.prepare('UPDATE task_events SET scope=? WHERE task_id=?').run('other', tasks.scopedChild.taskId);

  assert.ok(!store.notices('scope').some(note => note.text === expectText('scopedChild')),
    'the row left the scope it was read in');
  assert.deepEqual(store.notices('other').map(note => note.text), [expectText('scopedChild'), expectText('otherRoot')]);
  assert.deepEqual(store.pendingNotices('other').map(note => note.seq), [seq.scopedChild],
    'resolved from another scope, its parent id is not this scope’s binding');

  // A child that *is* in its parent’s scope stays suppressed, so the case above is the scope boundary and not the kind.
  assert.ok(!store.notices('scope').some(note => note.text === expectText('childOutcome')));
  assert.ok(!store.pendingNotices('scope').some(note => note.seq === seq.childOutcome));

  // An event whose Task row vanished has no parent to resolve and no status to read, so it keeps the legacy notice
  // behaviour instead of disappearing from both reads.
  store.db.prepare('DELETE FROM task_ledger WHERE id=?').run(tasks.legacy.taskId);
  assert.ok(store.notices('scope').some(note => note.text === expectText('legacy')));
  assert.ok(store.pendingNotices('scope').some(note => note.seq === seq.legacy));
});

test('a root’s earlier Inbox turn survives the terminal outcome that follows it', () => {
  const f = fixture();
  const { store } = f;

  // The owner asked for a root, the root parked a question, and the owner stopped the Task while the question was still
  // open. Cancelling closes the item and writes the terminal outcome, so the row now holds both kinds.
  const root = f.root({ conversation: 48, title: 'root cancelled mid-question' });
  const questionSeq = f.park(root, 'question', 'Which profile?').seq;
  const outcomeNow = store.cancel(root.scope, root.taskId, T0).task.status;
  assert.equal(outcomeNow, 'cancelled');
  const outcomeSeq = f.outcomeSeq(root.taskId);
  assert.ok(outcomeSeq > questionSeq);

  // The outcome is the Conversation's (the steer) and is not a model notice; the question was never delivered and is not an
  // outcome, so the later terminal status must not swallow it.
  assert.deepEqual(store.dueConversationOutcomes(T0, 8).map(item => item.seq), [outcomeSeq]);
  assert.deepEqual(store.pendingNotices('scope').map(note => note.seq), [questionSeq]);
  assert.deepEqual(store.claimNotices('scope', { turn: 'turn-question', beforeAdmission: true }).map(note => note.seq),
    [questionSeq], 'the root’s own Inbox turn is still promptable');
  // Both stay in the owner's read: a root's outcome is its notice, and its question is the owner's turn.
  assert.deepEqual(store.notices('scope').map(note => note.kind), ['inbox', 'outcome']);
});

// The text each producer wrote, spelled once. Titles and prompts are the fixture’s, so the notice body is a ledger fact and
// not something the read invents.
function expectText(name) {
  switch (name) {
    case 'rootDone': return 'Task “root done” finished.';
    case 'rootDoneTwo': return 'Task “root done twice” finished.';
    case 'legacy': return 'Task “legacy root” finished.';
    case 'unaddressable': return 'Task “unaddressable root” finished.';
    case 'childOutcome': return 'Task “child outcome” finished.';
    case 'childBlocked': return 'Task “child blocked” is blocked: waiting on a lost workspace';
    case 'childQuestion': return 'Task “child question” is waiting for input: Which ledger should I use?';
    case 'childReport': return 'Task “child report” submitted a report for review: The draft is ready.';
    case 'childResponse': return 'Task “child question” received your answer and is queued to resume.';
    case 'scopedChild': return 'Task “scoped child” finished.';
    case 'rootQuestion': return 'Task “root question” is waiting for input: Which reviewer?';
    case 'rootBlocked': return 'Task “root blocked” is blocked: waiting on a profile';
    case 'rootResponse': return 'Task “root response” is waiting for input: Ship it?';
    case 'rootResponseAnswer': return 'Task “root response” received your answer and is queued to resume.';
    case 'otherRoot': return 'Task “other scope root” finished.';
    default: throw new Error(`no text for ${name}`);
  }
}
