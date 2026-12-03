import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { PREVIEW_VERSION, inboxPreviewSummary, normaliseInboxPreview } from '../src/inbox-preview.mjs';
import { openTaskStore } from '../src/task-store.mjs';

// The joint review example for the Inbox mockup preview: the Chat turn-stage comparison of pull request #44, written as
// four preview frames (`fixtures/inbox-preview/chat-turn-comparison.json`).
//
// This file is the bridge between two Tasks that must not be mixed: #44's standalone prototype is an interactive page of
// its own, and this preview is inert data drawn by the workspace. The example is a *translation* - the stage facts become
// blocks, and every string is text - so the claims to prove are (a) the example is admissible by the same gate as any
// other preview, (b) it contains nothing but data, (c) it really shows a transition in both designs with the ordinary
// text in its own block rather than fused with the tool status, and (d) that exact example travels the ledger's real
// park/read path. The rendered page is `test/next-workspace.test.mjs`, which draws this same file in the real preview UI.

const FIXTURE = new URL('../fixtures/inbox-preview/chat-turn-comparison.json', import.meta.url);

async function comparison() {
  const file = JSON.parse(await readFile(FIXTURE, 'utf8'));
  return { file, preview: normaliseInboxPreview(file.preview) };
}

// Every leaf of a preview is a string; that is what makes it drawable as text nodes. `walk` is here so the "nothing but
// data" claim can be checked on the file as it is stored, not on what a parser happened to keep.
function leaves(value, path = 'preview') {
  if (typeof value === 'string') return [{ path, value }];
  if (Array.isArray(value)) return value.flatMap((entry, index) => leaves(entry, `${path}[${index}]`));
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, entry]) => leaves(entry, `${path}.${key}`));
  }
  return [{ path, value }];
}

const frameOf = (preview, label) => {
  const frame = preview.frames.find(entry => entry.label.startsWith(label));
  assert.ok(frame, `the example needs a frame labelled “${label}”`);
  return frame;
};
const blocksOf = (frame, kind) => frame.blocks.filter(block => block.kind === kind);

test('the joint Chat-comparison example is an ordinary, admissible preview and nothing but data', async () => {
  const { file, preview } = await comparison();

  // Admissible by the one gate the pod uses, and it names where the stage facts came from so a reviewer can check the
  // translation against #44 without this branch importing anything of it. The reference is a review artefact, not a
  // dependency: nothing reads `fixtures/chat-turn-stages/` here.
  assert.equal(file.stageSource.pullRequest, 44);
  assert.match(file.stageSource.head, /^[0-9a-f]{40}$/);
  assert.equal(file.stageSource.fixture, 'fixtures/chat-turn-stages/stages.mjs');
  assert.deepEqual(file.stageSource.stages, ['running-thinking', 'tool-running', 'between-rounds']);

  // Four frames and the caps of the contract: small enough to be read at a glance, far inside the 12 KiB budget.
  assert.equal(preview.frames.length, 4);
  assert.ok(preview.frames.every(frame => frame.blocks.length > 0 && frame.blocks.length <= 12));
  assert.ok(Buffer.byteLength(JSON.stringify(preview), 'utf8') < 4 * 1024);
  assert.deepEqual(inboxPreviewSummary(preview),
    { version: PREVIEW_VERSION, frames: 4, title: 'Chat turn status · before and after' });

  // Nothing but data: no field that could be a URL, a style, a document or a handler (the gate refuses one anyway, so this
  // is the second half of the same claim), and no string that is markup or a reference to somewhere else.
  const keys = new Set();
  const walkKeys = value => {
    if (Array.isArray(value)) return value.forEach(walkKeys);
    if (value && typeof value === 'object') {
      for (const [key, entry] of Object.entries(value)) {
        keys.add(key);
        walkKeys(entry);
      }
    }
  };
  walkKeys(preview);
  assert.deepEqual([...keys].sort(), ['blocks', 'caption', 'frames', 'items', 'kind', 'label', 'text', 'title'].sort(),
    'a preview may only carry the block contract’s own fields');
  for (const { path, value } of leaves(preview)) {
    assert.equal(typeof value, 'string', `${path} must be text`);
    assert.doesNotMatch(value, /[<>]/, `${path} must not look like markup`);
    assert.doesNotMatch(value, /\b(?:https?|file|data):|\bsrc=|@import/i, `${path} must not name a resource`);
  }
  // The file's own provenance is plain words too: the example is reviewable without opening #44's page.
  assert.doesNotMatch(file.about, /[<>]/);
  assert.equal(Object.hasOwn(file, 'preview'), true);
});

test('the example shows one transition in each design, with the ordinary text separate from the tool status', async () => {
  const { preview } = await comparison();

  // --- The design as it is: one activity sentence that is mounted only while no tool is in the current round.
  const todayBeforeTools = frameOf(preview, 'Chat today · no tool yet');
  const todayWithTool = frameOf(preview, 'Chat today · one tool running');
  // The sentence is the whole of its status block, and the status is not part of the prose block.
  assert.deepEqual(blocksOf(todayBeforeTools, 'panel').map(block => [block.title, block.text]), [['Status', 'Running.']]);
  assert.equal(blocksOf(todayBeforeTools, 'text').length, 1);
  assert.equal(blocksOf(todayBeforeTools, 'text')[0].text.includes('Running.'), false,
    'the sentence is a status block, never part of the answer text');
  // The transition: a tool call is on screen and the sentence is gone, while the prose is untouched. That is the flicker
  // #44 captured, and the frames show it as one step, not as a description of one.
  assert.deepEqual(blocksOf(todayWithTool, 'panel').map(block => block.title), ['Status', 'shell · running']);
  assert.equal(blocksOf(todayWithTool, 'panel')[0].text.includes('Running.'), false);
  assert.equal(blocksOf(todayWithTool, 'text')[0].text, blocksOf(todayBeforeTools, 'text')[0].text,
    'the ordinary text must be identical on both sides of the transition');

  // --- The proposal: one stable status region whose phase changes in place, with the same prose beside it.
  const proposedWithTool = frameOf(preview, 'Proposed · one tool running');
  const proposedFinished = frameOf(preview, 'Proposed · the round finished');
  // The region is the first block of both frames: same place, changed phase - the transition is inside one region.
  assert.deepEqual(proposedWithTool.blocks[0], { kind: 'panel', title: 'Status', text: 'Using tools · 1 running' });
  assert.deepEqual(proposedFinished.blocks[0],
    { kind: 'panel', title: 'Status', text: 'Tool round finished · waiting for the model' });
  // The round's own results are a list beside the region, not folded into the status sentence or the prose.
  assert.deepEqual(blocksOf(proposedFinished, 'list').map(block => block.items),
    [['shell · ok · 5.2s', 'read · ok · 0.1s']]);
  assert.equal(blocksOf(proposedFinished, 'text').length, 2);

  // In every frame the status region is a panel titled "Status" and the ordinary text is a `text` block: the separation is
  // a property of the example, not a habit of reading one frame.
  for (const frame of preview.frames) {
    assert.equal(frame.blocks[0].kind, 'panel');
    assert.equal(frame.blocks[0].title, 'Status', `“${frame.label}” must open with its status region`);
    assert.ok(frame.blocks.some(block => block.kind === 'text'), `“${frame.label}” must keep its ordinary text`);
  }
});

test('the same example travels the ledger’s park and read path unchanged', async () => {
  const { preview } = await comparison();
  const store = openTaskStore(new DatabaseSync(':memory:'));
  try {
    const created = store.create({
      owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title: 'Chat comparison',
      input: 'Prepare the joint comparison', now: 1_700_000_000_000, key: 'create-1',
    });
    const claimed = store.claim(1_700_000_001_000);
    store.recordAdmission({ taskId: created.id, executionId: claimed.execution_id, submissionId: 'submission-1', now: 1_700_000_001_000 });
    const parked = store.park({
      taskId: created.id, executionId: claimed.execution_id, kind: 'report',
      prompt: 'Compare the four frames, then answer.', preview, key: 'park-1', submissionId: 'submission-1', now: 1_700_000_002_000,
    });

    // The list carries the reference and no blocks; the payload read returns exactly the example, normalised.
    const [listed] = store.openItems('scope');
    assert.equal(listed.id, parked.itemId);
    assert.deepEqual(listed.preview, { version: PREVIEW_VERSION, frames: 4, title: 'Chat turn status · before and after' });
    assert.equal(JSON.stringify(listed).includes('blocks'), false);
    assert.deepEqual(store.inboxPreview('scope', created.id, parked.itemId), preview);

    // A preview posted by a Task is still that Task's data: another scope reads nothing at all.
    assert.equal(store.inboxPreview('other-scope', created.id, parked.itemId), undefined);
  } finally {
    store.db.close();
  }
});
