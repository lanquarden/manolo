import assert from 'node:assert/strict';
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
import { PREVIEW_VERSION } from '../src/inbox-preview.mjs';

// The Inbox preview's pictures, through a real Pi harness, the pod's real Task tools and a real ledger, with only the model
// and the browser capture faked. The claims are about what travels where:
//
//   1. `preview_image` returns a *reference*: the tool result the model is handed, the settled transcript and the Task detail
//      carry an asset id and its dimensions, never image bytes, a data URL or a thumbnail.
//   2. The bytes stay beside the ledger and are read only through the owner-scoped, item-scoped route, one stage at a time.
//   3. A payload can only name a picture its own Task captured; another Task's asset refuses the call and opens no item.
//
// Everything is benign synthetic data: a real 4x3 flat-colour PNG from `fixtures/preview-assets.mjs`, and a fake capture
// that hands back those bytes. No screen, no production data, no exploit.

const durable = name => import(pathToFileURL(join(import.meta.dirname, `../node_modules/@earendil-works/pi-durable/dist/${name}`)));
const { BACKGROUND_CONTEXT: context } = await import(pathToFileURL(join(import.meta.dirname, '../node_modules/@earendil-works/chord/dist/context/index.js')));
const { Harness, createRegistry } = await durable('index.js');
const { MemoryStorage } = await durable('storage/memory.js');

const TASK_TOOLS = ['report_progress', 'post_inbox', 'finish', 'preview_image'];
const MARK = 'K7PREVIEWIMAGEMARKER';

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

// The pod: real tools, real ledger, one injected capture. `capture` is the pod's own browser standing in for itself; a test
// can make it fail or hand back something the gate refuses. `taskCfg` overrides the posture the tools are installed under,
// which is how the "no capture on a live pod" gate is proved without a live model.
async function openPod(t, { capture, taskCfg } = {}) {
  const runtime = await fixtureRuntime();
  const registry = createRegistry();
  const store = openTaskStore(new DatabaseSync(':memory:'));
  const captures = { taken: 0 };
  const tasks = installTasks(registry, {
    store, cfg: { ...runtime.cfg, ...taskCfg }, model: runtime.model, models: runtime.models, profiles: new Map(),
    redact: text => text, now: () => Date.now(),
    scopeOfTurn: () => ({ owner: 'owner', scope: 'scope' }), scopeOfOwner: owner => ({ owner, scope: 'scope' }),
    captureScreenshot: capture ?? (async () => {
      captures.taken += 1;
      return { mime: 'image/png', bytes: pngBytes(4, 3, [12, 34, 56]) };
    }),
  });
  const harness = await Harness.open(new MemoryStorage(), {
    models: runtime.models, registry,
    settings: () => ({ extensions: [], followUpMode: 'one-at-a-time', afterFailedRun: 'continue' }),
  }, context);
  tasks.attach(harness);
  harness.resume();
  t.after(async () => { await harness.close(context); store.db.close(); });
  return { store, tasks, harness, seen: runtime.seen, captures };
}

const callDirective = (name, args = {}) => `fixture-tool:${JSON.stringify({ name, args })}`;

// A Task whose assignment is written *before* it is dispatched, so a test can mint the captures the pod's own capture tool
// would have minted and then name them in the report the model would write. `prepare` is the fixture's stand-in for the
// model's own two calls (capture, then report); the Task's row is the assignment it runs.
async function startTask(pod, { title = 'pictures', input, prepare }) {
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

const pairPreview = (before, after, { alt = 'A flat blue panel' } = {}) => ({
  title: 'Billing panel',
  caption: 'One invoice listed, then two.',
  frames: [
    { label: 'Before', blocks: [{ kind: 'text', text: 'One invoice is listed.' }],
      images: { before: { asset: before, alt: `${alt} before` }, after: { asset: after, alt: `${alt} after` } } },
    { label: 'After', blocks: [{ kind: 'text', text: 'Two invoices are listed.' }] },
  ],
});

const terminal = (store, id) => until(() => {
  const task = store.get('scope', id);
  return ['done', 'failed', 'cancelled'].includes(task?.status) && task;
}, `terminal Task ${id}`);

const toolResultsFor = (seen, name) => seen.flat()
  .filter(message => message?.role === 'toolResult' && message.toolName === name)
  .map(message => ({ isError: Boolean(message.isError), text: (message.content ?? [])
    .filter(block => block.type === 'text').map(block => block.text).join('\n') }));

test('a capture reaches the report as an asset id, and its bytes never reach the model, the transcript or the read', async t => {
  const pod = await openPod(t);
  const { id, outcome } = await startTask(pod, { title: 'capture', input: callDirective('preview_image') });
  assert.equal(outcome, 'admitted');
  assert.equal((await terminal(pod.store, id)).status, 'done', 'the Task finishes after the capture');
  assert.equal(pod.captures.taken, 1);

  // What the model was handed: a reference and its dimensions, and nothing that is a picture.
  const [result] = toolResultsFor(pod.seen, 'preview_image');
  assert.ok(result && !result.isError, 'the capture succeeded');
  const asset = JSON.parse(result.text);
  assert.match(asset.asset, /^[0-9a-f]{32}$/);
  assert.deepEqual({ width: asset.width, height: asset.height }, { width: 4, height: 3 });
  assert.deepEqual(Object.keys(asset).sort(), ['asset', 'height', 'width'], 'the result carries no image content');
  assert.equal(/data:image|base64|iVBOR/.test(JSON.stringify(pod.seen)), false, 'no image bytes in any model context');
  // Nor is there an image block anywhere in the conversations, which is what a `browser_screenshot` would have added.
  const blocks = pod.seen.flat().flatMap(message => message.content ?? []);
  assert.equal(blocks.some(block => block?.type === 'image'), false);

  // The bytes are stored once, beside the ledger, and the Task's routine reads name no asset at all.
  const rows = pod.store.db.prepare('SELECT id, task_id, mime, width, height, bytes FROM task_preview_assets').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, asset.asset);
  assert.equal(rows[0].task_id, id);
  assert.equal(rows[0].mime, 'image/png');
  assert.equal(JSON.stringify(pod.store.get('scope', id)).includes(asset.asset), false);
  const history = await pod.tasks.detailedTranscript(id);
  const row = history.entries.flatMap(entry => entry.tools ?? []).find(tool => tool.name === 'preview_image');
  assert.ok(row, 'the capture call is in the settled transcript');
  assert.equal(JSON.stringify(history).includes('iVBOR'), false, 'no image bytes in the transcript');
});

test('a report with a labelled pair parks, reads its pictures per scope, and resumes with the answer', async t => {
  const pod = await openPod(t);
  const assets = {};
  const { id, outcome } = await startTask(pod, {
    title: 'report with a pair',
    prepare: taskId => {
      assets.before = pod.store.putPreviewAsset({ taskId, bytes: pngBytes(4, 3), mime: 'image/png' });
      assets.after = pod.store.putPreviewAsset({ taskId, bytes: pngBytes(3, 4, [200, 120, 40]), mime: 'image/png' });
      return callDirective('post_inbox', {
        kind: 'report', prompt: 'Review the pair.', preview: pairPreview(assets.before.assetId, assets.after.assetId),
      });
    },
  });
  assert.equal(outcome, 'admitted');

  const waiting = await until(() => {
    const detail = pod.store.get('scope', id);
    return detail.status === 'waiting' && detail.activeItem?.id && detail;
  }, 'the Task parked on its report');
  assert.equal(waiting.items.length, 1);
  // The card's reference counts the pairs; the payload names the ids; the bytes are their own scoped read.
  assert.deepEqual(waiting.activeItem.preview, { version: PREVIEW_VERSION, frames: 2, images: 1, title: 'Billing panel' });
  const payload = pod.store.inboxPreview('scope', id, waiting.activeItem.id);
  assert.equal(payload.frames[0].images.before.asset, assets.before.assetId);
  assert.equal(payload.frames[0].images.after.alt, 'A flat blue panel after');
  const read = pod.store.inboxPreviewAsset('scope', id, waiting.activeItem.id, assets.before.assetId);
  assert.equal(read.mime, 'image/png');
  assert.ok(read.data.equals(pngBytes(4, 3)), 'the exact bytes the capture produced');
  assert.equal(pod.store.inboxPreviewAsset('scope', id, waiting.activeItem.id, assets.after.assetId).height, 4);

  // Every mismatch is the same absence: another owner's scope, another Task, another item, an id this payload does not name.
  assert.equal(pod.store.inboxPreviewAsset('other-scope', id, waiting.activeItem.id, assets.before.assetId), undefined);
  assert.equal(pod.store.inboxPreviewAsset('scope', 'f'.repeat(32), waiting.activeItem.id, assets.before.assetId), undefined);
  assert.equal(pod.store.inboxPreviewAsset('scope', id, 'e'.repeat(32), assets.before.assetId), undefined);
  assert.equal(pod.store.inboxPreviewAsset('scope', id, waiting.activeItem.id, 'd'.repeat(32)), undefined);

  // The alt text is owner-visible text and is in the payload only: the routine read, the projection and the transcript do
  // not repeat it, so a check of an owner's Inbox list says nothing about what the pictures are.
  // (The Task's own input is not part of this claim: it is the assignment, which is where the fixture stands in for the
  // model's call. What an owner's routine reads carry is the card, the item and the settled rows.)
  assert.equal(JSON.stringify(waiting.activeItem).includes('flat blue panel'), false);
  assert.equal(JSON.stringify(waiting.items).includes('flat blue panel'), false);
  assert.equal(JSON.stringify(pod.store.openItems('scope')).includes('flat blue panel'), false);
  const rows = (await pod.tasks.detailedTranscript(id)).entries.flatMap(entry => entry.tools ?? [])
    .filter(tool => tool.name === 'post_inbox');
  assert.equal(rows.length, 1);
  assert.equal(JSON.stringify(rows).includes(assets.before.assetId), false, 'the payload argument is replaced by the note');
  assert.equal(JSON.stringify(rows).includes('flat blue panel'), false);

  pod.store.respond('scope', waiting.activeItem.id, 'The pair looks right.');
  const delivered = await until(async () => {
    const claimed = pod.store.claim(Date.now());
    const dispatched = claimed && await pod.tasks.dispatch(claimed);
    return dispatched?.outcome === 'delivered';
  }, 'the answer delivered to the parked call');
  assert.equal(delivered, true);
  const finished = await terminal(pod.store, id);
  assert.equal(finished.status, 'done');
  // The reviewed report still shows its pictures after the answer, exactly as it did before it.
  assert.ok(pod.store.inboxPreviewAsset('scope', id, waiting.activeItem.id, assets.after.assetId));
});

test('a payload that names another Task’s capture is refused, opens no item, and the Task continues', async t => {
  const pod = await openPod(t);
  // Another Task in the same scope captures a picture. Its id is not a secret the ledger hands around; the point is that
  // naming it from a different Task does not work.
  const other = pod.store.create({
    owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title: 'other', input: 'other work',
    finishRequired: true,
  });
  const theirs = pod.store.putPreviewAsset({ taskId: other.id, bytes: pngBytes(), mime: 'image/png' });
  // The other Task's row is not one this test runs: it is removed, which is also the state a capture of a Task that is gone
  // is in. Its asset is still there; only its owner is not.
  pod.store.db.prepare('DELETE FROM task_ledger WHERE id=?').run(other.id);
  const { id, outcome } = await startTask(pod, {
    title: 'foreign picture',
    input: callDirective('post_inbox', {
      kind: 'report', prompt: 'Review the pair.', preview: pairPreview(theirs.assetId, theirs.assetId),
    }),
  });
  assert.equal(outcome, 'admitted');
  assert.equal((await terminal(pod.store, id)).status, 'done');
  assert.equal(pod.store.get('scope', id).items.length, 0, 'a refused report opens no item');
  const [refused] = toolResultsFor(pod.seen, 'post_inbox');
  assert.equal(refused.isError, true);
  assert.match(refused.text, /not captured for this Task/);
  // The refusal names the rule, not the other Task's id.
  assert.equal(refused.text.includes(theirs.assetId), false);
});

test('a capture the gate refuses, or a browser that fails, stores nothing and tells the model why', async t => {
  const failing = await openPod(t, { capture: async () => { throw new Error('The agent browser is not running.'); } });
  const failed = await startTask(failing, { title: 'no browser', input: callDirective('preview_image') });
  assert.equal(failed.outcome, 'admitted');
  assert.equal((await terminal(failing.store, failed.id)).status, 'done');
  const [refusal] = toolResultsFor(failing.seen, 'preview_image');
  assert.equal(refusal.isError, true);
  assert.match(refusal.text, /The browser capture failed/);
  assert.equal(failing.store.db.prepare('SELECT COUNT(*) AS count FROM task_preview_assets').get().count, 0);

  // A capture that produced a document instead of a raster is refused by the same gate, before it is stored.
  const wrong = await openPod(t, { capture: async () => ({ mime: 'image/svg+xml', bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') }) });
  const refused = await startTask(wrong, { title: 'wrong format', input: callDirective('preview_image') });
  assert.equal(refused.outcome, 'admitted');
  assert.equal((await terminal(wrong.store, refused.id)).status, 'done');
  const [error] = toolResultsFor(wrong.seen, 'preview_image');
  assert.equal(error.isError, true);
  assert.match(error.text, /must be one of image\/png, image\/jpeg, image\/webp/);
  assert.equal(wrong.store.db.prepare('SELECT COUNT(*) AS count FROM task_preview_assets').get().count, 0);
});

test('a preview without pictures is unchanged, and an item written before this feature still reads', async t => {
  const pod = await openPod(t);
  const preview = { caption: 'Text only.', frames: [{ label: 'Before', blocks: [{ kind: 'text', text: 'One invoice is listed.' }] }] };
  const { id, outcome } = await startTask(pod, {
    title: 'text only', input: callDirective('post_inbox', { kind: 'report', prompt: 'Review the mockup.', preview }),
  });
  assert.equal(outcome, 'admitted');
  const waiting = await until(() => {
    const detail = pod.store.get('scope', id);
    return detail.status === 'waiting' && detail.activeItem?.id && detail;
  }, 'the Task parked on a text-only report');
  assert.deepEqual(waiting.activeItem.preview, { version: PREVIEW_VERSION, frames: 1 });
  assert.equal(waiting.activeItem.preview.images, undefined, 'no pair, no count');
  assert.deepEqual(pod.store.inboxPreview('scope', id, waiting.activeItem.id).frames[0].images, undefined);
});

// The second half of the capture gate, at the layer that installs the tool: a live pod never gets `preview_image`, even if
// the process hands it a capture function. A live sidecar is the agent's own signed-in browser, so "no capture" cannot
// depend on the caller remembering not to inject one - the tool installer decides it.
test('a live pod installs no capture tool even when a capture is injected', async t => {
  const pod = await openPod(t, {
    taskCfg: { mode: 'live' },
    capture: async () => ({ mime: 'image/png', bytes: pngBytes(4, 3) }),
  });
  const names = pod.tasks.worker.tools.map(tool => tool.name);
  assert.deepEqual(names.filter(name => name === 'preview_image'), [], `a live pod offers no capture (it offers ${names.join(', ')})`);
  // The rest of the Task surface is untouched: the report can still be posted, it simply cannot name a picture.
  for (const name of ['report_progress', 'post_inbox', 'finish']) assert.ok(names.includes(name), `${name} is still installed`);
  // And the fixture posture, which the comparison fixture runs under, is the one that has it.
  const fixturePod = await openPod(t);
  assert.ok(fixturePod.tasks.worker.tools.some(tool => tool.name === 'preview_image'), 'a fixture pod installs it');
});
