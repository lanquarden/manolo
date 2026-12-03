import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createTaskPod } from '../fixtures/task-pod-harness.mjs';
import {
  MAX_PREVIEW_BYTES, MAX_PREVIEW_CAPTION, MAX_PREVIEW_FRAME_BLOCKS, MAX_PREVIEW_FRAMES, MAX_PREVIEW_TEXT,
  PREVIEW_VERSION, inboxPreviewSummary, normaliseInboxPreview, storedInboxPreview,
} from '../src/inbox-preview.mjs';
import { openTaskStore } from '../src/task-store.mjs';

// The Inbox mockup preview, proved without a browser: what the contract admits, what the ledger stores and projects, who
// may read the payload, and what a Task child's own park/resume does with it. The browser half - disclosure, keyboard,
// inert DOM and zero external requests - is `test/next-workspace.test.mjs`, because those are claims about a rendered page.

const T0 = 1_700_000_000_000;
const TASK = 'a'.repeat(32);

const mockup = (overrides = {}) => ({
  title: 'Billing panel',
  caption: 'Before and after the change.',
  frames: [
    { label: 'Before', blocks: [
      { kind: 'heading', text: 'Billing' },
      { kind: 'text', text: 'One invoice is listed.' },
      { kind: 'button', label: 'Save' },
    ] },
    { label: 'After', blocks: [
      { kind: 'panel', title: 'Saved', text: 'Two invoices are listed.' },
      { kind: 'list', items: ['March', 'April'] },
      { kind: 'divider' },
    ] },
  ],
  ...overrides,
});

// One running Task with an admitted submission, the state a park needs.
function fixture(store, { now = T0, scope = 'scope', title = 'Mockup', key = 'create-1' } = {}) {
  const task = store.create({ owner: 'owner', agent: 'agent', scope, originTurnId: 'turn', title, input: 'Do it', now, key });
  const claimed = store.claim(now);
  const executionId = claimed.execution_id;
  store.recordAdmission({ taskId: task.id, executionId, submissionId: `submission-${key}`, now });
  return { task, taskId: task.id, executionId, submissionId: `submission-${key}` };
}

test('a preview is a closed block set, cleaned and defaulted, and its reference carries no payload', () => {
  const preview = normaliseInboxPreview({
    title: 'Billing panel',
    caption: 'Before and after.',
    frames: [
      { label: 'Before', blocks: [{ kind: 'heading', text: 'Billing' }, { kind: 'divider' }] },
      // No label: the frame is named by its position, and nothing else about it is invented.
      { blocks: [{ kind: 'panel', text: '\u0007Tabbed\u202e text\u0007' }] },
    ],
  });
  assert.deepEqual(preview, {
    title: 'Billing panel',
    caption: 'Before and after.',
    frames: [
      { label: 'Before', blocks: [{ kind: 'heading', text: 'Billing' }, { kind: 'divider' }] },
      // Control characters and Bidi overrides are stripped, exactly as every other owner-visible string in the ledger is.
      { label: 'Frame 2', blocks: [{ kind: 'panel', text: 'Tabbed text' }] },
    ],
  });
  // The reference a list or a Task detail carries: a version, a frame count and an optional title. No blocks.
  assert.deepEqual(inboxPreviewSummary(preview), { version: PREVIEW_VERSION, frames: 2, title: 'Billing panel' });
  assert.equal(inboxPreviewSummary(undefined), undefined);

  // A minimum preview: one frame, one block, and nothing to name it.
  assert.deepEqual(normaliseInboxPreview({ frames: [{ blocks: [{ kind: 'text', text: 'Hello.' }] }] }), {
    frames: [{ label: 'Frame 1', blocks: [{ kind: 'text', text: 'Hello.' }] }],
  });

  // Newlines survive: a mockup's paragraph may have them, and the renderer preserves them as text.
  assert.equal(normaliseInboxPreview({ frames: [{ blocks: [{ kind: 'text', text: 'Line one.\nLine two.' }] }] })
    .frames[0].blocks[0].text, 'Line one.\nLine two.');
});

test('a preview that breaks the contract is refused, never trimmed, and the refusal names the rule', () => {
  const refusals = [
    ['not an object', 'five', /must be an object/],
    ['a frame list that is not a list', { frames: 'one' }, /frames must be a non-empty array/],
    ['no frames at all', { frames: [] }, /frames must be a non-empty array/],
    [`more than ${MAX_PREVIEW_FRAMES} frames`, { frames: Array.from({ length: MAX_PREVIEW_FRAMES + 1 }, () => ({ blocks: [{ kind: 'text', text: 'x' }] })) }, /frames or fewer/],
    ['no blocks anywhere', { frames: [{ blocks: [] }] }, /at least one block/],
    ['an unknown top-level field', { frames: [{ blocks: [{ kind: 'text', text: 'x' }] }], html: '<b>x</b>' }, /unknown field “html”/],
    ['an unknown frame field', { frames: [{ blocks: [{ kind: 'text', text: 'x' }], style: 'x' }, ] }, /unknown field “style”/],
    ['an unknown block kind', { frames: [{ blocks: [{ kind: 'html', text: '<img src=x>' }] }] }, /kind must be one of/],
    // The fields that would be a URL, a document or a script are not in the set at all, and saying so is the refusal.
    ['a link block', { frames: [{ blocks: [{ kind: 'text', text: 'x', href: 'https://example.invalid' }] }] }, /unknown field “href”/],
    ['an image field', { frames: [{ blocks: [{ kind: 'panel', text: 'x', src: '/etc/passwd' }] }] }, /unknown field “src”/],
    ['a style field', { frames: [{ blocks: [{ kind: 'button', label: 'Go', style: 'color:red' }] }] }, /unknown field “style”/],
    ['a missing required field', { frames: [{ blocks: [{ kind: 'heading' }] }] }, /needs a “text”/],
    ['text that is not text', { frames: [{ blocks: [{ kind: 'text', text: 5 }] }] }, /must be text/],
    ['empty text', { frames: [{ blocks: [{ kind: 'text', text: '   ' }] }] }, /must not be empty/],
    ['over-long text', { frames: [{ blocks: [{ kind: 'text', text: 'x'.repeat(MAX_PREVIEW_TEXT + 1) }] }] }, /characters or fewer/],
    ['over-long caption', { caption: 'x'.repeat(MAX_PREVIEW_CAPTION + 1), frames: [{ blocks: [{ kind: 'text', text: 'x' }] }] }, /caption must be/],
    ['a list with no items', { frames: [{ blocks: [{ kind: 'list', items: [] }] }] }, /non-empty array/],
    ['a list of non-text', { frames: [{ blocks: [{ kind: 'list', items: ['one', 2] }] }] }, /items\[1\] must be text/],
    [`more than ${MAX_PREVIEW_FRAME_BLOCKS} blocks in one frame`,
      { frames: [{ blocks: Array.from({ length: MAX_PREVIEW_FRAME_BLOCKS + 1 }, () => ({ kind: 'divider' })) }] }, /blocks; the limit is/],
  ];
  for (const [label, value, expected] of refusals) {
    assert.throws(() => normaliseInboxPreview(value), expected, label);
  }

  // Within every per-string, per-frame and per-preview block cap, the wire budget is still the binding limit: 24 blocks of
  // 400 two-byte characters fit the block rules and are refused for their bytes, so one item cannot carry a document
  // through the Inbox.
  const heavy = {
    frames: Array.from({ length: MAX_PREVIEW_FRAMES }, () => ({
      blocks: Array.from({ length: MAX_PREVIEW_FRAME_BLOCKS / 2 }, () => ({ kind: 'text', text: 'é'.repeat(MAX_PREVIEW_TEXT) })),
    })),
  };
  assert.throws(() => normaliseInboxPreview(heavy), /bytes; the limit is/);

  // A stored value is only a preview while it still passes the same gate: a truncated write, a hand-edited row or a value
  // from a build that never existed reads as "no preview" instead of as something the browser must defend against.
  assert.equal(storedInboxPreview(null), undefined);
  assert.equal(storedInboxPreview(''), undefined);
  assert.equal(storedInboxPreview('{not json'), undefined);
  assert.equal(storedInboxPreview(JSON.stringify({ frames: [{ blocks: [{ kind: 'script', text: 'x' }] }] })), undefined);
  assert.equal(storedInboxPreview('{"frames":[]}'), undefined);
  assert.deepEqual(storedInboxPreview(JSON.stringify({ frames: [{ blocks: [{ kind: 'text', text: 'x' }] }] })),
    { frames: [{ label: 'Frame 1', blocks: [{ kind: 'text', text: 'x' }] }] });
});

test('the ledger stores a preview, projects only its reference, and reads the payload per scope and Task', () => {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  try {
    const { taskId, executionId } = fixture(store);
    const parked = store.park({
      taskId, executionId, kind: 'report', prompt: 'Compare these two frames.', preview: mockup(),
      key: 'park-1', submissionId: `submission-create-1`, now: T0 + 1_000,
    });
    const itemId = parked.itemId;

    // The Inbox list carries the prompt, the task title and the reference - and no blocks.
    const [listed] = store.openItems('scope');
    assert.equal(listed.id, itemId);
    assert.equal(listed.prompt, 'Compare these two frames.');
    assert.deepEqual(listed.preview, { version: PREVIEW_VERSION, frames: 2, title: 'Billing panel' });
    assert.equal(JSON.stringify(listed).includes('blocks'), false, 'a routine Inbox read must not carry the payload');
    assert.equal(store.openItems('other-scope').length, 0, 'the list is owner-scoped');

    // A Task detail lists every item with the same reference.
    const detail = store.get('scope', taskId);
    assert.deepEqual(detail.items[0].preview, { version: PREVIEW_VERSION, frames: 2, title: 'Billing panel' });
    assert.deepEqual(detail.activeItem.preview, detail.items[0].preview);

    // The payload is its own read, by the owner's own pair (task, item).
    const preview = store.inboxPreview('scope', taskId, itemId);
    assert.equal(preview.frames.length, 2);
    assert.deepEqual(preview.frames.map(frame => frame.label), ['Before', 'After']);
    assert.equal(preview.frames[0].blocks[2].label, 'Save');

    // No cross-owner and no cross-Task read: the scope, the Task and the item must all name the same row. Every miss is the
    // same `undefined`, so a caller cannot tell "not yours" from "not there".
    assert.equal(store.inboxPreview('other-scope', taskId, itemId), undefined);
    assert.equal(store.inboxPreview('scope', TASK, itemId), undefined);
    assert.equal(store.inboxPreview('scope', taskId, 'b'.repeat(32)), undefined);
    // A pair from two different Tasks of the same owner is not a pair either.
    const second = fixture(store, { now: T0 + 2_000, title: 'Second', key: 'create-2' });
    assert.equal(store.inboxPreview('scope', second.taskId, itemId), undefined);
    // A string the ledger never wrote is not an id.
    assert.equal(store.inboxPreview('scope', taskId, '../billing'), undefined);
    assert.equal(store.inboxPreview('scope', taskId, undefined), undefined);

    // The preview survives the item being answered, because the Task detail still shows the item the owner reviewed.
    store.respond('scope', itemId, 'The after frame is better.', T0 + 3_000);
    assert.equal(store.openItems('scope').length, 0);
    assert.deepEqual(store.inboxPreview('scope', taskId, itemId)?.frames[1].blocks[1].items, ['March', 'April']);
    assert.deepEqual(store.get('scope', taskId).items[0].preview, { version: PREVIEW_VERSION, frames: 2, title: 'Billing panel' });
  } finally {
    store.db.close();
  }
});

test('a park without a preview, with a refused preview, or from an older ledger keeps the plain item', () => {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  try {
    const { taskId, executionId } = fixture(store);
    // No preview: the item is exactly what it was before this feature existed.
    const plain = store.park({ taskId, executionId, kind: 'question', prompt: 'Which day?', key: 'park-plain', submissionId: 'submission-create-1', now: T0 + 1_000 });
    assert.equal('preview' in store.openItems('scope')[0], false, 'an item without a preview carries no field for one');
    assert.equal(store.inboxPreview('scope', taskId, plain.itemId), undefined);
    assert.equal(store.get('scope', taskId).items[0].prompt, 'Which day?');
    store.respond('scope', plain.itemId, 'Tuesday', T0 + 2_000);

    // An invalid preview refuses the park itself: no row, no waiting Task, and the prompt is never stored without it.
    const resumed = store.claim(T0 + 3_000);
    assert.equal(resumed.id, taskId);
    store.recordAdmission({ taskId, executionId, submissionId: 'submission-resume', itemId: plain.itemId, now: T0 + 3_000 });
    assert.throws(() => store.park({
      taskId, executionId, kind: 'report', prompt: 'Works?', preview: { frames: [{ blocks: [{ kind: 'link', href: 'https://x' }] }] },
      key: 'park-bad', submissionId: 'submission-resume', now: T0 + 4_000,
    }), { statusCode: 400 });
    assert.equal(store.openItems('scope').length, 0);
    assert.equal(store.get('scope', taskId).status, 'running', 'the Task keeps running: no item was opened');
  } finally {
    store.db.close();
  }
});

test('a ledger written before previews gains the column in place and reads its items as plain text', () => {
  const db = new DatabaseSync(':memory:');
  // The item table the previous slice wrote: no `preview` column at all. The ledger table is created by the store itself,
  // so this is exactly the upgrade a deployed pod performs on a database that already holds Inbox items.
  db.exec(`
    CREATE TABLE task_inbox_items (
      id TEXT PRIMARY KEY NOT NULL, task_id TEXT NOT NULL, kind TEXT NOT NULL, prompt TEXT NOT NULL,
      status TEXT NOT NULL, response TEXT, responded_at TEXT, delivered_at TEXT, created_at TEXT NOT NULL
    );
  `);

  const store = openTaskStore(db);
  try {
    const columns = db.prepare('PRAGMA table_info(task_inbox_items)').all().map(column => column.name);
    assert.ok(columns.includes('preview'), 'the migration adds the column in place');
    const taskId = 'c'.repeat(32);
    const itemId = 'd'.repeat(32);
    db.prepare(`INSERT INTO task_ledger(id,owner,agent,scope,origin_turn_id,title,input,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(taskId, 'owner', 'agent', 'scope', 'turn', 'Older task', 'Do it', 'waiting',
      new Date(T0).toISOString(), new Date(T0).toISOString());
    // An item written by that build, through a statement that could not name the column.
    db.prepare(`INSERT INTO task_inbox_items(id,task_id,kind,prompt,status,created_at) VALUES(?,?,?,?, 'open', ?)`)
      .run(itemId, taskId, 'question', 'Which day?', new Date(T0 + 1_000).toISOString());

    // The older item is an ordinary item: its prompt, no preview, and the same 404 the route answers for one.
    assert.deepEqual(store.openItems('scope').map(item => [item.prompt, 'preview' in item]),
      [['Which day?', false]]);
    assert.equal(store.inboxPreview('scope', taskId, itemId), undefined);

    // And a row whose stored value no longer passes the gate is the same: no preview, plain text, no error on any read.
    db.prepare('UPDATE task_inbox_items SET preview=?').run('{"frames":[{"blocks":[{"kind":"iframe","src":"https://x"}]}]}');
    assert.equal('preview' in store.openItems('scope')[0], false);
    assert.equal(store.inboxPreview('scope', taskId, itemId), undefined);
    assert.equal(store.get('scope', taskId).items[0].prompt, 'Which day?');
  } finally {
    store.db.close();
  }
});

test('a Task child parks with a preview, the owner answers, and the same execution resumes with the response', async t => {
  const pod = await createTaskPod(t);
  const taskId = pod.createTask({ title: 'Mockup report' });
  const claimed = pod.claim();
  await pod.dispatch(claimed);
  const executionId = claimed.execution_id;
  const conversationId = pod.document(taskId).conversationId;

  // The parked call's own durable signal, faked at the tool boundary: a first call has no answer, and a replay after the
  // wake reads the one the owner gave.
  const signals = new Map();
  const api = {
    taskId, conversationId, now: () => pod.clock.now, commit: pod.harness.commit,
    readSignal: async (definition, key) => signals.has(key) ? { kind: 'delivered', value: signals.get(key) } : undefined,
  };
  const postInbox = pod.tasks.worker.tools.find(tool => tool.name === 'post_inbox');

  const parked = await postInbox.execute({ kind: 'report', prompt: 'Compare the two frames.', preview: mockup() }, api, {});
  assert.equal(parked.kind, 'sleep', JSON.stringify(parked));
  const itemId = parked.checkpoint.itemId;
  assert.equal(pod.store.get(pod.scope, taskId).status, 'waiting');
  assert.deepEqual(pod.store.openItems(pod.scope).map(item => [item.id, item.preview]),
    [[itemId, { version: PREVIEW_VERSION, frames: 2, title: 'Billing panel' }]]);
  assert.deepEqual(pod.store.inboxPreview(pod.scope, taskId, itemId).frames.map(frame => frame.label), ['Before', 'After']);

  // The owner's answer closes the item and queues the same Task for the same execution; the response is delivered to the
  // parked call by execution ID, and the preview is still readable while the Task is waiting and after it resumes.
  assert.deepEqual(pod.store.respond(pod.scope, itemId, 'The after frame is better.', pod.clock.now + 1_000),
    { itemId, taskId, status: 'answered', taskStatus: 'queued' });
  assert.equal(pod.store.inboxPreview(pod.scope, taskId, itemId).frames.length, 2);
  const resumed = pod.store.claim(pod.clock.now + 2_000);
  assert.deepEqual([resumed.id, resumed.execution_id, resumed.execution_kind], [taskId, executionId, 'resume']);
  assert.equal(pod.store.recordAdmission({
    taskId, executionId, submissionId: 'submission-resume', itemId, now: pod.clock.now + 2_000,
  }), true);

  // The replay the tool performs after the wake reads the recorded answer; nothing is asked twice and no second item is
  // opened.
  signals.set(itemId, { status: 'answered', response: 'The after frame is better.' });
  const answered = await postInbox.execute({ kind: 'report', prompt: 'Compare the two frames.', preview: mockup() }, api, {});
  assert.equal(answered.output[0].text.includes('The after frame is better.'), true, JSON.stringify(answered));
  assert.equal(pod.items(taskId).length, 1, 'a replay after the wake opens no second item');
  assert.equal(pod.store.meta(taskId).status, 'running');

  // A second Task parks a plain question: the same durable path, and no preview anywhere in it.
  const plainTask = pod.createTask({ title: 'Plain question' });
  const plainClaimed = pod.claim();
  await pod.dispatch(plainClaimed);
  const plainApi = {
    taskId: plainTask, conversationId: pod.document(plainTask).conversationId, now: () => pod.clock.now,
    commit: pod.harness.commit, readSignal: async () => undefined,
  };
  const plain = await postInbox.execute({ kind: 'question', prompt: 'Which day?' }, plainApi, {});
  assert.equal(plain.kind, 'sleep');
  assert.deepEqual(pod.store.openItems(pod.scope).map(item => [item.prompt, 'preview' in item]), [['Which day?', false]]);
  assert.equal(pod.store.inboxPreview(pod.scope, plainTask, plain.checkpoint.itemId), undefined);

  // A preview the contract refuses is a tool error and opens nothing: the Task keeps running and can post a smaller one.
  const refused = await postInbox.execute({
    kind: 'report', prompt: 'Compare.', preview: { frames: [{ blocks: [{ kind: 'text', text: 'x' }], label: 'ok', style: 'x' }] },
  }, plainApi, {});
  assert.equal(refused.isError, true);
  assert.match(refused.output[0].text, /unknown field/);
  assert.equal(pod.items(plainTask).length, 1, 'a refused preview opens no item');
  assert.equal(pod.store.get(pod.scope, plainTask).status, 'waiting', 'the refused call changed nothing');
});

// The renderer is the safety boundary, so the one thing it must never grow is an HTML sink. This is a guard against a
// future edit reaching for `innerHTML` "just for this block set"; the rendered-DOM check in the browser test is the real
// proof, and it fails if this guard ever becomes a false pass.
test('the preview renderer has no HTML sink', async () => {
  const source = await readFile(new URL('../web/features/inbox/mockup-preview.tsx', import.meta.url), 'utf8');
  // Comments explain *why* there is no HTML sink, so only the code is scanned.
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  for (const sink of ['dangerouslySetInnerHTML', 'innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write']) {
    assert.equal(code.includes(sink), false, `the renderer must not use ${sink}`);
  }
});

// The pod and the browser each own a copy of the rules - one in `src/`, one in `web/`, because `web/` is a separate package
// with no import path into the pod. This test is the thing that keeps the two copies one contract: the caps are equal, a
// valid preview survives both unchanged, and every payload one side refuses the other refuses too.
test('the pod and the workspace agree on the preview contract', async () => {
  const browser = await import('../web/features/inbox/preview-model.ts');
  assert.equal(browser.PREVIEW_VERSION, PREVIEW_VERSION);
  for (const name of ['MAX_PREVIEW_FRAMES', 'MAX_PREVIEW_FRAME_BLOCKS', 'MAX_PREVIEW_BLOCKS', 'MAX_PREVIEW_TITLE',
    'MAX_PREVIEW_CAPTION', 'MAX_PREVIEW_LABEL', 'MAX_PREVIEW_TEXT', 'MAX_PREVIEW_ITEM', 'MAX_PREVIEW_ITEMS']) {
    const pod = (await import('../src/inbox-preview.mjs'))[name];
    assert.equal(browser[name], pod, `${name} must be the same on both sides`);
  }

  const agreed = mockup();
  assert.deepEqual(browser.parsePreview(agreed), normaliseInboxPreview(agreed));

  const refused = [
    { frames: [{ blocks: [{ kind: 'html', text: '<b>x</b>' }] }] },
    { frames: [{ blocks: [{ kind: 'text', text: 'x', href: 'https://example.invalid' }] }] },
    { frames: [{ blocks: [{ kind: 'text', text: 'x'.repeat(MAX_PREVIEW_TEXT + 1) }] }] },
    { frames: [] },
    { frames: [{ blocks: [] }] },
  ];
  for (const value of refused) {
    assert.throws(() => normaliseInboxPreview(value), undefined, JSON.stringify(value));
    assert.throws(() => browser.parsePreview(value), /Unexpected preview/, JSON.stringify(value));
  }
});
