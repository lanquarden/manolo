import assert from 'node:assert/strict';
import test from 'node:test';
import { createTaskPod } from '../fixtures/task-pod-harness.mjs';

// `cancel_task` at the tool surface, on the real orchestrator against the real ledger with only Pi faked. The ledger's own
// cancel path is covered in `task-flow.test.mjs`; what this file pins down is the answer the Conversation gets, because a
// cancellation that reads as success while the row still runs would be worse than a refusal:
//
//   1. A queued Task is cancelled, and the answer is the tombstone the reader acts on.
//   2. A repeated cancel answers the same tombstone and writes no second event - the retry is a receipt, not a second
//      cancellation of whatever now holds that id.
//   3. An id this scope does not hold is refused as unknown, with no row written.
//   4. A Task that ended some other way is refused as already terminal, which is not the cancellation path.
//   5. A cancelled Task refuses the execution updates that would otherwise advance it.

// A root Conversation turn the pod placed: the live input, the Pi submission it belongs to, and the turn record that says
// the turn opted into Tasks. This is what `parentTurn` resolves the tool's authority from.
function placeTurn(pod, { call = 'call' } = {}) {
  pod.docs.set('pi.live:conversation-root', { run: { inputs: ['input-1'] }, tools: [{ taskId: call }] });
  pod.pi.submissions.set('input-1', { id: 'input-1', conversationId: 'conversation-root', state: 'placed', content: 'cancel it' });
  pod.docs.set('manolo.turns:request', { conversationId: 'conversation-root', submissionId: 'input-1', workSessions: true });
  return { conversationId: 'conversation-root', taskId: call, commit: pod.harness.commit, now: () => pod.clock.now };
}

const tool = (pod, name) => pod.tasks.orchestrator.tools.find(entry => entry.name === name);

test('cancel_task answers a tombstone, repeats it, and refuses unknown and other-terminal Tasks', async t => {
  const pod = await createTaskPod(t);
  const api = placeTurn(pod);
  const cancel = tool(pod, 'cancel_task');
  const id = pod.createTask({ title: 'Cancel me', input: 'work that will not run' });
  assert.equal(pod.row(id).status, 'queued');

  const cancelled = JSON.parse((await cancel.execute({ id }, api, {})).output[0].text);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(pod.row(id).status, 'cancelled');
  const events = pod.events(id).length;

  // The id still exists and is already cancelled, so the repeat is the same tombstone and one event, not a second one.
  const repeat = await cancel.execute({ id }, api, {});
  assert.equal(repeat.isError, false);
  assert.equal(JSON.parse(repeat.output[0].text).status, 'cancelled');
  assert.equal(pod.events(id).length, events, 'a repeated cancel writes no second event');

  const rows = pod.store.list(pod.scope).length;
  const unknown = await cancel.execute({ id: 'f'.repeat(32) }, api, {});
  assert.equal(unknown.isError, true);
  assert.match(JSON.parse(unknown.output[0].text).error, /No such task/);
  assert.equal(pod.store.list(pod.scope).length, rows, 'an unknown id writes no row');

  // A Task that reached another terminal state is refused - "already terminal", not "cancelled". The row is put in that
  // state directly because reaching `done` means a whole admitted execution, which is not what this case is about.
  const done = pod.createTask({ title: 'Already done', input: 'finished work' });
  pod.store.db.prepare("UPDATE task_ledger SET status='done' WHERE id=?").run(done);
  const terminal = await cancel.execute({ id: done }, api, {});
  assert.equal(terminal.isError, true);
  assert.match(JSON.parse(terminal.output[0].text).error, /already terminal/);
  assert.equal(pod.row(done).status, 'done', 'a refusal changes nothing');

  // A cancelled Task takes no further execution update: the fence is the ledger's, not the tool's.
  assert.throws(
    () => pod.store.progress({ taskId: id, executionId: 'e'.repeat(32), note: 'late', key: 'late-1', submissionId: 'submission-1', now: pod.clock.now }),
    error => error.statusCode === 409,
  );
  assert.equal(pod.items(id).length, 0, 'a Task cancelled before it parked owes no Inbox item');
});
