import assert from 'node:assert/strict';
import test from 'node:test';
import { createTaskPod } from '../fixtures/task-pod-harness.mjs';

// The Conversation reads and the worker's progress note at their tool surfaces, on the real `installTasks` and the real
// ledger with only Pi faked. Each title here is named in the shipped tool coverage table in `docs/tasks/tools.md`; the
// documentation check refuses a mapping that names a test this file does not declare.
const text = result => JSON.parse(result.output[0].text);
const tool = (pod, name) => pod.tasks.orchestrator.tools.find(entry => entry.name === name)
  ?? pod.tasks.worker.tools.find(entry => entry.name === name);

// A root Conversation turn the pod placed: this is what the read tools resolve their authority from.
function placeTurn(pod) {
  pod.docs.set('pi.live:conversation-root', { run: { inputs: ['input-1'] }, tools: [{ taskId: 'read-call' }] });
  pod.pi.submissions.set('input-1', { id: 'input-1', conversationId: 'conversation-root', state: 'placed', content: 'read the Tasks' });
  pod.docs.set('manolo.turns:request', { conversationId: 'conversation-root', submissionId: 'input-1', workSessions: true });
  return { conversationId: 'conversation-root', taskId: 'read-call', commit: pod.harness.commit, now: () => pod.clock.now };
}

test('list_tasks answers this scope newest first and filters by status and text', async t => {
  const pod = await createTaskPod(t);
  const api = placeTurn(pod);
  const list = tool(pod, 'list_tasks');
  const older = pod.createTask({ title: 'Older invoice work' });
  pod.clock.advance(1_000);
  const newer = pod.createTask({ title: 'Newer release check' });
  pod.store.db.prepare("UPDATE task_ledger SET status='done' WHERE id=?").run(older);

  assert.deepEqual(text(await list.execute({}, api, {})).tasks.map(task => task.id), [newer, older]);
  assert.deepEqual(text(await list.execute({ status: 'done' }, api, {})).tasks.map(task => task.id), [older]);
  assert.deepEqual(text(await list.execute({ text: 'release' }, api, {})).tasks.map(task => task.id), [newer]);
});

test('get_task reads one Task and refuses an id this conversation does not hold', async t => {
  const pod = await createTaskPod(t);
  const api = placeTurn(pod);
  const get = tool(pod, 'get_task');
  const id = pod.createTask({ title: 'Read me' });

  const read = text(await get.execute({ id }, api, {}));
  assert.deepEqual([read.id, read.title, read.status], [id, 'Read me', 'queued']);

  // A create that named a catalog revision sealed it, and the read reports it beside the resolved revision: two hashes,
  // both from the ledger. A row that recorded none reports its resolved revision alone rather than inferring a second.
  const resolved = 'b'.repeat(64);
  const requested = 'c'.repeat(64);
  const pinned = pod.createTask({ title: 'Pinned read',
    blueprint: { id: 'review', revision: resolved, catalogRevision: requested },
    blueprintSnapshot: { id: 'review', revision: resolved, catalogRevision: requested } });
  const pinnedRead = text(await get.execute({ id: pinned }, api, {}));
  assert.deepEqual(pinnedRead.blueprint, { id: 'review', revision: resolved, catalogRevision: requested });
  assert.notEqual(pinnedRead.blueprint.revision, pinnedRead.blueprint.catalogRevision);
  const plain = pod.createTask({ title: 'Plain read', blueprint: { id: 'review', revision: resolved } });
  const plainRead = text(await get.execute({ id: plain }, api, {}));
  assert.deepEqual(plainRead.blueprint, { id: 'review', revision: resolved });
  assert.equal(Object.hasOwn(plainRead.blueprint, 'catalogRevision'), false);

  const missing = await get.execute({ id: 'f'.repeat(32) }, api, {});
  assert.equal(missing.isError, true);
  assert.match(text(missing).error, /No such task/);
});

test("report_progress records one note for the Task's current execution", async t => {
  const pod = await createTaskPod(t);
  const taskId = pod.createTask({ title: 'Progress' });
  const claimed = pod.claim();
  assert.equal((await pod.dispatch(claimed)).outcome, 'admitted');
  const progress = tool(pod, 'report_progress');
  const api = { conversationId: pod.document(taskId).conversationId, commit: pod.harness.commit, now: () => pod.clock.now };

  const saved = await progress.execute({ note: 'read the ledger' }, api, {});
  assert.equal(saved.isError, false, JSON.stringify(saved));
  assert.deepEqual(pod.detail(taskId).progress.map(note => note.note), ['read the ledger']);
  await assert.rejects(() => progress.execute({ note: '  ' }, api, {}), /non-empty progress note/);
});
