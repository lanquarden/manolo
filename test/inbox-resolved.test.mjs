import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openTaskStore } from '../src/task-store.mjs';

// The Inbox's closed half: the items a Task already had answered, declined or cancelled. It is a read of its own beside
// `openItems`, which keeps meaning "what is waiting" - the two lists are proved here against a real ledger, without a browser
// or a relay. The web model that turns these rows into cards is proved in `web/features/inbox/model.test.mjs`, and the
// rendered list in `test/inbox-polish-browser.test.mjs`.

const T0 = 1_700_000_000_000;
const iso = ms => new Date(ms).toISOString();

// One running Task with an admitted submission: the state `park` needs. `claim` takes the oldest queued row, so a test that
// keeps several Tasks alive asks for its own by ID.
function fixture(store, { now = T0, scope = 'scope', title = 'Mockup', key = 'create-1' } = {}) {
  const task = store.create({ owner: 'owner', agent: 'agent', scope, originTurnId: 'turn', title, input: 'Do it', now, key });
  const claimed = store.claim(now);
  assert.equal(claimed.id, task.id, 'the seed claims the row it just created');
  store.recordAdmission({ taskId: task.id, executionId: claimed.execution_id, submissionId: `submission-${key}`, now });
  return { taskId: task.id, executionId: claimed.execution_id, submissionId: `submission-${key}` };
}

// A response queues the Task for a resume of the same execution; a second park needs it claimed and admitted again, which is
// what the loop does in production.
function resume(store, base, key, now) {
  const claimed = store.claim(now);
  assert.equal(claimed.id, base.taskId, 'the resumed Task is the one the loop claims');
  const submissionId = `submission-${key}`;
  store.recordAdmission({ taskId: base.taskId, executionId: claimed.execution_id, submissionId, now });
  return { taskId: base.taskId, executionId: claimed.execution_id, submissionId };
}

const park = (store, base, { kind, title, key, now }) => store.park({
  ...base, kind, title, body: `## Findings\n\n${title}`, key, now,
});

test('an answered item leaves the open list and is reported, with its own state, by the resolved read', () => {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  try {
    const base = fixture(store);
    const parked = park(store, base, { kind: 'question', title: 'Which day?', key: 'park-1', now: T0 + 1_000 });
    assert.deepEqual(store.openItems('scope').map(item => item.id), [parked.itemId]);
    assert.deepEqual(store.resolvedItems('scope'), [], 'an open item is not in the closed list');

    store.respond('scope', parked.itemId, 'Tuesday.', T0 + 5_000);
    assert.deepEqual(store.openItems('scope'), []);

    const [resolved] = store.resolvedItems('scope');
    assert.equal(resolved.id, parked.itemId);
    assert.equal(resolved.taskId, base.taskId);
    assert.equal(resolved.taskTitle, 'Mockup');
    assert.equal(resolved.kind, 'question');
    assert.equal(resolved.title, 'Which day?');
    // The row's own record, never an inference: the ledger said `answered`, and said when.
    assert.equal(resolved.status, 'answered');
    assert.equal(resolved.respondedAt, iso(T0 + 5_000));
    assert.equal(resolved.createdAt, iso(T0 + 1_000));
    // The resolved read is a list, not a body read: the Markdown is still its own scoped route.
    assert.equal(JSON.stringify(resolved).includes('Findings'), false);

    // Scope is the owner's, exactly as the open list's is.
    assert.deepEqual(store.resolvedItems('other-scope'), []);
  } finally {
    store.db.close();
  }
});

test('a decline and a cancellation are resolved too, and the list is newest response first and bounded', () => {
  const store = openTaskStore(new DatabaseSync(':memory:'));
  try {
    const declined = fixture(store, { now: T0 + 1_000, title: 'Declining', key: 'create-2' });
    const declinedItem = park(store, declined, { kind: 'question', title: 'Which week?', key: 'park-2', now: T0 + 2_000 });
    store.respond('scope', declinedItem.itemId, null, T0 + 3_000);
    // The response queued that Task for a resume. Stopping it keeps the queue clean for the next fixture, and a cancellation
    // of an item that is already answered is not a second, invented resolution.
    store.cancel('scope', declined.taskId, T0 + 3_500);

    const cancelled = fixture(store, { now: T0 + 4_000, title: 'Cancelling', key: 'create-3' });
    park(store, cancelled, { kind: 'report', title: 'Review this', key: 'park-3', now: T0 + 5_000 });
    store.cancel('scope', cancelled.taskId, T0 + 6_000);

    assert.deepEqual(store.resolvedItems('scope').map(item => [item.kind, item.title, item.status]),
      [['report', 'Review this', 'cancelled'], ['question', 'Which week?', 'declined']]);
    assert.deepEqual(store.resolvedItems('scope').map(item => item.respondedAt), [iso(T0 + 6_000), iso(T0 + 3_000)]);
    assert.equal(store.openItems('scope').length, 0);

    // Bounded: eleven resolved items are ten rows, the newest ten by response time.
    let many = fixture(store, { now: T0 + 10_000, title: 'Many', key: 'create-4' });
    for (let index = 0; index < 11; index += 1) {
      const item = park(store, many, {
        kind: 'question', title: `Question ${index}`, key: `park-many-${index}`, now: T0 + 11_000 + index,
      });
      store.respond('scope', item.itemId, `Answer ${index}`, T0 + 20_000 + index * 1_000);
      if (index < 10) many = resume(store, many, `resume-many-${index}`, T0 + 21_000 + index * 1_000);
    }
    const bounded = store.resolvedItems('scope');
    assert.equal(bounded.length, 10);
    assert.deepEqual(bounded.map(item => item.title), [
      'Question 10', 'Question 9', 'Question 8', 'Question 7', 'Question 6',
      'Question 5', 'Question 4', 'Question 3', 'Question 2', 'Question 1',
    ]);
  } finally {
    store.db.close();
  }
});
