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
import { INBOX_BODY_VERSION } from '../src/inbox-body.mjs';
import { REFUSED_PAYLOAD_DETAIL } from '../src/tool-transcript.mjs';

// Rejected `post_inbox` calls, driven through a real Pi harness, the pod's real Task tools and a real ledger, with only the
// model faked. Two claims, both about what the author contract is and is not:
//
//   1. The author contract is `{kind, title, body}` and nothing else. Pi validates a call's arguments against the tool's
//      schema *before* `execute()` runs, and its `invalid_arguments` message quotes the whole call - "Received arguments:"
//      and then the arguments. The tool refuses an unknown argument in `prepareArguments` (the harness's supported
//      pre-validation hook) with one fixed sentence, so neither a removed `preview` nor the old `prompt` is accepted and no
//      part of the call is persisted, carried to the model, or projected to the owner.
//   2. The valid path is unchanged: the same tool parks, opens exactly one item whose title is projected and whose body is
//      read through its own route, and the owner's answer still wakes that same submission.
//
// Everything here is benign synthetic text - a phrase standing in for a removed argument and a marker that must not travel.

const durable = name => import(pathToFileURL(join(import.meta.dirname, `../node_modules/@earendil-works/pi-durable/dist/${name}`)));
const { BACKGROUND_CONTEXT: context } = await import(pathToFileURL(join(import.meta.dirname, '../node_modules/@earendil-works/chord/dist/context/index.js')));
const { Harness, createRegistry } = await durable('index.js');
const { MemoryStorage } = await durable('storage/memory.js');

const TASK_TOOLS = ['report_progress', 'post_inbox', 'finish'];
const MARK = 'K7REJECTEDARGUMENTMARKER';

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

test('a real harness refuses a removed preview or prompt argument without recording, sending or projecting it', async t => {
  const pod = await openPod(t);
  // Two calls the old contract accepted: `preview`, a payload this build no longer has, and `prompt`, the field `title`
  // replaced. Each carries a benign marker, so "the call never travelled" is a fact about the text.
  const cases = [
    ['removed preview', { kind: 'question', title: 'Does this screen look right?', body: 'Screenshot attached.',
      preview: `A static ${MARK} caption instead of frames.` }, /unknown argument/],
    ['removed prompt', { kind: 'question', title: 'Which day?', body: 'Two options.', prompt: `Old ${MARK} question text.` },
      /unknown argument/],
  ];
  for (const [label, args, expected] of cases) {
    const { id, outcome } = await startTask(pod, { title: label, input: callDirective(args) });
    assert.equal(outcome, 'admitted');
    const settled = await terminal(pod.store, id);
    assert.equal(settled.status, 'done', `${label}: the Task continues after the refused call instead of failing`);

    // Nothing was opened, and the call was refused by the tool's own rule rather than by the provider-side schema: the
    // fixed sentence names the rule and nothing the caller wrote.
    assert.equal(pod.store.get('scope', id).items.length, 0, `${label}: a refused call opens no Inbox item`);
    const refusedResult = toolResultsFor(pod.seen, 'post_inbox').at(-1);
    assert.ok(refusedResult, `${label}: the model was handed the refusal`);
    assert.equal(refusedResult.isError, true);
    assert.match(refusedResult.text, expected, label);
    assert.equal(refusedResult.text.includes(MARK), false, `${label}: the persisted tool result quotes none of the call`);

    // The owner-facing settled projection: the call stays visible with its error state, and carries neither the refusal text
    // nor any diagnostics.
    const history = await pod.tasks.detailedTranscript(id);
    const row = history.entries.flatMap(entry => entry.tools ?? []).find(tool => tool.name === 'post_inbox');
    assert.ok(row, `${label}: the refused call is still shown`);
    assert.equal(row.status, 'error');
    assert.equal(row.output, REFUSED_PAYLOAD_DETAIL);
    assert.equal(row.diagnostics, undefined);
    assert.equal(JSON.stringify(history.entries.flatMap(entry => entry.tools ?? [])).includes(MARK), false);
  }
});

test('a real harness still parks a valid title and body call, stores it, and resumes the same submission with the answer', async t => {
  const pod = await openPod(t);
  const payload = '## Findings\n\nOne invoice is listed, then two.\n\n| Stage | Rows |\n| --- | --- |\n| Before | 1 |\n| After | 2 |';
  const { id, outcome } = await startTask(pod, {
    title: 'valid report',
    input: callDirective({ kind: 'report', title: 'Review the billing change.', body: payload }),
  });
  assert.equal(outcome, 'admitted');

  const waiting = await until(() => {
    const detail = pod.store.get('scope', id);
    return detail.status === 'waiting' && detail.activeItem?.id && detail;
  }, 'the Task parked on its Inbox item');
  assert.equal(waiting.items.length, 1);
  assert.equal(waiting.activeItem.title, 'Review the billing change.');
  assert.equal('prompt' in waiting.activeItem, false);
  assert.equal('hasBody' in waiting.activeItem, false);
  assert.equal(JSON.stringify(waiting.items).includes('Findings'), false, 'a routine detail carries no body');

  // The body is the item's own scoped read, and another owner's scope is the same absence.
  const stored = pod.store.inboxBody('scope', id, waiting.activeItem.id);
  assert.equal(stored.version, INBOX_BODY_VERSION);
  assert.equal(stored.markdown, payload);
  assert.equal(pod.store.inboxBody('other-scope', id, waiting.activeItem.id), undefined);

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
  // One item, and the body is never repeated in the projection of the call that carried it: the settled row keeps the call,
  // its title and the fixed note. (The Task's own input is not part of this claim.)
  assert.equal(pod.store.get('scope', id).items.length, 1);
  const rows = (await pod.tasks.detailedTranscript(id)).entries.flatMap(entry => entry.tools ?? [])
    .filter(tool => tool.name === 'post_inbox');
  assert.equal(rows.length, 1, 'the parked call is projected once');
  assert.equal(JSON.stringify(rows).includes('One invoice is listed'), false);
  assert.ok(rows[0].args.includes('Review the billing change.'), 'the call keeps its own title');
});
