import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createWorkerModels } from '../src/worker-runtime.mjs';
import { installTasks } from '../src/task-tools.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { sealBlueprintSnapshot } from '../src/work-blueprints.mjs';

// A replaced Inbox offer, resumed in a real Pi harness. `post_inbox` parks a call on a durable signal keyed by the item the
// child slept on; `supersedeOffer` then replaces that offer with a fresh immutable row. The two identities are different
// things - Pi knows only the item it slept on, the ledger's `resume_item_id` names the offer a decision resolves - and the
// only place they are translated is `deliverResume`. Signalling the replacement's id instead reaches no parked call at all,
// so this test is what says the translation runs: the fixture here is Pi's own durable signal store, not a fake.
//
// The rest of the sequence is the deployment's: the owner answers the current offer, the ledger queues the same execution,
// the resume delivers the answer, and the woken call finishes with the decision it was handed.

const durable = name => import(pathToFileURL(join(import.meta.dirname, `../node_modules/@earendil-works/pi-durable/dist/${name}`)));
const { BACKGROUND_CONTEXT: context } = await import(
  pathToFileURL(join(import.meta.dirname, '../node_modules/@earendil-works/chord/dist/context/index.js'))
);
const { Harness, createRegistry, defineDocFamily } = await durable('index.js');
const { MemoryStorage } = await durable('storage/memory.js');

const doc = kind => defineDocFamily({ kind, scope: 'session', version: 1, family: true, initial: () => ({}), checkpointWhen: () => true });
const TaskRun = doc('manolo.task-run');
const TaskExecution = doc('manolo.task-execution');

const TASK_TOOLS = ['report_progress', 'post_inbox', 'finish'];

const ORIGINAL_CHOICES = [
  { id: 'blue_green', label: 'Blue/green cutover now', recommended: true },
  { id: 'canary_10', label: 'Run a 10% canary first' },
];

const REPLACEMENT_CHOICES = [
  { id: 'wait_window', label: 'Wait for the next window' },
  { id: 'blue_green_now', label: 'Cut over in this window', recommended: true },
  { id: 'canary_10', label: 'Run a 10% canary first' },
];

const until = async (check, label, timeout = 20_000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(5);
  }
  assert.fail(`Timed out: ${label}`);
};

async function fixtureRuntime() {
  const cfg = { mode: 'fixture', agentId: 'agent', relay: 'http://in-process.invalid' };
  const { models, model } = await createWorkerModels(cfg, {});
  const seen = [];
  const fixture = models.getProvider('manolo-fixture');
  const streamSimple = fixture.streamSimple;
  models.setProvider({
    ...fixture,
    streamSimple: (...args) => {
      seen.push(structuredClone(args[1]?.messages ?? []));
      return streamSimple(...args);
    },
  });
  return { cfg, models, model, seen };
}

async function openPod(t) {
  const runtime = await fixtureRuntime();
  const registry = createRegistry();
  const store = openTaskStore(new DatabaseSync(':memory:'));
  const tasks = installTasks(registry, {
    store, cfg: runtime.cfg, model: runtime.model, models: runtime.models, profiles: new Map(),
    redact: text => text, now: () => Date.now(),
    scopeOfTurn: () => ({ owner: 'owner', scope: 'scope' }), scopeOfOwner: owner => ({ owner, scope: 'scope' }),
  });
  const harness = await Harness.open(new MemoryStorage(), {
    models: runtime.models, registry,
    settings: () => ({ extensions: [], followUpMode: 'one-at-a-time', afterFailedRun: 'continue' }),
  }, context);
  tasks.attach(harness);
  harness.resume();
  t.after(async () => { await harness.close(context); store.db.close(); });
  return { store, tasks, harness, seen: runtime.seen };
}

// The call the fixture model makes, as the pod's own child would write it in its input: one line, so the fixture provider
// finds it on its own line of the Task's framed prompt.
const callDirective = args => `fixture-tool:${JSON.stringify({ name: 'post_inbox', args })}`;

async function startTask(pod, { title, input }) {
  const snapshot = sealBlueprintSnapshot({ id: 'general', role: 'task', description: 'probe', instructions: 'Probe.', tools: TASK_TOOLS, files: [] });
  const assignment = pod.store.create({
    owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title, input,
    blueprint: { id: snapshot.id, revision: snapshot.revision }, blueprintSnapshot: snapshot, finishRequired: true,
  });
  const claimed = pod.store.claim(Date.now());
  assert.equal(claimed.id, assignment.id);
  const dispatched = await pod.tasks.dispatch(claimed);
  return { id: assignment.id, outcome: dispatched.outcome };
}

const terminal = (store, id) => until(() => {
  const task = store.get('scope', id);
  return ['done', 'failed', 'cancelled'].includes(task?.status) && task;
}, `terminal Task ${id}`);

// Every tool result the model was handed for `post_inbox`, as it travelled in context.
const toolResultsFor = (seen, name) => seen.flat()
  .filter(message => message?.role === 'toolResult' && message.toolName === name)
  .map(message => ({
    isError: Boolean(message.isError),
    text: (message.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n'),
  }));

test('a replaced offer resumes the Pi call parked on the offer it replaced', { timeout: 60_000 }, async t => {
  const pod = await openPod(t);
  const { id, outcome } = await startTask(pod, {
    title: 'offer replacement resume',
    input: `fixture:finish-echo\n${callDirective({
      kind: 'question', title: 'Which cutover window?', body: 'Pick one window for the cutover.', choices: ORIGINAL_CHOICES,
    })}`,
  });
  assert.equal(outcome, 'admitted');

  // The child parked: the ledger holds one open offer, and Pi's own run record names the item its call is sleeping on.
  const parked = await until(async () => {
    const detail = pod.store.get('scope', id);
    if (detail.status !== 'waiting' || !detail.activeItem?.id) return undefined;
    const execution = await pod.harness.snapshot(TaskExecution, id, context);
    const run = execution?.conversationId ? await pod.harness.snapshot(TaskRun, execution.conversationId, context) : undefined;
    return run?.itemId === detail.activeItem.id ? { detail, execution, run } : undefined;
  }, 'the child parked on its Inbox item');
  const original = parked.detail.activeItem;
  assert.equal(parked.detail.items.length, 1);
  assert.equal(parked.run.state, 'parked');
  assert.equal(parked.run.yielded !== undefined, true, 'the run names the tool task delivering to it');

  // Replace it. The replacement is a fresh row with a new immutable revision, and the wait it belongs to is the one the
  // child is sleeping on - inherited as its anchor, never written over the offer it replaced.
  const replacement = pod.store.supersedeOffer({
    scope: 'scope', taskId: id, itemId: original.id, kind: 'question',
    title: 'Which cutover window, now?', body: 'Pick one window from the current list.',
    choices: REPLACEMENT_CHOICES, executionId: parked.execution.executionId,
    submissionId: parked.execution.submissionId, now: Date.now(),
  });
  assert.notEqual(replacement.itemId, original.id, 'the replacement is a fresh row');
  assert.equal(replacement.supersededItemId, original.id);
  assert.notEqual(replacement.offerRevision, original.offerRevision);
  const originalRow = pod.store.inboxItem(original.id);
  assert.equal(originalRow.status, 'fenced');
  assert.equal(originalRow.superseded_by, replacement.itemId);
  assert.equal(originalRow.offer_revision, original.offerRevision, 'the replaced offer keeps the revision it was made with');
  assert.equal(pod.store.inboxItem(replacement.itemId).wait_item_id, original.id, 'the replacement inherits the parked wait');
  const queuedLedger = pod.store.task(id);
  assert.equal(queuedLedger.status, 'waiting');
  assert.equal(queuedLedger.execution_kind, 'resume');
  assert.equal(queuedLedger.resume_item_id, replacement.itemId, 'the ledger names the current offer');

  // The offer the child was shown is closed: an answer that names it is refused, revision or not.
  assert.throws(
    () => pod.store.respond('scope', original.id, 'Proceed', Date.now(), {
      choiceId: 'blue_green', offerRevision: original.offerRevision, actor: 'owner', actorKind: 'human',
    }),
    err => err.statusCode === 409 && err.code === 'offer_superseded',
  );
  assert.throws(
    () => pod.store.respond('scope', original.id, 'Proceed on the old plan', Date.now(), { actor: 'owner', actorKind: 'human' }),
    err => err.statusCode === 409 && err.code === 'offer_superseded',
  );

  // The owner answers the current offer.
  pod.store.respond('scope', replacement.itemId, 'Cut over in this window.', Date.now(), {
    choiceId: 'blue_green_now', offerRevision: replacement.offerRevision, actor: 'owner', actorKind: 'human',
  });

  // Deliver. The resume must signal the anchor Pi is sleeping on; the replacement's own id would reach no parked call.
  let claimedRow;
  const delivered = await until(async () => {
    claimedRow = claimedRow ?? pod.store.claim(Date.now());
    if (!claimedRow) return false;
    const dispatched = await pod.tasks.dispatch(claimedRow);
    return dispatched?.outcome === 'delivered';
  }, 'the answer delivered to the parked call');
  assert.equal(delivered, true);

  // The woken call is the one that parked, and the answer it read is the one the owner gave to the current offer.
  const answered = await until(() => toolResultsFor(pod.seen, 'post_inbox')
    .find(result => !result.isError && result.text.includes('blue_green_now')), 'the woken call’s result');
  assert.ok(answered);
  assert.equal(answered.text.includes(replacement.offerRevision), true, 'the decision carries the revision it answered');
  assert.match(answered.text, /"status":"answered"/);

  // The Task finished with the echoed decision, which is the same answer, read from the same signal.
  const finished = await terminal(pod.store, id);
  assert.equal(finished.status, 'done');

  // The delivery is receipted twice, both against the offer the ledger stood behind: the execution's own record (what a
  // replay of this delivery reads) and the item's `delivered_at`.
  const afterExecution = await pod.harness.snapshot(TaskExecution, id, context);
  assert.deepEqual(afterExecution.deliveredItems, [replacement.itemId]);
  assert.equal(pod.store.inboxItem(replacement.itemId).delivered_at !== null, true);
  assert.equal(pod.store.inboxItem(original.id).delivered_at, null, 'the replaced offer was never delivered');
  // And the child's own park marker still names the item it slept on: Pi is never rewritten to match the ledger.
  const afterRun = await pod.harness.snapshot(TaskRun, afterExecution.conversationId, context);
  assert.equal(afterRun.resumedItem, original.id);
  assert.equal(afterRun.itemId, undefined);

  // History: the replaced offer keeps the fence receipt it was given and the withdrawal-shaped record is untouched.
  const originalReceipts = pod.store.inboxReceipts(original.id);
  assert.deepEqual(originalReceipts.map(row => row.status), ['fenced']);
  assert.equal(originalReceipts[0].offer_revision, original.offerRevision);
  assert.equal(originalReceipts[0].response, null, 'a replacement is not a decision');
  const replacementReceipts = pod.store.inboxReceipts(replacement.itemId);
  assert.deepEqual(replacementReceipts.map(row => row.status), ['answered']);
  assert.equal(replacementReceipts[0].offer_revision, replacement.offerRevision);
  assert.equal(replacementReceipts[0].choice_id, 'blue_green_now');
  assert.equal(replacementReceipts[0].actor, 'owner');
  // One Task, two offers, one open item at the end and no third row invented by the delivery.
  assert.deepEqual(
    pod.store.db.prepare('SELECT id, status FROM task_inbox_items WHERE task_id=? ORDER BY rowid').all(id)
      .map(row => `${row.id}:${row.status}`),
    [`${original.id}:fenced`, `${replacement.itemId}:answered`],
  );
});
