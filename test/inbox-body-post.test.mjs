import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { pngBytes } from '../fixtures/preview-assets.mjs';
import { createWorkerModels } from '../src/worker-runtime.mjs';
import { installTasks } from '../src/task-tools.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { sealBlueprintSnapshot } from '../src/work-blueprints.mjs';
import { INBOX_BODY_VERSION } from '../src/inbox-body.mjs';
import { OMITTED_PAYLOAD_ARGUMENT } from '../src/tool-transcript.mjs';

// The Inbox item's Markdown body, through a real Pi harness, the pod's real Task tools and a real ledger. Only the model and
// the Task's workspace record are faked: the model makes the call, the tool reads the file the body names, and the ledger
// stores the snapshot.
//
// The claims:
//   1. `post_inbox` accepts `body`, reads `![Chart](./charts/latency.png)` from *this Task's* workspace with no attach call,
//      and the item answers its body and its picture under the owner- and item-scoped reads;
//   2. every routine projection - the Task row, the Task detail, the settled transcript - says only `hasBody`, and never
//      carries the prose, the source or the picture;
//   3. what was read is a snapshot: rewriting the file afterwards changes nothing, and the same execution still resumes with
//      the owner's answer;
//   4. a body that names something this pod will not read is refused, opens no item and stores no picture.
//
// Everything is benign synthetic data: a real 4x3 flat-colour PNG and one text file in a temporary directory.

const durable = name => import(pathToFileURL(join(import.meta.dirname, `../node_modules/@earendil-works/pi-durable/dist/${name}`)));
const { BACKGROUND_CONTEXT: context } = await import(pathToFileURL(join(import.meta.dirname, '../node_modules/@earendil-works/chord/dist/context/index.js')));
const { Harness, createRegistry } = await durable('index.js');
const { MemoryStorage } = await durable('storage/memory.js');

const TASK_TOOLS = ['report_progress', 'post_inbox', 'finish'];
const MARK = 'K7BODYPROSEMARKER';

const until = async (check, label) => {
  const deadline = Date.now() + 15_000;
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

// The pod: real tools, real ledger, and a fake Task workspace record. `workspaceRoot` is the pod's own authoritative lookup
// (`taskGit.workspaceRoot`), which the tool calls; here it answers one temporary directory, so the file the body names is read
// by the real reader with its real containment checks. The rest of the record is the same minimal shape the other Task
// fixtures use: a scratch workspace that is always considered present.
async function openPod(t, { workspaceRoot, redact = text => text } = {}) {
  const runtime = await fixtureRuntime();
  const registry = createRegistry();
  const store = openTaskStore(new DatabaseSync(':memory:'));
  const workspace = () => ({ kind: 'scratch', path: workspaceRoot?.() ?? '/tmp/task-workspace' });
  const tasks = installTasks(registry, {
    store, cfg: runtime.cfg, model: runtime.model, models: runtime.models, profiles: new Map(),
    redact, now: () => Date.now(),
    scopeOfTurn: () => ({ owner: 'owner', scope: 'scope' }), scopeOfOwner: owner => ({ owner, scope: 'scope' }),
    taskGit: workspaceRoot ? {
      workspaceRoot, prepareScratch: async () => workspace(), assertWorkspace: async () => workspace(),
      checkFinish: async () => ({ ok: true, commit: 'a'.repeat(40), base: 'b'.repeat(40) }), cleanup: async () => ({ removed: false }),
    } : undefined,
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

const callDirective = (name, args = {}) => `fixture-tool:${JSON.stringify({ name, args })}`;

async function startTask(pod, { title = 'body', input, prepare }) {
  const snapshot = sealBlueprintSnapshot({ id: 'general', role: 'task', description: 'probe', instructions: 'Probe.', tools: TASK_TOOLS, files: [] });
  const assignment = pod.store.create({
    owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title, input: prepare ? 'prepare' : input,
    blueprint: { id: snapshot.id, revision: snapshot.revision }, blueprintSnapshot: snapshot, finishRequired: true,
  });
  const next = prepare ? await prepare(assignment.id) : input;
  if (prepare) pod.store.db.prepare('UPDATE task_ledger SET input=? WHERE id=?').run(next, assignment.id);
  const claimed = pod.store.claim(Date.now());
  assert.equal(claimed.id, assignment.id);
  const dispatched = await pod.tasks.dispatch(claimed);
  return { id: assignment.id, outcome: dispatched.outcome, input: next };
}

const workspace = () => {
  const dir = mkdtempSync(join(tmpdir(), 'manolo-body-post-'));
  mkdirSync(join(dir, 'charts'), { recursive: true });
  return dir;
};

const terminal = (store, id) => until(() => {
  const task = store.get('scope', id);
  return ['done', 'failed', 'cancelled'].includes(task?.status) && task;
}, `terminal Task ${id}`);

const toolResultsFor = (seen, name) => seen.flat()
  .filter(message => message?.role === 'toolResult' && message.toolName === name)
  .map(message => ({ isError: Boolean(message.isError), text: (message.content ?? [])
    .filter(block => block.type === 'text').map(block => block.text).join('\n') }));

test('a body names a picture in the Task workspace, parks with a snapshot, and resumes in the same execution', async t => {
  const dir = workspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const chart = pngBytes(6, 4, [20, 90, 200]);
  const pod = await openPod(t, { workspaceRoot: () => dir });
  const markdown = `## Latency\n\n${MARK}: median fell to 120 ms.\n\n![Chart](./charts/latency.png)\n\n\`![example](./nope.png)\``;
  const { id, outcome } = await startTask(pod, {
    title: 'rich report',
    prepare: () => {
      writeFileSync(join(dir, 'charts', 'latency.png'), chart);
      return callDirective('post_inbox', { kind: 'report', prompt: 'Review the latency report.', body: markdown });
    },
  });
  assert.equal(outcome, 'admitted');

  const waiting = await until(() => {
    const detail = pod.store.get('scope', id);
    return detail.status === 'waiting' && detail.activeItem?.id && detail;
  }, 'the Task parked on its report');
  const itemId = waiting.activeItem.id;

  // The routine reads say the item has more to read, and carry none of it. (The Task's own `input` is not part of this
  // claim: it is the assignment, where this fixture stands in for the model's call, so a Task detail legitimately holds it.)
  assert.equal(waiting.activeItem.hasBody, true);
  for (const projection of [waiting.items, waiting.activeItem, pod.store.openItems('scope')]) {
    const text = JSON.stringify(projection);
    assert.equal(text.includes(MARK), false, 'no body prose in a routine read');
    assert.equal(text.includes('charts/latency.png'), false, 'no workspace path in a routine read');
  }

  // The body read is the stored Markdown and the ledger's own id for the picture it names.
  const body = pod.store.inboxBody('scope', id, itemId);
  assert.equal(body.version, INBOX_BODY_VERSION);
  assert.equal(body.markdown.includes(`${MARK}: median fell to 120 ms.`), true);
  assert.deepEqual(body.images.map(image => image.source), ['./charts/latency.png']);
  const assetId = body.images[0].asset;
  assert.match(assetId, /^[0-9a-f]{32}$/);
  const picture = pod.store.inboxPreviewAsset('scope', id, itemId, assetId);
  assert.equal(picture.mime, 'image/png');
  assert.ok(picture.data.equals(chart), 'the bytes the file held when the item was parked');
  // The legacy preview route's own contract is unchanged: this item has no mockup at all.
  assert.equal(pod.store.inboxPreview('scope', id, itemId), undefined);

  // The settled transcript keeps the call, replaces both payload arguments with the note, and repeats neither the prose nor
  // the path. The body is a read of its own, so a routine transcript is not the place to find it.
  const rows = (await pod.tasks.detailedTranscript(id)).entries.flatMap(entry => entry.tools ?? [])
    .filter(tool => tool.name === 'post_inbox');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].args.includes(OMITTED_PAYLOAD_ARGUMENT), true);
  assert.equal(rows[0].args.includes(MARK), false);
  assert.equal(rows[0].args.includes('charts/latency.png'), false);
  assert.equal(JSON.stringify(rows).includes(assetId), false);

  // Snapshot, not a link: the file is rewritten after the item exists, and the owner still reads what was posted.
  writeFileSync(join(dir, 'charts', 'latency.png'), pngBytes(3, 3, [200, 20, 20]));
  assert.ok(pod.store.inboxPreviewAsset('scope', id, itemId, assetId).data.equals(chart));

  // The answer reaches the same execution, whose call returns it, and the Task finishes normally.
  pod.store.respond('scope', itemId, 'The report looks right.');
  const delivered = await until(async () => {
    const claimed = pod.store.claim(Date.now());
    const dispatched = claimed && await pod.tasks.dispatch(claimed);
    return dispatched?.outcome === 'delivered';
  }, 'the answer delivered to the parked call');
  assert.equal(delivered, true);
  const finished = await terminal(pod.store, id);
  assert.equal(finished.status, 'done');
  const results = toolResultsFor(pod.seen, 'post_inbox');
  assert.equal(results.some(result => result.text.includes('The report looks right.')), true, 'the call returns the answer');
  // After the answer, the reviewed report still reads exactly as it did before it.
  assert.ok(pod.store.inboxPreviewAsset('scope', id, itemId, assetId).data.equals(chart));
  assert.equal(pod.store.inboxBody('scope', id, itemId).markdown, body.markdown);
});

test('a body naming something this pod will not read is refused, opens no item and stores no picture', async t => {
  const dir = workspace();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outside = mkdtempSync(join(tmpdir(), 'manolo-body-post-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(dir, 'notes.txt'), 'not a picture');
  writeFileSync(join(outside, 'secret.png'), pngBytes(4, 3));

  // A text file that is not a raster, then a path that tries to leave the workspace. Both are ordinary, benign refusals.
  const cases = [
    ['![x](./notes.txt)', /must be one of image\/png, image\/jpeg, image\/webp/],
    ['![x](../outside/secret.png)', /image|workspace/i],
  ];
  for (const [markdown, expected] of cases) {
    const pod = await openPod(t, { workspaceRoot: () => dir });
    const { id, outcome } = await startTask(pod, {
      title: 'refused body',
      input: callDirective('post_inbox', { kind: 'report', prompt: 'Review this.', body: markdown }),
    });
    assert.equal(outcome, 'admitted');
    assert.equal((await terminal(pod.store, id)).status, 'done', 'the Task continues after the refusal');
    assert.equal(pod.store.get('scope', id).items.length, 0, 'a refused body opens no item');
    assert.equal(pod.store.db.prepare('SELECT COUNT(*) AS count FROM task_preview_assets').get().count, 0);
    const [refusal] = toolResultsFor(pod.seen, 'post_inbox');
    assert.equal(refusal.isError, true);
    assert.match(refusal.text, expected);
    // The refusal names the rule and never the path the model wrote.
    assert.equal(refusal.text.includes('notes.txt'), false);
    assert.equal(refusal.text.includes('secret.png'), false);
  }

  // Without a proven Task workspace there is nothing to read, and the tool says so instead of opening an item.
  const bare = await openPod(t);
  const refused = await startTask(bare, {
    title: 'no workspace',
    input: callDirective('post_inbox', { kind: 'report', prompt: 'Review this.', body: '![x](./charts/latency.png)' }),
  });
  assert.equal(refused.outcome, 'admitted');
  assert.equal((await terminal(bare.store, refused.id)).status, 'done');
  assert.equal(bare.store.get('scope', refused.id).items.length, 0);
  assert.match(toolResultsFor(bare.seen, 'post_inbox')[0].text, /own workspace, which is not available/);
  // A body without pictures needs no workspace at all: it is prose, and it parks exactly like the prompt does.
  const prose = await startTask(bare, {
    title: 'prose only',
    input: callDirective('post_inbox', { kind: 'report', prompt: 'Review this.', body: '## Notes\n\nNo pictures here.' }),
  });
  const parked = await until(() => {
    const detail = bare.store.get('scope', prose.id);
    return detail.status === 'waiting' && detail.activeItem?.id && detail;
  }, 'a prose-only body parks');
  assert.equal(parked.activeItem.hasBody, true);
  assert.deepEqual(bare.store.inboxBody('scope', prose.id, parked.activeItem.id).images, []);
});
