import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { Harness, createRegistry, defineExtension } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { key } from '../src/relay-config.mjs';
import { conversationOutcomeEventId, openTaskStore } from '../src/task-store.mjs';
import { createTaskLoop } from '../src/task-loop.mjs';
import { TASK_UPDATE_KIND } from '../src/task-update.mjs';
import { Sessions, turnService } from '../src/worker.mjs';
import { createWorkerModels } from '../src/worker-runtime.mjs';

// The pod-local root-outcome pump (design §6): the scheduler reads the terminal roots the ledger still owes to a
// Conversation, admits each through the same `turnService().taskUpdate` a route would call, and records Pi's submission as
// the receipt. Everything here is this pod's own: a real Pi Durable harness, the real ledger and the real receiver, with no
// relay, no RPC, no token and no HTTP route. The executor is the only fake, because these tests are about the pump's order,
// bounds and failure isolation rather than about claiming work.
//
// The four things the tests exist to prove: the event reaches exactly the Conversation it came from; a receipt that does not
// name this event, this Conversation and a submission is deferred rather than accepted; one refused root does not starve the
// roots behind it; and a lost ledger acknowledgement is replayed under the same Pi event id, so the Conversation still holds
// exactly one update.

const T0 = 1_700_000_000_000;
const agent = 'agent';

const until = async (check, label, timeout = 10_000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(10);
  }
  assert.fail(`Timed out: ${label}`);
};

async function createFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-outcome-pump-'));
  const registry = createRegistry();
  const extension = defineExtension({ name: 'outcome-pump-fixture', tools: [] });
  registry.install(extension);
  const { models, model } = await createWorkerModels({
    mode: 'fixture', agentId: agent, relay: 'http://in-process.invalid',
  }, {});
  const harness = await Harness.open(await openNodeSqliteStorage(join(dir, 'pi.sqlite')), { registry, models }, context);
  harness.resume();
  const turns = turnService(harness, model, undefined, 'Outcome pump fixture instructions.',
    text => text, undefined, extension, extension, () => '');
  const store = openTaskStore(new DatabaseSync(join(dir, 'ledger.sqlite')));
  const clock = { now: T0 };
  t.after(async () => {
    store.db.close();
    await harness.close(context).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  // A private, task-enabled Conversation as the owner starts it: the only place a root Task's outcome may land. `plain`
  // skips the opt-in, so a root pointed at it is one Pi's receiver really refuses.
  const conversation = async (owner, { workSessions = true } = {}) => {
    const session = key('web-session', owner, agent);
    const turn = `turn-${owner}`;
    await turns.put(turn, { sessionId: session, text: 'fixture:hello', ...(workSessions && { workSessions: true }) });
    await until(async () => {
      const status = await turns.get(turn);
      return status.status !== 'pending' && status;
    }, `turn ${owner}`);
    const doc = await harness.snapshot(Sessions, session, context);
    assert.ok(doc?.conversationId, `the ${owner} conversation exists`);
    return { session, conversationId: doc.conversationId };
  };

  const entries = async conversationId =>
    (await (await harness.conversation(conversationId, context)).entries({ order: 'ascending' }, 500, undefined, context)).items;
  const updates = async conversationId => (await entries(conversationId)).filter(entry => entry.kind === TASK_UPDATE_KIND);
  const idle = async conversationId => (await harness.conversation(conversationId, context)).waitForIdle(context);

  // A root the owner asked for directly in a Conversation: terminal through the ledger's own settle, which is what leaves the
  // one `outcome` event the pump reads. Its scope is that Conversation's session key (the worker's `scopeOfOwner`) and its
  // parent session is the Conversation's Pi id, exactly as `create_task` records both.
  const root = ({ session, conversationId }, { title = 'root', summary = 'the root finished' } = {}) => {
    const created = store.create({
      owner: 'owner', agent, scope: session, originTurnId: 'turn-root', title, input: 'root input',
      finishRequired: false, parentSessionId: conversationId, key: `root-${title}-${Math.random()}`, now: clock.now,
    });
    const claimed = store.claim(clock.now);
    assert.equal(claimed.id, created.id, 'the fixture claims the root it just created');
    const submission = `sub-${created.id}`;
    assert.equal(store.recordAdmission({
      taskId: created.id, executionId: claimed.execution_id, submissionId: submission, now: clock.now,
    }), true);
    assert.equal(store.settle({
      taskId: created.id, executionId: claimed.execution_id, outcome: 'done', summary,
      key: `settle-${created.id}`, submissionId: submission, now: clock.now,
    }).status, 'done');
    const event = store.db.prepare("SELECT seq FROM task_events WHERE task_id=? AND kind='outcome'").get(created.id);
    assert.ok(Number.isSafeInteger(Number(event.seq)), 'a terminal root leaves one outcome event');
    return { taskId: created.id, seq: Number(event.seq) };
  };

  const receipt = seq => store.db.prepare('SELECT * FROM task_conversation_receipts WHERE seq=?').get(seq);
  const due = (now = clock.now, limit = 8) => store.dueConversationOutcomes(now, limit).map(item => item.seq);
  // The production receiver: the same call the worker's scheduler callback makes, with no transport of its own.
  const deliver = event => turns.taskUpdate({
    sessionId: event.sessionId, conversationId: event.conversationId, eventId: event.eventId, outcome: event.outcome,
  });
  const makeLoop = ({ paused = () => false, conversationOutcome = deliver, limit = 8 } = {}) => {
    const errors = [];
    const loop = createTaskLoop({
      store,
      // The executor never runs here: these tests never leave queued or admitted work behind, so only the pump and the
      // recovery passes are exercised, and the pump's own ordering is not shadowed by a dispatch.
      tasks: {
        abort: async () => ({ outcome: 'retry' }),
        dispatch: async () => ({ outcome: 'retry' }),
        reattach: async () => ({ outcome: 'retry' }),
        turnAdmission: () => undefined,
      },
      now: () => clock.now, intervalMs: 0, paused, limit,
      onError: error => { errors.push(error); },
      conversationOutcome,
    });
    return { loop, errors };
  };

  return { dir, harness, turns, store, clock, conversation, entries, updates, idle, root, receipt, due, deliver, makeLoop };
}

test('a root outcome is pumped to its own Conversation only, as a Task update with a recorded submission', async t => {
  const pod = await createFixture(t);
  const alpha = await pod.conversation('alpha');
  const beta = await pod.conversation('beta');
  const one = pod.root(alpha, { title: 'review alpha' });
  const two = pod.root(beta, { title: 'review beta' });
  const { loop, errors } = pod.makeLoop();

  const recorded = await loop.pumpConversationOutcomes();
  assert.deepEqual(errors, []);
  assert.deepEqual(recorded.map(item => [item.seq, item.accepted]), [[one.seq, true], [two.seq, true]]);
  await pod.idle(alpha.conversationId);
  await pod.idle(beta.conversationId);

  const updates = await pod.updates(alpha.conversationId);
  assert.equal(updates.length, 1, 'one root is one update');
  assert.equal(updates[0].data.eventId, conversationOutcomeEventId(one.seq));
  assert.equal(updates[0].data.taskId, one.taskId);
  assert.equal(updates[0].data.status, 'done');
  // The other Conversation was never addressed: routing is the ledger's `parent_session_id`, not a broadcast.
  const other = await pod.updates(beta.conversationId);
  assert.equal(other.length, 1);
  assert.equal(other[0].data.taskId, two.taskId);
  assert.deepEqual(pod.due(), [], 'an accepted receipt removes the event from the queue');
  assert.equal(pod.receipt(one.seq).submission_id, String(recorded[0].submissionId));
  assert.equal(pod.receipt(two.seq).submission_id, String(recorded[1].submissionId));
});

test('startup recovery offers a root that finished while the pod was down, before the first tick', async t => {
  const pod = await createFixture(t);
  const alpha = await pod.conversation('alpha');
  const first = pod.root(alpha, { title: 'finished before start' });
  const { loop, errors } = pod.makeLoop();

  // `start` is the worker's own ordering: re-abort, reconcile intents, reattach, promote waits, then offer root outcomes.
  await loop.start();
  await loop.idle();
  loop.stop();
  assert.deepEqual(errors, []);
  await pod.idle(alpha.conversationId);
  assert.deepEqual((await pod.updates(alpha.conversationId)).map(entry => entry.data.taskId), [first.taskId]);
  assert.deepEqual(pod.due(), []);
});

test('a corrupt or missing receipt is deferred, then the same event id replays one Pi input', async t => {
  const pod = await createFixture(t);
  const alpha = await pod.conversation('alpha');
  const beta = await pod.conversation('beta');
  const one = pod.root(alpha, { title: 'wrong receipt' });
  const two = pod.root(beta, { title: 'missing receipt' });

  // The reply names another event, and the second carries no submission at all. `deliver` really admits in both cases, so
  // the later pass is a genuine replay of an input Pi already holds.
  const delivered = [];
  const corrupt = async event => {
    const result = await pod.deliver(event);
    delivered.push(result);
    return event.seq === one.seq ? { ...result, eventId: conversationOutcomeEventId(999) } : { ...result, submissionId: undefined };
  };
  const { loop, errors } = pod.makeLoop({ conversationOutcome: corrupt });
  const deferred = await loop.pumpConversationOutcomes();
  assert.deepEqual(errors, []);
  assert.deepEqual(deferred.map(item => [item.seq, item.accepted, item.attempts]), [[one.seq, false, 1], [two.seq, false, 1]]);
  for (const { seq } of [one, two]) {
    assert.equal(pod.receipt(seq).submission_id, null, 'no submission means no receipt');
    assert.ok(pod.receipt(seq).next_at > T0, 'the deferral carries the store’s persisted local backoff');
  }
  assert.deepEqual(pod.due(), [], 'a deferred event is not offered again before its backoff');
  const later = Math.min(pod.receipt(one.seq).next_at, pod.receipt(two.seq).next_at);
  assert.deepEqual(pod.due(later), [one.seq, two.seq]);

  // The retry is the same event id, which is Pi's request id: the admission it already holds is returned, not placed twice.
  pod.clock.now = later;
  const retried = await pod.makeLoop().loop.pumpConversationOutcomes();
  assert.deepEqual(errors, []);
  assert.deepEqual(retried.map(item => [item.seq, item.accepted]), [[one.seq, true], [two.seq, true]]);
  await pod.idle(alpha.conversationId);
  await pod.idle(beta.conversationId);
  assert.equal((await pod.updates(alpha.conversationId)).length, 1, 'the corrupt reply placed no second update');
  assert.equal((await pod.updates(beta.conversationId)).length, 1);
  assert.equal(pod.receipt(one.seq).submission_id, String(delivered[0].submissionId));
  assert.equal(pod.receipt(two.seq).submission_id, String(delivered[1].submissionId));
  assert.deepEqual(pod.due(later), []);
});

test('one refused root is deferred without starving the roots behind it', async t => {
  const pod = await createFixture(t);
  // A root whose Conversation is real but never opted into Tasks: the receiver refuses it with 409, as a stale owner or a
  // lost session would. It is the oldest event, so it is the head the pump must not let hold the batch.
  const plain = await pod.conversation('plain', { workSessions: false });
  const alpha = await pod.conversation('alpha');
  const beta = await pod.conversation('beta');
  const refused = pod.root(plain, { title: 'refused root' });
  const one = pod.root(alpha, { title: 'first behind it' });
  const two = pod.root(beta, { title: 'second behind it' });
  const { loop, errors } = pod.makeLoop();

  const recorded = await loop.pumpConversationOutcomes();
  assert.equal(errors.length, 1, 'the refusal is that event’s error');
  assert.equal(errors[0].status, 409);
  assert.deepEqual(recorded.map(item => [item.seq, item.accepted]), [[refused.seq, false], [one.seq, true], [two.seq, true]]);
  assert.equal(pod.receipt(refused.seq).submission_id, null);
  assert.deepEqual(pod.due(), [], 'the deferred head is held back, not retried immediately');
  assert.deepEqual(pod.due(T0 + 60_000), [refused.seq], 'it stays owed behind its backoff');
  await pod.idle(alpha.conversationId);
  await pod.idle(beta.conversationId);
  assert.equal((await pod.updates(alpha.conversationId)).length, 1);
  assert.equal((await pod.updates(beta.conversationId)).length, 1);
  assert.equal((await pod.updates(plain.conversationId)).length, 0, 'nothing was admitted into the refusing room');
});

test('a lost ledger acknowledgement replays the same event id and leaves one Pi input', async t => {
  const pod = await createFixture(t);
  const alpha = await pod.conversation('alpha');
  const root = pod.root(alpha, { title: 'ack cut' });
  const admitted = [];
  const { loop, errors } = pod.makeLoop({
    conversationOutcome: async event => {
      const result = await pod.deliver(event);
      admitted.push(result);
      return result;
    },
  });

  // The admission committed in Pi and the process died before the receipt: the ledger write is the thing that is missing.
  const realRecord = pod.store.recordConversationOutcome;
  pod.store.recordConversationOutcome = () => { throw new Error('sqlite acknowledgement cut'); };
  assert.deepEqual(await loop.pumpConversationOutcomes(), []);
  assert.equal(errors.length, 1);
  pod.store.recordConversationOutcome = realRecord;
  assert.equal(pod.receipt(root.seq), undefined, 'a cut write left no receipt behind');
  assert.deepEqual(pod.due(), [root.seq], 'the event is still owed, under the same sequence');

  const replayed = await loop.pumpConversationOutcomes();
  assert.deepEqual(errors, [errors[0]]);
  assert.deepEqual(replayed.map(item => [item.seq, item.accepted]), [[root.seq, true]]);
  assert.equal(admitted.length, 2, 'the retry asked Pi again');
  assert.equal(admitted[1].submissionId, admitted[0].submissionId, 'the event id is the submission identity Pi dedups on');
  await pod.idle(alpha.conversationId);
  assert.equal((await pod.updates(alpha.conversationId)).length, 1, 'still exactly one update in the Conversation');
  assert.equal(pod.receipt(root.seq).submission_id, String(admitted[0].submissionId));
});

test('the pump is bounded and the roots past the bound stay due for the next pass', async t => {
  const pod = await createFixture(t);
  const alpha = await pod.conversation('alpha');
  const beta = await pod.conversation('beta');
  const gamma = await pod.conversation('gamma');
  const one = pod.root(alpha, { title: 'batch one' });
  const two = pod.root(beta, { title: 'batch two' });
  const three = pod.root(gamma, { title: 'batch three' });
  const { loop, errors } = pod.makeLoop({ limit: 2 });

  assert.deepEqual((await loop.pumpConversationOutcomes()).map(item => item.seq), [one.seq, two.seq]);
  assert.deepEqual(pod.due(), [three.seq], 'the unoffered root is still owed, not silently dropped');
  assert.equal(pod.receipt(three.seq), undefined);
  // A fresh pass is a fresh bounded read, so the next roots are offered without any per-event timer or polling.
  assert.deepEqual((await loop.pumpConversationOutcomes()).map(item => item.seq), [three.seq]);
  assert.deepEqual(pod.due(), []);
  assert.deepEqual(errors, []);
  await Promise.all([pod.idle(alpha.conversationId), pod.idle(beta.conversationId), pod.idle(gamma.conversationId)]);
  for (const [conversation, task] of [[alpha, one], [beta, two], [gamma, three]]) {
    assert.deepEqual((await pod.updates(conversation.conversationId)).map(entry => entry.data.taskId), [task.taskId]);
  }
});

test('a paused or stopped loop offers nothing and leaves the root owed', async t => {
  const pod = await createFixture(t);
  const alpha = await pod.conversation('alpha');
  const root = pod.root(alpha, { title: 'held while paused' });
  let paused = true;
  const { loop } = pod.makeLoop({ paused: () => paused });

  assert.deepEqual(await loop.pumpConversationOutcomes(), []);
  assert.deepEqual(pod.due(), [root.seq], 'a paused pump changes nothing');
  paused = false;
  loop.stop();
  assert.deepEqual(await loop.pumpConversationOutcomes(), []);
  assert.deepEqual(pod.due(), [root.seq], 'a stopping pump admits no input into a worker being replaced');
  assert.equal((await pod.updates(alpha.conversationId)).length, 0);
});
