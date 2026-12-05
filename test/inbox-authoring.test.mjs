import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createTaskPod } from '../fixtures/task-pod-harness.mjs';
import { INBOX_BODY_VERSION } from '../src/inbox-body.mjs';
import { OMITTED_PAYLOAD_ARGUMENT, REFUSED_PAYLOAD_DETAIL, conversationTranscript, toolTranscript } from '../src/tool-transcript.mjs';
import { toolActivity } from '../src/live-tool-activity.mjs';
import { openTaskStore } from '../src/task-store.mjs';

// Inbox authoring proved without a browser: what `post_inbox` accepts, what the ledger stores and projects, and what a Task
// child's own park/resume does with it. An item is a plain `title` and a rich Markdown `body` - the body is mandatory and is
// read through its own scoped route, never through a routine list or detail. The browser half is `test/next-workspace.test.mjs`.

const T0 = 1_700_000_000_000;
const TASK = 'a'.repeat(32);
const MARK = 'K7BODYCOUNTMARKER';

const body = (text = 'One invoice, then two.') => `## Findings\n\n${text}`;

// One running Task with an admitted submission, the state a park needs.
function fixture(store, { now = T0, scope = 'scope', title = 'Mockup', key = 'create-1' } = {}) {
  const task = store.create({ owner: 'owner', agent: 'agent', scope, originTurnId: 'turn', title, input: 'Do it', now, key });
  const claimed = store.claim(now);
  const executionId = claimed.execution_id;
  store.recordAdmission({ taskId: task.id, executionId, submissionId: `submission-${key}`, now });
  return { task, taskId: task.id, executionId, submissionId: `submission-${key}` };
}

test('the ledger stores a title and body, projects only the title, and reads the body per scope and Task', () => {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  try {
    const { taskId, executionId, submissionId } = fixture(store);
    const parked = store.park({
      taskId, executionId, kind: 'report', title: 'Compare these two frames.', body: body(MARK),
      key: 'park-1', submissionId, now: T0 + 1_000,
    });
    const itemId = parked.itemId;

    // The routine list carries the item's own title and no body, no preview reference and no `hasBody` flag: the body is a
    // read of its own, so a list never carries a character of it.
    const [listed] = store.openItems('scope');
    assert.equal(listed.id, itemId);
    assert.equal(listed.title, 'Compare these two frames.');
    for (const gone of ['prompt', 'preview', 'hasBody']) assert.equal(gone in listed, false, gone);
    assert.equal(JSON.stringify(listed).includes(MARK), false, 'a routine Inbox read must not carry the body');
    assert.equal(store.openItems('other-scope').length, 0, 'the list is owner-scoped');

    // A Task detail lists every item with the same plain title.
    const detail = store.get('scope', taskId);
    assert.equal(detail.items[0].title, 'Compare these two frames.');
    assert.equal(detail.activeItem.title, 'Compare these two frames.');
    assert.equal(JSON.stringify(detail.items).includes(MARK), false);
    assert.equal(JSON.stringify(detail.activeItem).includes(MARK), false);

    // The body is its own read, by the owner's own pair (task, item).
    const stored = store.inboxBody('scope', taskId, itemId);
    assert.equal(stored.version, INBOX_BODY_VERSION);
    assert.equal(stored.markdown.includes(MARK), true);
    assert.deepEqual(stored.images, []);

    // No cross-owner and no cross-Task read: the scope, the Task and the item must all name the same row. Every miss is the
    // same `undefined`, so a caller cannot tell "not yours" from "not there".
    assert.equal(store.inboxBody('other-scope', taskId, itemId), undefined);
    assert.equal(store.inboxBody('scope', TASK, itemId), undefined);
    assert.equal(store.inboxBody('scope', taskId, 'b'.repeat(32)), undefined);
    const second = fixture(store, { now: T0 + 2_000, title: 'Second', key: 'create-2' });
    assert.equal(store.inboxBody('scope', second.taskId, itemId), undefined);
    assert.equal(store.inboxBody('scope', taskId, '../billing'), undefined);
    assert.equal(store.inboxBody('scope', taskId, undefined), undefined);

    // The body survives the item being answered, because the Task detail still shows the item the owner reviewed.
    store.respond('scope', itemId, 'The second frame is better.', T0 + 3_000);
    assert.equal(store.openItems('scope').length, 0);
    assert.equal(store.inboxBody('scope', taskId, itemId)?.markdown.includes(MARK), true);
    assert.equal(store.get('scope', taskId).items[0].title, 'Compare these two frames.');
  } finally {
    store.db.close();
  }
});

test('a ledger written before titles gains the column in place, and an old item keeps its text as a title with no body', () => {
  const db = new DatabaseSync(':memory:');
  // The item table the previous build wrote: `prompt` and no body column at all. The ledger table is created by the store
  // itself, so this is exactly the upgrade a deployed pod performs on a database that already holds Inbox items.
  db.exec(`
    CREATE TABLE task_inbox_items (
      id TEXT PRIMARY KEY NOT NULL, task_id TEXT NOT NULL, kind TEXT NOT NULL, prompt TEXT NOT NULL,
      status TEXT NOT NULL, response TEXT, responded_at TEXT, delivered_at TEXT, created_at TEXT NOT NULL
    );
  `);
  const taskId = 'c'.repeat(32);
  const itemId = 'd'.repeat(32);
  db.prepare(`INSERT INTO task_inbox_items(id,task_id,kind,prompt,status,created_at) VALUES(?,?,?,?, 'open', ?)`)
    .run(itemId, taskId, 'question', 'Which day?', new Date(T0 + 1_000).toISOString());

  const store = openTaskStore(db);
  try {
    const columns = db.prepare('PRAGMA table_info(task_inbox_items)').all().map(column => column.name);
    assert.ok(columns.includes('title'), 'the migration renames the old column in place');
    assert.equal(columns.includes('prompt'), false, 'the old name is gone, not duplicated');

    db.prepare(`INSERT INTO task_ledger(id,owner,agent,scope,origin_turn_id,title,input,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(taskId, 'owner', 'agent', 'scope', 'turn', 'Older task', 'Do it', 'waiting',
      new Date(T0).toISOString(), new Date(T0).toISOString());

    // The older item is an ordinary item: its text is its title, it has no body, and no read errors.
    assert.deepEqual(store.openItems('scope').map(item => item.title), ['Which day?']);
    assert.equal(store.openItems('scope')[0].body, undefined);
    assert.equal(store.get('scope', taskId).items[0].title, 'Which day?');
    assert.equal(store.inboxBody('scope', taskId, itemId), undefined);
  } finally {
    store.db.close();
  }
});

test('a Task child parks with a title and body, the owner answers, and the same execution resumes with the response', async t => {
  const pod = await createTaskPod(t);
  const taskId = pod.createTask({ title: 'Report with detail' });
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
  const call = { kind: 'report', title: 'Compare the two frames.', body: body() };

  const parked = await postInbox.execute(call, api, {});
  assert.equal(parked.kind, 'sleep', JSON.stringify(parked));
  const itemId = parked.checkpoint.itemId;
  assert.equal(pod.store.get(pod.scope, taskId).status, 'waiting');
  assert.deepEqual(pod.store.openItems(pod.scope).map(item => [item.id, item.title]),
    [[itemId, 'Compare the two frames.']]);
  assert.equal(pod.store.inboxBody(pod.scope, taskId, itemId).markdown, body());

  // The owner's answer closes the item and queues the same Task for the same execution; the response is delivered to the
  // parked call by execution ID, and the body is still readable while the Task is waiting and after it resumes.
  assert.deepEqual(pod.store.respond(pod.scope, itemId, 'The second frame is better.', pod.clock.now + 1_000),
    { itemId, taskId, status: 'answered', taskStatus: 'queued' });
  assert.equal(pod.store.inboxBody(pod.scope, taskId, itemId).markdown.includes('One invoice'), true);
  const resumed = pod.store.claim(pod.clock.now + 2_000);
  assert.deepEqual([resumed.id, resumed.execution_id, resumed.execution_kind], [taskId, executionId, 'resume']);
  assert.equal(pod.store.recordAdmission({
    taskId, executionId, submissionId: 'submission-resume', itemId, now: pod.clock.now + 2_000,
  }), true);

  // The replay the tool performs after the wake reads the recorded answer; nothing is asked twice and no second item is
  // opened.
  signals.set(itemId, { status: 'answered', response: 'The second frame is better.' });
  const answered = await postInbox.execute(call, api, {});
  assert.equal(answered.output[0].text.includes('The second frame is better.'), true, JSON.stringify(answered));
  assert.equal(pod.items(taskId).length, 1, 'a replay after the wake opens no second item');
  assert.equal(pod.store.meta(taskId).status, 'running');
});

test('live tool activity projects a committed call without its body argument', async () => {
  const assistant = {
    kind: 'pi.assistant', id: 1,
    model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'call-1', name: 'post_inbox', arguments: {
      kind: 'report', title: 'Review the report.', body: body(MARK),
    } }] }],
  };
  const result = {
    kind: 'pi.tool-result', id: 2,
    model: [{ role: 'toolResult', toolCallId: 'call-1', isError: false, content: [{ type: 'text', text: '{"status":"sleep"}' }] }],
  };
  const tx = {
    task: async () => ({ input: { kind: 'model', assistant: 1 }, startedAt: 1_000 }),
    entry: async (definition, id) => (definition.kind === 'pi.assistant' ? assistant : result),
  };
  for (const status of ['running', 'done']) {
    const activity = await toolActivity(tx, { tools: [{ status, name: 'post_inbox', callId: 'call-1', entry: 2, taskId: 'task-1' }] }, text => text);
    const [tool] = activity.tools;
    assert.equal(tool.name, 'post_inbox');
    assert.equal(tool.args.includes(MARK), false, `a ${status} tool row must not carry the body`);
    assert.ok(tool.args.includes(OMITTED_PAYLOAD_ARGUMENT));
    assert.ok(tool.args.includes('Review the report.'));
  }

  // A tool call without that argument is projected exactly as before: this is not a blanket change to arguments.
  const [plain] = toolTranscript([{
    kind: 'pi.assistant', id: 1,
    model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'call-2', name: 'read', arguments: { path: '/tmp/notes.md' } }] }],
  }], text => text);
  assert.equal(plain.args, '{"path":"/tmp/notes.md"}');
});

// Redaction runs before storage, and the redacted value is put through the gate again: a title that only fits before
// redaction is refused instead of being stored with an over-long field.
test('a title and body are redacted before storage and the redacted value is validated again', async t => {
  const SECRET = 'tok-abc';
  const pod = await createTaskPod(t, { ledger: 'memory', redact: text => text.replaceAll(SECRET, '[redacted]') });
  const taskId = pod.createTask({ title: 'Redacted report' });
  const claimed = pod.claim();
  await pod.dispatch(claimed);
  const api = { taskId, conversationId: pod.document(taskId).conversationId, now: () => pod.clock.now, commit: pod.harness.commit, readSignal: async () => undefined };
  const postInbox = pod.tasks.worker.tools.find(tool => tool.name === 'post_inbox');

  const parked = await postInbox.execute({
    kind: 'report', title: `Token ${SECRET}`, body: `## Token\n\nValue ${SECRET}`,
  }, api, {});
  assert.equal(parked.kind, 'sleep', JSON.stringify(parked));
  const itemId = parked.checkpoint.itemId;
  assert.equal(pod.store.openItems(pod.scope)[0].title, 'Token [redacted]');
  assert.equal(pod.store.inboxBody(pod.scope, taskId, itemId).markdown, '## Token\n\nValue [redacted]');
  assert.equal(pod.items(taskId)[0].title.includes(SECRET), false, 'the stored row holds the redacted text');

  // Redaction can lengthen a string, and the gate runs again on the result: a title that fits before redaction but not
  // after it refuses the whole call by its rule, and opens no item.
  const fitted = 'b'.repeat(120 - SECRET.length) + SECRET;
  assert.equal(fitted.length, 120);
  const refused = await postInbox.execute({
    kind: 'report', title: fitted, body: body(),
  }, api, {});
  assert.equal(refused.isError, true);
  assert.match(refused.output[0].text, /title must be 120 characters or fewer/);
  assert.equal(pod.items(taskId).length, 1, 'the refused call opened no second item');
});

// A rejection is the other half of the same promise: the body may not reach an owner's routine read through the *error*
// path either. The harness refuses a call whose arguments do not fit the tool's schema before `execute()` runs, and its
// `invalid_arguments` message quotes the whole call - "Received arguments:" followed by the arguments, body included - and
// that text is persisted as the tool result's content and as its structured diagnostic. Both are projected here.
test('a refused post_inbox call projects neither its result nor its diagnostics, live and settled', async () => {
  const REFUSED = 'K7REFUSEDMARKER';
  // The refusal the harness produces is about `kind`; the body still carries the marker the projection must remove.
  const args = { kind: 'statement', title: 'Is this the right screen?', body: body(REFUSED) };
  const quoted = `Validation failed for tool "post_inbox":\n  - kind: must be one of question, report\n\nReceived arguments:\n${JSON.stringify(args, null, 2)}`;
  const call = {
    kind: 'pi.assistant', id: 1,
    model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'call-refused', name: 'post_inbox', arguments: args }] }],
  };
  const result = {
    kind: 'pi.tool-result', id: 2,
    model: [{ role: 'toolResult', toolCallId: 'call-refused', toolName: 'post_inbox', isError: true, content: [
      { type: 'text', text: `<harness>\n[error] ${quoted}\n</harness>` },
    ] }],
    data: { diagnostics: [{ severity: 'error', code: 'invalid_arguments', message: quoted }] },
  };

  const settled = toolTranscript([call, result], text => text);
  assert.equal(settled.length, 1);
  assert.equal(settled[0].status, 'error', 'the refused call stays visible, with its error state');
  assert.ok(settled[0].args.includes('Is this the right screen?'), 'the call keeps its own title');
  assert.equal(settled[0].output, REFUSED_PAYLOAD_DETAIL);
  assert.equal(settled[0].diagnostics, undefined, 'a refusal’s diagnostics are not repeated');

  // The same call through the execution history the owner opens: the projection is the code under test, so this is the
  // route an old stored record takes as well.
  const page = { items: [result, call], next: undefined };
  const transcript = conversationTranscript(page, text => text);
  assert.equal(JSON.stringify(transcript).includes(REFUSED), false);

  // The live row, before a result entry exists: the running slot's own output and diagnostics are the other place the
  // harness's quoted text lands, and they are projected the same way.
  {
    const tx = {
      task: async () => ({ input: { kind: 'model', assistant: 1 }, startedAt: 1_000 }),
      entry: async definition => (definition.kind === 'pi.assistant' ? call : undefined),
    };
    const activity = await toolActivity(tx, { tools: [{
      status: 'error', name: 'post_inbox', callId: 'call-refused', taskId: 'task-1',
      output: `\nReceived arguments:\n${JSON.stringify(args)}`, diagnostics: [{ severity: 'error', code: 'invalid_arguments', message: quoted }],
    }] }, text => text);
    const [tool] = activity.tools;
    assert.equal(tool.name, 'post_inbox');
    assert.equal(tool.status, 'error');
    assert.equal(tool.output, REFUSED_PAYLOAD_DETAIL);
    assert.equal(tool.diagnostics, undefined);
    assert.equal(JSON.stringify(activity).includes(REFUSED), false);
  }

  // A payload tool whose arguments could not be read at all is the call a rejection quotes in full, so it fails closed
  // even though no payload key can be found in it.
  const unreadable = toolTranscript([
    { kind: 'pi.assistant', id: 1, model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'call-broken', name: 'post_inbox', argumentsError: `Unexpected token ${REFUSED}` }] }] },
    { kind: 'pi.tool-result', id: 2, model: [{ role: 'toolResult', toolCallId: 'call-broken', isError: true, content: [
      { type: 'text', text: `<harness>\n[error] Invalid arguments for tool "post_inbox": Unexpected token ${REFUSED}\n</harness>` },
    ] }], data: { diagnostics: [{ severity: 'error', code: 'invalid_arguments', message: `Invalid arguments for tool "post_inbox": Unexpected token ${REFUSED}` }] } },
  ], text => text);
  assert.equal(unreadable[0].output, REFUSED_PAYLOAD_DETAIL);
  assert.equal(JSON.stringify(unreadable).includes(REFUSED), false);
});
