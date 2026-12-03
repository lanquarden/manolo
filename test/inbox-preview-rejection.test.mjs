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
import { PREVIEW_VERSION } from '../src/inbox-preview.mjs';
import { REFUSED_PAYLOAD_DETAIL } from '../src/tool-transcript.mjs';

// A rejected `post_inbox` call, driven through a real Pi harness, the pod's real Task tools and a real ledger, with only the
// model faked. Two claims, both about a call that never opened an item:
//
//   1. The refusal is pre-execution. Pi validates a call's arguments against the tool's schema *before* `execute()` runs, and
//      its `invalid_arguments` message quotes the whole call - "Received arguments:" and then the arguments, preview
//      included - and that text is what the harness persists as the tool result's content and its structured diagnostic.
//      So the payload's own gate in `execute()` cannot be the thing that closes this: the tool refuses the call in
//      `prepareArguments` (the harness's supported pre-validation hook) with one fixed sentence, and nothing of the call is
//      recorded, carried to the model, or projected to the owner.
//   2. The valid path is unchanged: the same tool still parks, still opens exactly one item with the preview stored and
//      projected as a reference, and the owner's answer still wakes that same submission.
//
// Everything here is benign synthetic text - a phrase standing in for a caption and a marker that must not travel - so no
// exploit payload is built and no real transcript is read.

const durable = name => import(pathToFileURL(join(import.meta.dirname, `../node_modules/@earendil-works/pi-durable/dist/${name}`)));
const { BACKGROUND_CONTEXT: context } = await import(pathToFileURL(join(import.meta.dirname, '../node_modules/@earendil-works/chord/dist/context/index.js')));
const { Harness, createRegistry } = await durable('index.js');
const { MemoryStorage } = await durable('storage/memory.js');

const TASK_TOOLS = ['report_progress', 'post_inbox', 'finish'];
const MARK = 'K7REJECTEDPREVIEWMARKER';

const until = async (check, label) => {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(5);
  }
  assert.fail(`Timed out: ${label}`);
};

// The fixture provider the pod runs on, plus what each generation was handed: `seen` is the message list of every request,
// which is the conversation as the model - and therefore the persisted tool result - had it.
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

// Every tool result the model was handed for `post_inbox`, as it travelled in context: the persisted record's content.
const toolResultsFor = (seen, name) => seen.flat()
  .filter(message => message?.role === 'toolResult' && message.toolName === name)
  .map(message => ({ isError: Boolean(message.isError), text: (message.content ?? [])
    .filter(block => block.type === 'text').map(block => block.text).join('\n') }));

test('a real harness refuses an invalid preview call without recording, sending or projecting its arguments', async t => {
  const pod = await openPod(t);
  // A benign call whose preview is a sentence where the contract wants an object. Before the pre-validation hook this is the
  // call Pi refuses itself, quoting the sentence back in the persisted tool result and its diagnostic.
  const { id, outcome } = await startTask(pod, {
    title: 'refused preview',
    input: callDirective({ kind: 'question', prompt: 'Does this screen look right?', preview: `A static ${MARK} caption instead of frames.` }),
  });
  assert.equal(outcome, 'admitted');
  const settled = await terminal(pod.store, id);
  assert.equal(settled.status, 'done', 'the Task continues after the refused call instead of failing');

  // Nothing was opened, and the call was refused by the tool's own rule rather than by the schema: the fixed sentence names
  // the rule and nothing the caller wrote.
  const detail = pod.store.get('scope', id);
  assert.equal(detail.items.length, 0, 'a refused call opens no Inbox item');
  const [refusedResult] = toolResultsFor(pod.seen, 'post_inbox');
  assert.ok(refusedResult, 'the model was handed the refusal');
  assert.equal(refusedResult.isError, true);
  assert.match(refusedResult.text, /preview must be an object with frames\./);
  assert.equal(refusedResult.text.includes(MARK), false, 'the persisted tool result quotes none of the call');

  // And every later generation is handed a tool result that quotes nothing of the call: this is the persisted record the
  // settled transcript projects, asserted from the side the model reads. (The Task's own input is not part of this claim:
  // it is the assignment the owner approved, and it is where the fixture stands in for the model's call.)
  assert.equal(JSON.stringify(toolResultsFor(pod.seen, 'post_inbox')).includes(MARK), false);

  // The owner-facing settled projection: the call stays visible with its error state, and carries neither the refusal text
  // nor any diagnostics.
  const history = await pod.tasks.detailedTranscript(id);
  const row = history.entries.flatMap(entry => entry.tools ?? []).find(tool => tool.name === 'post_inbox');
  assert.ok(row, 'the refused call is still shown');
  assert.equal(row.status, 'error');
  assert.equal(row.output, REFUSED_PAYLOAD_DETAIL);
  assert.equal(row.diagnostics, undefined);
  assert.equal(JSON.stringify(history.entries.flatMap(entry => entry.tools ?? [])).includes(MARK), false);
});

test('a real harness still parks a valid preview call, stores it, and resumes the same submission with the answer', async t => {
  const pod = await openPod(t);
  const preview = {
    title: 'Billing panel',
    caption: 'One invoice listed, then two.',
    frames: [{ label: 'Before', blocks: [{ kind: 'text', text: 'One invoice is listed.' }] }],
  };
  const { id, outcome } = await startTask(pod, {
    title: 'valid preview',
    input: callDirective({ kind: 'report', prompt: 'Review the mockup.', preview }),
  });
  assert.equal(outcome, 'admitted');

  const waiting = await until(() => {
    const detail = pod.store.get('scope', id);
    return detail.status === 'waiting' && detail.activeItem?.id && detail;
  }, 'the Task parked on its Inbox item');
  assert.equal(waiting.items.length, 1);
  assert.equal(waiting.activeItem.prompt, 'Review the mockup.');
  // The routine read carries the reference, and the payload is the item's own scoped read.
  assert.deepEqual(waiting.activeItem.preview, { version: PREVIEW_VERSION, frames: 1, title: 'Billing panel' });
  assert.deepEqual(pod.store.inboxPreview('scope', id, waiting.activeItem.id), normalise(preview));
  assert.equal(pod.store.inboxPreview('other-scope', id, waiting.activeItem.id), undefined);

  pod.store.respond('scope', waiting.activeItem.id, 'Looks right.');
  // A resume delivers the recorded answer to the parked call of the same submission; the park marker is written just before
  // the answer arrives, so a delivery can be deferred by a tick and is retried rather than replaced.
  const delivered = await until(async () => {
    const claimed = pod.store.claim(Date.now());
    const dispatched = claimed && await pod.tasks.dispatch(claimed);
    return dispatched?.outcome === 'delivered';
  }, 'the answer delivered to the parked call');
  assert.equal(delivered, true);

  // The answer reached that submission: the woken call's own result carries it, and the Task finishes.
  const answered = await until(() => toolResultsFor(pod.seen, 'post_inbox')
    .find(result => !result.isError && result.text.includes('Looks right.')), 'the woken call’s result');
  assert.ok(answered);
  const finished = await terminal(pod.store, id);
  assert.equal(finished.status, 'done');
  // One item, and the preview is never repeated in the projection of the calls that carried it: the settled rows keep the
  // call, its prompt and the fixed note, not the frames. (The Task's own input is not part of this claim.)
  assert.equal(pod.store.get('scope', id).items.length, 1);
  const rows = (await pod.tasks.detailedTranscript(id)).entries.flatMap(entry => entry.tools ?? [])
    .filter(tool => tool.name === 'post_inbox');
  assert.equal(rows.length, 1, 'the parked call is projected once');
  assert.equal(JSON.stringify(rows).includes('One invoice is listed.'), false);
  assert.ok(rows[0].args.includes('Review the mockup.'), 'the call keeps its own prompt');
});

// The workspace-side normal form, so the assertion above compares what the pod stores rather than a hand-written copy.
const normalise = preview => ({
  title: preview.title, caption: preview.caption,
  frames: preview.frames.map((frame, index) => ({
    label: frame.label ?? `Frame ${index + 1}`,
    blocks: frame.blocks.map(block => ({ ...block })),
  })),
});
