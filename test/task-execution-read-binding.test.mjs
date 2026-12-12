import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createRegistry } from '@earendil-works/pi-durable';
import { EXECUTION_HEALTH_VIEW_SCHEMA } from '../src/execution-health-view.mjs';
import { installTasks } from '../src/task-tools.mjs';
import { openTaskStore } from '../src/task-store.mjs';

// #104's one authorized execution read, at its ledger boundary. The Task detail's transcript, its health projection, its
// prompt evidence and a transcript image are four views of one execution; the ledger - not Pi's retained TaskExecution
// document - says which execution and conversation that is. These probes drive the actual Task module with an in-memory
// Harness shape and a real Task ledger, so a stale document that names another conversation cannot publish a page, a short
// transcript, an image or a complete-looking health projection, and a correctly bound page still shows its own rows while an
// entry another conversation left on it is excluded from both the transcript and the detection.

const OWN_CONVERSATION = 7;
const FOREIGN_CONVERSATION = 9;
const EXECUTION_ID = 'e'.repeat(32);
const OWN_MARK = 'OWNTRANSCRIPTRow';
const FOREIGN_ARGUMENT = 'KFOREIGNARGUMENT';
const FOREIGN_OUTPUT = 'KFOREIGNOUTPUT';
const FOREIGN_TOOL = 'foreign_probe';
const T0 = Date.parse('2026-02-01T09:00:00Z');

const user = (id, conversationId = OWN_CONVERSATION) => ({
  id, conversationId, kind: 'pi.user',
  model: [{ role: 'user', content: `${OWN_MARK} assignment`, timestamp: T0 }],
});

const call = (id, conversationId, { name = 'own_probe', arguments_ = { command: 'ls' }, callId = `call-${id}` } = {}) => ({
  id, conversationId, kind: 'pi.assistant',
  model: [{
    role: 'assistant', timestamp: T0 + id * 1_000, durationMs: 1_000, stopReason: 'toolUse',
    content: [{ type: 'toolCall', id: callId, name, arguments: arguments_ }],
  }],
});

const result = (id, conversationId, { callId = `call-${id - 1}`, name = 'own_probe', text = `${OWN_MARK} output` } = {}) => ({
  id, conversationId, kind: 'pi.tool-result',
  model: [{ role: 'toolResult', toolCallId: callId, toolName: name, isError: false, durationMs: 20, content: [{ type: 'text', text }] }],
  data: { diagnostics: [] },
});

// A real ledger row: a Task is created, claimed and bound to a Pi session exactly as a dispatch binds it. The execution
// document the read sees is a separate argument, so a probe can make it stale without touching the ledger.
function boundLedger({ sessionId = OWN_CONVERSATION, bind = true } = {}) {
  const ledger = openTaskStore(new DatabaseSync(':memory:'));
  const created = ledger.create({
    owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title: 'execution read', input: 'do the work',
  });
  const claimed = ledger.claim(Date.now());
  assert.equal(claimed.id, created.id, 'the probe owns the Task it claimed');
  if (bind) {
    assert.equal(ledger.bindTaskSession({ taskId: created.id, executionId: claimed.execution_id, sessionId }), true);
  }
  return { ledger, taskId: created.id, executionId: claimed.execution_id };
}

// The Task module's four reads over one in-memory Harness shape. `opens` counts conversation handles this probe actually
// opened, which is how a refusal is shown to happen before any page is read rather than after it is projected.
function probe({ ledger, execution, page = { items: [], next: undefined }, entry = undefined }) {
  const reads = { snapshots: 0, conversations: 0, entries: 0, entryReads: 0 };
  const conversation = {
    id: execution?.conversationId,
    async entries() {
      reads.entries += 1;
      return page;
    },
    async agent() { return { thinkingLevel: 'medium' }; },
    async context() { return { messages: [] }; },
  };
  const harness = {
    async snapshot(token, id) {
      reads.snapshots += 1;
      if (token.definition.kind === 'manolo.task-execution') return execution;
      return undefined;
    },
    async conversation() {
      reads.conversations += 1;
      return conversation;
    },
    async commit(change) {
      return change({
        async entry() {
          reads.entryReads += 1;
          return entry;
        },
      });
    },
  };
  const tasks = installTasks(createRegistry(), {
    store: ledger, redact: text => text, now: () => Date.now(),
    scopeOfTurn: () => ({ owner: 'owner', scope: 'scope' }),
    scopeOfOwner: () => ({ owner: 'owner', scope: 'scope' }),
  });
  tasks.attach(harness);
  return { tasks, reads };
}

const execution = (conversationId, { executionId = EXECUTION_ID, state = 'done' } = {}) => ({
  taskId: 'probe', executionId, conversationId, state,
  input: `${OWN_MARK} input`, result: `${OWN_MARK} result`,
  submissionId: 's'.repeat(32),
});

const imageEntry = conversationId => ({
  id: 21, conversationId, kind: 'pi.tool-result',
  model: [{ role: 'toolResult', toolCallId: 'call-image', toolName: 'browser', content: [
    { type: 'image', mimeType: 'image/png', data: Buffer.from('probe image').toString('base64') },
  ] }],
  data: { diagnostics: [] },
});

test('a stale execution document publishes no transcript, health, image or evidence and reads no conversation', async () => {
  const { ledger, taskId, executionId } = boundLedger();
  // The ledger binds the Task to conversation 7 and drives this exact execution; the retained document has moved to
  // conversation 9. That is the shape a previous execution leaves behind.
  const stale = execution(FOREIGN_CONVERSATION, { executionId });
  assert.notEqual(stale.conversationId, OWN_CONVERSATION);
  const ownPage = { items: [call(11, FOREIGN_CONVERSATION)], next: undefined };
  const { tasks, reads } = probe({ ledger, execution: stale, page: ownPage, entry: imageEntry(FOREIGN_CONVERSATION) });

  const detail = await tasks.detailedTranscript(taskId);
  assert.deepEqual(detail.entries, [], 'a foreign page is not published as this Task’s transcript');
  assert.equal(detail.truncated, false, 'no rows were read, so nothing was cut off a page either');
  assert.deepEqual(detail.health, { schema: EXECUTION_HEALTH_VIEW_SCHEMA, status: 'unavailable' },
    'health is unavailable rather than a complete-looking projection of another conversation');

  assert.equal(await tasks.transcript(taskId), undefined, 'the short read is refused by the same binding');
  assert.equal(await tasks.transcriptImage(taskId, 21, 0), undefined, 'an entry id alone cannot open a foreign image');

  const evidence = await tasks.promptEvidence(taskId);
  assert.equal(evidence.availability, 'unavailable');
  assert.equal(evidence.reason, 'not_current', 'the evidence half already names the reason and keeps doing so');

  assert.equal(reads.conversations, 0, 'the binding is checked before the conversation is opened');
  assert.equal(reads.entries, 0, 'no retained page is read for a stale execution');
  assert.equal(reads.entryReads, 0, 'no retained entry is read for a stale execution');
});

test('a document from a different execution is refused even when its conversation matches the bound session', async () => {
  const { ledger, taskId, executionId } = boundLedger();
  const previous = execution(OWN_CONVERSATION, { executionId: 'f'.repeat(32) });
  assert.notEqual(previous.executionId, executionId);
  const { tasks, reads } = probe({
    ledger, execution: previous, page: { items: [call(11, OWN_CONVERSATION)], next: undefined }, entry: imageEntry(OWN_CONVERSATION),
  });

  assert.deepEqual((await tasks.detailedTranscript(taskId)).entries, []);
  assert.equal(await tasks.transcript(taskId), undefined);
  assert.equal(await tasks.transcriptImage(taskId, 21, 0), undefined);
  assert.equal((await tasks.promptEvidence(taskId)).reason, 'not_current');
  assert.equal(reads.entries, 0);
});

test('a ledger row that never bound a session authorizes no conversation, exactly as the evidence read already said', async () => {
  const { ledger, taskId } = boundLedger({ bind: false });
  assert.equal(ledger.task(taskId).task_session_id, null, 'the Task was created but no session was bound');
  const { tasks, reads } = probe({
    ledger, execution: execution(OWN_CONVERSATION), page: { items: [user(10)], next: undefined }, entry: imageEntry(OWN_CONVERSATION),
  });

  const detail = await tasks.detailedTranscript(taskId);
  assert.deepEqual(detail.entries, []);
  assert.equal(detail.health.status, 'unavailable');
  assert.equal(await tasks.transcript(taskId), undefined);
  assert.equal(await tasks.transcriptImage(taskId, 21, 0), undefined);
  assert.equal((await tasks.promptEvidence(taskId)).reason, 'not_current');
  assert.equal(reads.conversations, 0);
});

test('missing or nullish session identity on both ledger row and execution document is refused across all four reads', async () => {
  const { ledger, taskId, executionId } = boundLedger({ bind: false });
  assert.equal(ledger.task(taskId).task_session_id, null);
  for (const conversationId of [undefined, null, '']) {
    const unkeyed = execution(conversationId, { executionId });
    const { tasks, reads } = probe({
      ledger, execution: unkeyed, page: { items: [user(10)], next: undefined }, entry: imageEntry(OWN_CONVERSATION),
    });

    const detail = await tasks.detailedTranscript(taskId);
    assert.deepEqual(detail.entries, []);
    assert.equal(detail.truncated, false);
    assert.deepEqual(detail.health, { schema: EXECUTION_HEALTH_VIEW_SCHEMA, status: 'unavailable' });
    assert.equal(await tasks.transcript(taskId), undefined);
    assert.equal(await tasks.transcriptImage(taskId, 21, 0), undefined);
    const evidence = await tasks.promptEvidence(taskId);
    assert.equal(evidence.availability, 'unavailable');
    assert.equal(reads.conversations, 0);
    assert.equal(reads.entries, 0);
    assert.equal(reads.entryReads, 0);
  }
});

test('missing executionId on document or row is refused across all four reads even when conversation matches', async () => {
  {
    const { ledger, taskId } = boundLedger();
    for (const missingExecutionId of [undefined, null, '']) {
      const unkeyedDoc = execution(OWN_CONVERSATION, { executionId: missingExecutionId });
      const { tasks, reads } = probe({
        ledger, execution: unkeyedDoc, page: { items: [call(11, OWN_CONVERSATION)], next: undefined }, entry: imageEntry(OWN_CONVERSATION),
      });

      const detail = await tasks.detailedTranscript(taskId);
      assert.deepEqual(detail.entries, []);
      assert.equal(detail.truncated, false);
      assert.deepEqual(detail.health, { schema: EXECUTION_HEALTH_VIEW_SCHEMA, status: 'unavailable' });
      assert.equal(await tasks.transcript(taskId), undefined);
      assert.equal(await tasks.transcriptImage(taskId, 21, 0), undefined);
      const evidence = await tasks.promptEvidence(taskId);
      assert.equal(evidence.availability, 'unavailable');
      assert.equal(evidence.reason, 'not_current');
      assert.equal(reads.conversations, 0);
      assert.equal(reads.entries, 0);
      assert.equal(reads.entryReads, 0);
    }
  }

  {
    // Unclaimed row has execution_id = null while task_session_id is still bound/present.
    const ledger = openTaskStore(new DatabaseSync(':memory:'));
    const created = ledger.create({
      owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title: 'execution read', input: 'do the work',
    });
    const row = ledger.task(created.id);
    assert.equal(row.execution_id, null);
    const rowBackedLedger = {
      ...ledger,
      task: id => (id === created.id ? { ...row, task_session_id: String(OWN_CONVERSATION) } : ledger.task(id)),
    };
    const { tasks, reads } = probe({
      ledger: rowBackedLedger,
      execution: execution(OWN_CONVERSATION),
      page: { items: [call(11, OWN_CONVERSATION)], next: undefined },
      entry: imageEntry(OWN_CONVERSATION),
    });

    const detail = await tasks.detailedTranscript(created.id);
    assert.deepEqual(detail.entries, []);
    assert.equal(detail.truncated, false);
    assert.deepEqual(detail.health, { schema: EXECUTION_HEALTH_VIEW_SCHEMA, status: 'unavailable' });
    assert.equal(await tasks.transcript(created.id), undefined);
    assert.equal(await tasks.transcriptImage(created.id, 21, 0), undefined);
    const evidence = await tasks.promptEvidence(created.id);
    assert.equal(evidence.availability, 'unavailable');
    assert.equal(evidence.reason, 'not_current');
    assert.equal(reads.conversations, 0);
    assert.equal(reads.entries, 0);
    assert.equal(reads.entryReads, 0);
  }
});

test('a bound page keeps its own rows and excludes a foreign entry from the transcript and from detection', async () => {
  const { ledger, taskId, executionId } = boundLedger();
  const own = [
    user(10),
    call(11, OWN_CONVERSATION, { callId: 'call-own' }),
    result(12, OWN_CONVERSATION, { callId: 'call-own' }),
  ];
  const foreign = [
    call(13, FOREIGN_CONVERSATION, { name: FOREIGN_TOOL, arguments_: { command: FOREIGN_ARGUMENT }, callId: 'call-foreign' }),
    result(14, FOREIGN_CONVERSATION, { callId: 'call-foreign', name: FOREIGN_TOOL, text: FOREIGN_OUTPUT }),
  ];
  // The detail page is newest first, as Pi returns it.
  const page = { items: [foreign[1], foreign[0], ...own.slice().reverse()], next: undefined };
  const { tasks, reads } = probe({
    ledger, execution: execution(OWN_CONVERSATION, { executionId }), page, entry: imageEntry(OWN_CONVERSATION),
  });

  const detail = await tasks.detailedTranscript(taskId);
  const published = JSON.stringify(detail.entries);
  assert.equal(published.includes(OWN_MARK), true, 'the execution’s own rows are still published');
  assert.equal(published.includes(FOREIGN_TOOL), false, 'a foreign tool call is not published by name');
  assert.equal(published.includes(FOREIGN_ARGUMENT), false, 'a foreign tool call is not published by arguments');
  assert.equal(published.includes(FOREIGN_OUTPUT), false, 'a foreign tool result is not published by output');
  assert.deepEqual(detail.entries.flatMap(entry => entry.tools ?? []).map(tool => tool.name), ['own_probe'],
    'only this conversation’s tool row survives the projection');
  assert.equal(detail.truncated, true, 'dropping a row is stated as a partial read, not hidden inside a complete-looking page');

  // The health projection already excluded the foreign rows from detection; it keeps saying so, and it never leaks them.
  assert.equal(detail.health.status, 'incomplete');
  assert.equal(detail.health.history.complete, false);
  assert.equal(detail.health.history.foreignEntries, true);
  assert.equal(detail.health.history.issues.includes('foreign-execution'), true);
  assert.equal(JSON.stringify(detail.health).includes(FOREIGN_TOOL), false);
  assert.equal(JSON.stringify(detail.health).includes(FOREIGN_ARGUMENT), false);
  assert.equal(JSON.stringify(detail.health).includes(FOREIGN_OUTPUT), false);

  // The same bound read still answers the short transcript and the image it links: the binding refuses only what the ledger
  // does not name, and a bound page is not collateral damage.
  assert.deepEqual(await tasks.transcript(taskId), {
    taskId,
    state: 'done',
    transcript: [
      { role: 'user', text: `${OWN_MARK} input` },
      { role: 'assistant', text: `${OWN_MARK} result` },
    ],
  });
  const image = await tasks.transcriptImage(taskId, 21, 0);
  assert.equal(image.mimeType, 'image/png');
  assert.equal(image.data.toString(), 'probe image');
  assert.equal(reads.entries, 1, 'the bound read reads exactly one page');
});

test('a bound page with no foreign entry reads as complete and is not reported truncated', async () => {
  const { ledger, taskId, executionId } = boundLedger();
  const page = { items: [result(12, OWN_CONVERSATION, { callId: 'call-11' }), call(11, OWN_CONVERSATION)], next: undefined };
  const { tasks } = probe({ ledger, execution: execution(OWN_CONVERSATION, { executionId }), page });

  const detail = await tasks.detailedTranscript(taskId);
  assert.equal(detail.truncated, false);
  assert.equal(detail.health.history.foreignEntries, false);
  assert.equal(detail.health.history.complete, true);
  // A bound execution with no retained evidence document is the legacy/evicted reading, not somebody else's compositions.
  const evidence = await tasks.promptEvidence(taskId);
  assert.equal(evidence.availability, 'unavailable');
  assert.equal(evidence.reason, 'not_recorded');
  assert.equal(evidence.legacy, true, 'a finished execution without retained evidence says why it has none');
});
