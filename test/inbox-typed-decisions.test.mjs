import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTaskPod, POD_T0 } from '../fixtures/task-pod-harness.mjs';
import { pngBytes } from '../fixtures/preview-assets.mjs';
import { APPROVAL_HEADER, OWNER_HEADER } from '../src/authority.mjs';
import { RELAY_ENV, authority, workerEnv } from '../fixtures/admission.mjs';
import { normaliseInboxBody } from '../src/inbox-body.mjs';
import {
  MAX_CHOICE_LABEL,
  MAX_INBOX_CHOICES,
  MIN_INBOX_CHOICES,
  computeOfferRevision,
  inboxDecisionDigest,
  inboxDecisionUrl,
  inboxTransportHint,
  validateInboxChoices,
} from '../src/inbox-decision.mjs';
import { isTransportPrincipal } from '../src/principal.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { WORKER_WORKSPACE_TOPICS } from '../src/worker-workspace-topics.mjs';
import { createRevisionFeed, openRevisions } from '../src/workspace-revisions.mjs';
import { parseTaskDetail } from '../web/features/tasks/model.ts';
import { parseInbox } from '../web/features/inbox/model.ts';

const T0 = POD_T0;
const workerPath = fileURLToPath(new URL('../src/worker.mjs', import.meta.url));
const relayPath = fileURLToPath(new URL('../src/relay.mjs', import.meta.url));

const TWO_CHOICES = [
  { id: 'use_blue', label: 'Deploy blue/green cutover', recommended: true },
  { id: 'use_canary', label: 'Run 10% canary first' },
];

const THREE_CHOICES = [
  { id: 'opt_a', label: 'Option A' },
  { id: 'opt_b', label: 'Option B', recommended: true },
  { id: 'opt_c', label: 'Option C', recommended: false },
];

function createAdmittedTask(store, {
  owner = 'owner',
  agent = 'canary',
  scope = 'scope',
  title = 'Typed decision task',
  key = `create-${Math.random()}`,
  now = T0,
} = {}) {
  const task = store.create({
    owner,
    agent,
    scope,
    originTurnId: 'turn-origin',
    title,
    input: 'Perform the decision check.',
    now,
    key,
  });
  const claimed = store.claim(now);
  assert.equal(claimed.id, task.id);
  const executionId = claimed.execution_id;
  const submissionId = `submission-${key}`;
  store.recordAdmission({ taskId: task.id, executionId, submissionId, now });
  return { taskId: task.id, executionId, submissionId };
}

// A Task admitted in a ledger that already holds earlier work: claims are drained until this Task is the one claimed, so a
// test that needs a second or third admitted Task does not depend on what is queued ahead of it.
function admitAnotherTask(store, { owner = 'owner', agent = 'canary', scope = 'scope', key, now = T0 } = {}) {
  const task = store.create({ owner, agent, scope, originTurnId: 'turn-origin', title: `Task ${key}`, input: 'Do it', now, key });
  let claimed;
  for (let step = 0; step < 16 && !claimed; step += 1) {
    const candidate = store.claim(now + step);
    if (candidate === undefined) break;
    if (candidate.id === task.id) claimed = candidate;
  }
  assert.equal(claimed?.id, task.id, 'the new Task is the one claimed');
  const submissionId = `submission-${key}`;
  store.recordAdmission({ taskId: task.id, executionId: claimed.execution_id, submissionId, now });
  return { taskId: task.id, executionId: claimed.execution_id, submissionId };
}

async function until(check, label, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(25);
  }
  assert.fail(`Timed out: ${label}`);
}

test('post_inbox validates 2-3 unique choices with exactly 1 recommended, rejects malformed inputs, and preserves choice-less items', async t => {
  const pod = await createTaskPod(t, { redact: text => text.replaceAll('SECRET-TOK', '[redacted]') });
  const postInbox = pod.tasks.worker.tools.find(tool => tool.name === 'post_inbox');
  const baseArgs = { kind: 'question', title: 'Which rollout plan?', body: 'Compare the rollout options.' };

  // Pre-validation (`prepareArguments`) checks at emit time.
  assert.equal(postInbox.prepareArguments(baseArgs), baseArgs, 'choice-less args pass untouched');
  assert.deepEqual(
    postInbox.prepareArguments({ ...baseArgs, choices: TWO_CHOICES }).choices,
    TWO_CHOICES,
  );

  const invalidCases = [
    ['0 choices', []],
    ['1 choice', [{ id: 'only', label: 'Only choice', recommended: true }]],
    ['4 choices', [
      { id: 'a', label: 'A', recommended: true },
      { id: 'b', label: 'B' },
      { id: 'c', label: 'C' },
      { id: 'd', label: 'D' },
    ]],
    ['duplicate ids', [
      { id: 'dup', label: 'First', recommended: true },
      { id: 'dup', label: 'Second' },
    ]],
    ['0 recommended', [
      { id: 'a', label: 'A' },
      { id: 'b', label: 'B' },
    ]],
    ['2 recommended', [
      { id: 'a', label: 'A', recommended: true },
      { id: 'b', label: 'B', recommended: true },
    ]],
    ['unknown key in choice', [
      { id: 'a', label: 'A', recommended: true, extra: true },
      { id: 'b', label: 'B' },
    ]],
    ['bad choice id', [
      { id: 'Bad Id', label: 'A', recommended: true },
      { id: 'b', label: 'B' },
    ]],
    ['empty label', [
      { id: 'a', label: '   ', recommended: true },
      { id: 'b', label: 'B' },
    ]],
    ['over-long label', [
      { id: 'a', label: 'x'.repeat(MAX_CHOICE_LABEL + 1), recommended: true },
      { id: 'b', label: 'B' },
    ]],
    ['multiline label', [
      { id: 'a', label: 'Line 1\nLine 2', recommended: true },
      { id: 'b', label: 'B' },
    ]],
  ];

  for (const [label, choices] of invalidCases) {
    assert.throws(
      () => postInbox.prepareArguments({ ...baseArgs, choices }),
      error => error.statusCode === 400 && /choices/.test(error.message),
      `${label}: prepareArguments must reject`,
    );
  }
  assert.equal(MIN_INBOX_CHOICES, 2);
  assert.equal(MAX_INBOX_CHOICES, 3);
  assert.equal(validateInboxChoices(THREE_CHOICES).ok, true);

  // Execute through real tool with redaction on choice labels.
  const taskId = pod.createTask({ title: 'Rollout' });
  const claimed = pod.claim();
  await pod.dispatch(claimed);
  const conversationId = pod.document(taskId).conversationId;
  const signals = new Map();
  const api = {
    taskId,
    conversationId,
    now: () => pod.clock.now,
    commit: pod.harness.commit,
    readSignal: async (_def, key) => (signals.has(key) ? { kind: 'delivered', value: signals.get(key) } : undefined),
  };

  // Model-callable post_inbox must reject audience so a Task child can never lock out the Task owner.
  assert.throws(
    () => postInbox.prepareArguments({ ...baseArgs, audience: ['other'] }),
    err => err.statusCode === 400 && err.code === 'invalid_arguments' && /unknown_argument|unknown argument/i.test(JSON.stringify(err)),
  );
  assert.equal(Object.hasOwn(postInbox.parameters.properties, 'audience'), false);

  // If redaction makes a choice label exceed MAX_CHOICE_LABEL, execute refuses cleanly without parking.
  const tooLongAfterRedact = await postInbox.execute({
    ...baseArgs,
    choices: [
      { id: 'a', label: `${'a'.repeat(MAX_CHOICE_LABEL - 10)} SECRET-TOK`, recommended: true },
      { id: 'b', label: 'Keep existing' },
    ],
  }, api, {});
  assert.equal(tooLongAfterRedact.isError, true);
  assert.equal(pod.items(taskId).length, 0);

  // Valid 3-choice offer parks with redacted label and immutable offerRevision.
  const parked = await postInbox.execute({
    ...baseArgs,
    choices: [
      { id: 'a', label: 'Use SECRET-TOK path', recommended: true },
      { id: 'b', label: 'Use fallback path' },
      { id: 'c', label: 'Abort rollout' },
    ],
  }, api, {});
  assert.equal(parked.kind, 'sleep');
  const itemId = parked.checkpoint.itemId;
  const open = pod.store.openItems(pod.scope);
  assert.equal(open.length, 1);
  assert.equal(open[0].id, itemId);
  assert.equal(open[0].choices[0].label, 'Use [redacted] path');
  assert.equal(open[0].choices[0].recommended, true);
  assert.match(open[0].offerRevision, /^[0-9a-f]{64}$/);

  // Choice-less item still works identically.
  const plainTask = pod.createTask({ title: 'Plain question' });
  const plainClaim = pod.claim();
  await pod.dispatch(plainClaim);
  const plainParked = await postInbox.execute(
    baseArgs,
    {
      taskId: plainTask,
      conversationId: pod.document(plainTask).conversationId,
      now: () => pod.clock.now,
      commit: pod.harness.commit,
      readSignal: async () => undefined,
    },
    {},
  );
  assert.equal(plainParked.kind, 'sleep');
  const plainItem = pod.store.openItems(pod.scope).find(entry => entry.id === plainParked.checkpoint.itemId);
  assert.equal(plainItem.choices, undefined);
});

test('immutable offerRevision binding and explicit supersession/withdrawal refuse stale revisions with 409', () => {
  const db = new DatabaseSync(':memory:');
  const store = openTaskStore(db);
  try {
    const first = createAdmittedTask(store, { key: 'sup-1' });
    const parked = store.park({
      ...first,
      kind: 'question',
      title: 'Pick target',
      body: 'Original body',
      choices: TWO_CHOICES,
      key: 'park-1',
      now: T0 + 10,
    });
    assert.match(parked.offerRevision, /^[0-9a-f]{64}$/);

    // Independently verify offerRevision matches the exact bound inputs.
    const storedRow = store.inboxItem(parked.itemId);
    const bodyDigest = createHash('sha256').update(storedRow.body, 'utf8').digest('hex');
    const expectedRev = computeOfferRevision({
      taskId: first.taskId,
      itemId: parked.itemId,
      executionId: first.executionId,
      kind: 'question',
      title: 'Pick target',
      bodyDigest,
      choices: parked.choices,
      audience: ['owner'],
      author: 'canary',
    });
    assert.equal(parked.offerRevision, expectedRev);

    // Wrong offerRevision OR omitting offerRevision on a typed-choice offer (both submit and decline) is refused 409 offer_revision_mismatch.
    assert.throws(
      () => store.respond('scope', parked.itemId, null, T0 + 20, {
        offerRevision: '0'.repeat(64),
        actor: 'owner',
      }),
      err => err.statusCode === 409 && err.code === 'offer_revision_mismatch',
    );
    assert.throws(
      () => store.respond('scope', parked.itemId, undefined, T0 + 21, {
        choiceId: 'use_blue',
        actor: 'owner',
      }),
      err => err.statusCode === 409 && err.code === 'offer_revision_mismatch',
    );
    assert.throws(
      () => store.respond('scope', parked.itemId, null, T0 + 22, {
        decline: true,
        actor: 'owner',
      }),
      err => err.statusCode === 409 && err.code === 'offer_revision_mismatch',
    );
    assert.equal(store.inboxItem(parked.itemId).status, 'open');

    // Supersede the open offer with an updated one: a fresh immutable row, so the replaced offer keeps every field it was
    // recorded with and the revision it carried is refused from then on.
    const replacement = store.supersedeOffer({
      scope: 'scope',
      taskId: first.taskId,
      itemId: parked.itemId,
      kind: 'question',
      title: 'Pick updated target',
      body: 'Updated body',
      choices: THREE_CHOICES,
      key: 'sup-offer-1',
      now: T0 + 30,
    });
    assert.notEqual(replacement.itemId, parked.itemId, 'a replacement is a fresh row, never a rewritten offer');
    assert.equal(replacement.supersededItemId, parked.itemId);
    assert.notEqual(replacement.offerRevision, parked.offerRevision);
    const replacedRow = store.inboxItem(parked.itemId);
    assert.equal(replacedRow.status, 'fenced');
    assert.equal(replacedRow.superseded_by, replacement.itemId);
    assert.equal(replacedRow.title, 'Pick target', 'the replaced offer keeps its own words');
    assert.equal(replacedRow.offer_revision, parked.offerRevision, 'and the revision it was made with');
    assert.deepEqual(store.inboxReceipts(parked.itemId).map(row => row.status), ['fenced']);
    const freshRow = store.inboxItem(replacement.itemId);
    assert.equal(freshRow.status, 'open');
    assert.equal(freshRow.title, 'Pick updated target');
    assert.equal(freshRow.offer_revision, replacement.offerRevision);
    // The wait never moved: the replacement is a new row that inherited the item the parked child sleeps on, and the
    // ledger's resume anchor names the offer a decision currently resolves.
    assert.equal(freshRow.wait_item_id, parked.itemId);
    assert.equal(store.task(first.taskId).resume_item_id, replacement.itemId);
    assert.equal(store.task(first.taskId).status, 'waiting');

    // A decision that names the replaced item is refused whatever it carries - the old revision, a decline, or the free
    // text of a client that predates offers - because that row is fenced and nothing rewrites it.
    assert.throws(
      () => store.respond('scope', parked.itemId, undefined, T0 + 40, {
        choiceId: 'use_blue',
        offerRevision: parked.offerRevision,
        actor: 'owner',
      }),
      err => err.statusCode === 409 && err.code === 'offer_superseded',
    );
    assert.throws(
      () => store.respond('scope', parked.itemId, null, T0 + 41, { decline: true, actor: 'owner' }),
      err => err.statusCode === 409 && err.code === 'offer_superseded',
    );
    assert.throws(
      () => store.respond('scope', parked.itemId, 'Ship the old plan', T0 + 42, { actor: 'owner' }),
      err => err.statusCode === 409 && err.code === 'offer_superseded',
    );
    // The replacement's own revision is the only one that answers it.
    assert.throws(
      () => store.respond('scope', replacement.itemId, undefined, T0 + 43, {
        choiceId: 'opt_b',
        offerRevision: parked.offerRevision,
        actor: 'owner',
      }),
      err => err.statusCode === 409 && err.code === 'offer_revision_mismatch',
    );
    // A replaced (as opposed to withdrawn) offer is closed for good: it is not replaced a second time.
    assert.throws(
      () => store.supersedeOffer({
        scope: 'scope', taskId: first.taskId, itemId: parked.itemId, kind: 'question',
        title: 'Again', body: 'Again', choices: TWO_CHOICES, key: 'sup-offer-again', now: T0 + 44,
      }),
      err => err.statusCode === 409 && err.code === 'offer_superseded',
    );

    // Responding with the replacement's current offerRevision succeeds.
    const accepted = store.respond('scope', replacement.itemId, 'Approved B', T0 + 50, {
      choiceId: 'opt_b',
      offerRevision: replacement.offerRevision,
      actor: 'owner',
    });
    assert.equal(accepted.status, 'answered');
    assert.equal(accepted.choiceId, 'opt_b');
    assert.equal(accepted.offerRevision, replacement.offerRevision);

    // Explicit withdrawOffer marks an open item fenced and blocks late responses 409.
    store.cancel('scope', first.taskId, T0 + 60);
    const second = createAdmittedTask(store, { key: 'withdraw-1', now: T0 + 100 });
    const parked2 = store.park({
      ...second,
      kind: 'report',
      title: 'Withdraw me',
      body: 'Body',
      choices: TWO_CHOICES,
      key: 'park-2',
      now: T0 + 110,
    });
    const withdrawn = store.withdrawOffer({
      scope: 'scope',
      itemId: parked2.itemId,
      reason: 'Context changed',
      now: T0 + 120,
    });
    assert.equal(withdrawn.status, 'fenced');
    assert.equal(withdrawn.supersededBy, 'withdrawn');
    assert.throws(
      () => store.respond('scope', parked2.itemId, undefined, T0 + 130, {
        choiceId: 'use_blue',
        offerRevision: parked2.offerRevision,
        actor: 'owner',
      }),
      err => err.statusCode === 409 && err.code === 'offer_superseded',
    );
  } finally {
    db.close();
  }
});

test('a withdrawn wait keeps its anchor: fresh immutable replacements, stale replies refused, one resume on consent', () => {
  const db = new DatabaseSync(':memory:');
  const store = openTaskStore(db);
  try {
    const ctx = createAdmittedTask(store, { key: 'withdraw-recover', now: T0 + 400 });
    const parked = store.park({
      ...ctx, kind: 'question', title: 'Which target?', body: 'Pick.', choices: TWO_CHOICES, key: 'park-wr', now: T0 + 401,
    });
    const withdrawnRevision = parked.offerRevision;
    const withdrawn = store.withdrawOffer({
      scope: 'scope', itemId: parked.itemId, reason: 'Context changed', now: T0 + 402,
    });
    assert.equal(withdrawn.supersededBy, 'withdrawn');
    // A withdrawal is not approval and not a decision: the Task still waits, nothing resumes, and no answer is invented.
    const withDrawnTask = store.task(ctx.taskId);
    assert.equal(withDrawnTask.status, 'waiting');
    assert.equal(withDrawnTask.context, null);
    assert.equal(withDrawnTask.resume_item_id, null);
    assert.equal(store.claim(T0 + 403), undefined, 'a withdrawn wait is not claimable work');
    assert.deepEqual(store.inboxReceipts(parked.itemId).map(row => row.status), ['fenced']);
    assert.equal(store.inboxWaitOffer(parked.itemId).id, parked.itemId, 'a withdrawn wait with no replacement is itself');

    const replacementArgs = {
      scope: 'scope', taskId: ctx.taskId, itemId: parked.itemId, executionId: ctx.executionId,
      submissionId: ctx.submissionId, kind: 'question', title: 'Which target now?',
      body: 'Pick the current one.', choices: THREE_CHOICES, key: 'recover-1', now: T0 + 410,
    };
    const replacement = store.supersedeOffer(replacementArgs);
    assert.equal(replacement.recoveredFrom, 'withdrawn');
    assert.notEqual(replacement.offerRevision, withdrawnRevision);
    // The replacement is a fresh row, and the wait it belongs to is the one the parked child sleeps on: it inherits that
    // item as its anchor, while the ledger's resume anchor names the current offer.
    assert.notEqual(replacement.itemId, parked.itemId, 'the replacement is a fresh row, not a rewritten offer');
    assert.equal(replacement.supersededItemId, parked.itemId);
    const freshOffer = store.inboxItem(replacement.itemId);
    assert.equal(freshOffer.status, 'open');
    assert.equal(freshOffer.title, 'Which target now?');
    assert.equal(freshOffer.offer_revision, replacement.offerRevision);
    assert.equal(freshOffer.wait_item_id, parked.itemId, 'the replacement inherits the wait the child is parked on');
    const recoveredLedger = store.task(ctx.taskId);
    assert.equal(recoveredLedger.status, 'waiting', 'issuing an offer is not a decision');
    assert.equal(recoveredLedger.execution_kind, 'resume');
    assert.equal(recoveredLedger.resume_item_id, replacement.itemId, 'the ledger names the current offer');
    assert.equal(store.claim(T0 + 411), undefined, 'a replacement offers input; it does not resume the Task');

    // The withdrawal is history: no field of that row was rewritten and the replacement added no receipt to it.
    const withdrawnRow = store.inboxItem(parked.itemId);
    assert.equal(withdrawnRow.status, 'fenced');
    assert.equal(withdrawnRow.superseded_by, 'withdrawn');
    assert.equal(withdrawnRow.receipt_id, withdrawn.receiptId);
    assert.equal(withdrawnRow.title, 'Which target?');
    assert.equal(withdrawnRow.offer_revision, withdrawnRevision);
    assert.equal(withdrawnRow.responder_actor, 'canary', 'the withdrawal keeps the actor that retired it');
    assert.equal(withdrawnRow.responder_kind, 'agent');
    const receipts = store.inboxReceipts(parked.itemId);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].receipt_id, withdrawn.receiptId);
    assert.equal(receipts[0].status, 'fenced');
    assert.equal(receipts[0].response, 'Context changed');
    assert.equal(receipts[0].offer_revision, withdrawnRevision);

    // A reply that names the withdrawn offer is stale whatever it carries - its revision, a decline, or the free text of a
    // client that predates offers - and it changes nothing.
    for (const [label, answer, opts] of [
      ['the withdrawn revision', undefined, { choiceId: 'use_blue', offerRevision: withdrawnRevision, actor: 'owner' }],
      ['a decline', null, { decline: true, actor: 'owner' }],
      ['free text', 'Go with the old plan', { actor: 'owner' }],
    ]) {
      assert.throws(
        () => store.respond('scope', parked.itemId, answer, T0 + 420, opts),
        err => err.statusCode === 409 && err.code === 'offer_superseded',
        label,
      );
    }
    assert.equal(store.inboxItem(parked.itemId).status, 'fenced');
    assert.equal(store.inboxItem(replacement.itemId).status, 'open');

    // A replay of the replacement is its receipt: same item, same revision, nothing written.
    assert.deepEqual(store.supersedeOffer({ ...replacementArgs, now: T0 + 421 }), replacement);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM task_inbox_items WHERE task_id=?').get(ctx.taskId).c, 2);

    // A second replacement (A -> B -> C) is another fresh row: one wait, one anchor inherited through the chain, one open
    // item, and every replaced offer keeps its own immutable record.
    const secondArgs = {
      ...replacementArgs, itemId: replacement.itemId, title: 'Which target, finally?', key: 'recover-2', now: T0 + 422,
    };
    const second = store.supersedeOffer(secondArgs);
    assert.notEqual(second.itemId, replacement.itemId);
    assert.equal(store.inboxItem(second.itemId).wait_item_id, parked.itemId, 'the whole chain is one wait');
    assert.equal(store.inboxItem(replacement.itemId).status, 'fenced');
    assert.equal(store.inboxItem(replacement.itemId).superseded_by, second.itemId);
    assert.deepEqual(store.inboxReceipts(replacement.itemId).map(row => row.status), ['fenced']);
    assert.equal(store.task(ctx.taskId).resume_item_id, second.itemId);
    // The ledger's own translation of that one wait: every id in the chain resolves to the offer it stands behind, which is
    // what a delivery records and what Pi's park marker is read as.
    assert.equal(store.inboxWaitOffer(parked.itemId).id, second.itemId);
    assert.equal(store.inboxWaitOffer(replacement.itemId).id, second.itemId);
    assert.equal(store.inboxWaitOffer(second.itemId).id, second.itemId);
    // Neither earlier offer answers the current one: B's revision is stale on C, and B's row is closed.
    assert.throws(
      () => store.respond('scope', second.itemId, undefined, T0 + 423, {
        choiceId: 'opt_b', offerRevision: replacement.offerRevision, actor: 'owner',
      }),
      err => err.statusCode === 409 && err.code === 'offer_revision_mismatch',
    );
    assert.throws(
      () => store.respond('scope', replacement.itemId, 'Approved B', T0 + 424, {
        choiceId: 'opt_b', offerRevision: replacement.offerRevision, actor: 'owner',
      }),
      err => err.statusCode === 409 && err.code === 'offer_superseded',
    );
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM task_inbox_items WHERE task_id=? AND status='open'").get(ctx.taskId).c, 1);

    // Consent is the owner's answer to the current offer, and it resumes the same execution exactly once.
    const accepted = store.respond('scope', second.itemId, 'Approved C', T0 + 430, {
      choiceId: 'opt_c', offerRevision: second.offerRevision, actor: 'owner', actorKind: 'human',
    });
    assert.equal(accepted.status, 'answered');
    assert.equal(accepted.choiceId, 'opt_c');
    const claimed = store.claim(T0 + 431);
    assert.equal(claimed.id, ctx.taskId);
    assert.equal(claimed.execution_id, ctx.executionId);
    assert.equal(claimed.execution_kind, 'resume');
    assert.equal(claimed.resume_item_id, second.itemId, 'the resume delivers to the offer that was answered');
    assert.equal(store.claim(T0 + 432), undefined, 'one answer is one resume');
    // The delivery is receipted against the offer the ledger stood behind; the offers it replaced were never delivered.
    assert.equal(store.recordAdmission({
      taskId: ctx.taskId, executionId: ctx.executionId, submissionId: 'sub-wr-resume', itemId: second.itemId, now: T0 + 433,
    }), true);
    assert.equal(store.inboxItem(second.itemId).delivered_at !== null, true);
    assert.equal(store.inboxItem(replacement.itemId).delivered_at, null);
    assert.equal(store.inboxItem(parked.itemId).delivered_at, null);

    // Scope and identity are the ledger's: a foreign or missing scope, or another execution, cannot replace anything.
    const other = admitAnotherTask(store, { key: 'withdraw-cancel', now: T0 + 500 });
    const otherParked = store.park({
      ...other, kind: 'report', title: 'Cancel me', body: 'A report.', choices: TWO_CHOICES, key: 'park-cancel', now: T0 + 501,
    });
    store.withdrawOffer({ scope: 'scope', itemId: otherParked.itemId, reason: 'Superseded by hand', now: T0 + 502 });
    const otherArgs = {
      scope: 'scope', taskId: other.taskId, itemId: otherParked.itemId, executionId: other.executionId,
      submissionId: other.submissionId, kind: 'report', title: 'Cancel me, again', body: 'A report.', choices: TWO_CHOICES,
      key: 'recover-cancel', now: T0 + 510,
    };
    assert.throws(() => store.supersedeOffer({ ...otherArgs, scope: 'other-scope' }), err => err.statusCode === 404);
    assert.throws(() => store.supersedeOffer({ ...otherArgs, scope: undefined }), err => err.statusCode === 404);
    assert.throws(
      () => store.supersedeOffer({ ...otherArgs, executionId: 'f'.repeat(32) }),
      err => err.statusCode === 409,
    );
    assert.equal(store.inboxItem(otherParked.itemId).status, 'fenced', 'a refused replacement leaves the withdrawal alone');

    // Cancellation is the owner's decision, and a cancelled Task is not reopened by a replacement.
    store.cancel('scope', other.taskId, T0 + 520);
    assert.throws(
      () => store.supersedeOffer({ ...otherArgs, now: T0 + 521 }),
      err => err.statusCode === 409,
    );
    assert.equal(store.inboxItem(otherParked.itemId).status, 'fenced');
    assert.equal(store.inboxReceipts(otherParked.itemId).length, 1);
    assert.equal(store.task(other.taskId).status, 'cancelled');
  } finally {
    db.close();
  }
});

test('a choice-less offer keeps free-text decisions optional in revision, and a supplied revision must match', () => {
  const db = new DatabaseSync(':memory:');
  const store = openTaskStore(db);
  try {
    const ctx = createAdmittedTask(store, { key: 'free-text', now: T0 + 600 });
    const parked = store.park({
      ...ctx, kind: 'report', title: 'Review this', body: 'A report.', key: 'park-free', now: T0 + 601,
    });
    assert.equal(parked.choices, undefined);
    assert.match(parked.offerRevision, /^[0-9a-f]{64}$/);
    // The revision is optional for a free-text decision: a client that predates offers still answers.
    const answered = store.respond('scope', parked.itemId, 'Looks right', T0 + 602, { actor: 'owner', actorKind: 'human' });
    assert.equal(answered.status, 'answered');
    assert.equal(store.inboxReceipts(parked.itemId)[0].offer_revision, parked.offerRevision);

    const second = admitAnotherTask(store, { key: 'free-text-2', now: T0 + 610 });
    const secondParked = store.park({
      ...second, kind: 'report', title: 'Review that', body: 'Another report.', key: 'park-free-2', now: T0 + 611,
    });
    // A supplied revision is still binding on any offer, choice-less included.
    assert.throws(
      () => store.respond('scope', secondParked.itemId, 'Looks right', T0 + 612, {
        actor: 'owner', actorKind: 'human', offerRevision: '0'.repeat(64),
      }),
      err => err.statusCode === 409 && err.code === 'offer_revision_mismatch',
    );
    assert.equal(store.inboxItem(secondParked.itemId).status, 'open');
    const matched = store.respond('scope', secondParked.itemId, 'Looks right', T0 + 613, {
      actor: 'owner', actorKind: 'human', offerRevision: secondParked.offerRevision,
    });
    assert.equal(matched.status, 'answered');
    assert.equal(matched.offerRevision, secondParked.offerRevision);

    // The optional revision is safe only because a replaced offer is a closed row: a revision-less answer has no digest to
    // disagree with, so the row itself is what refuses it. A client that predates offers answering the offer it was shown,
    // after a replacement, is refused - not silently applied to the newer one.
    const third = admitAnotherTask(store, { key: 'free-text-3', now: T0 + 620 });
    const originalOffer = store.park({
      ...third, kind: 'report', title: 'Review the first draft', body: 'A first report.', key: 'park-free-orig', now: T0 + 621,
    });
    const changedOffer = store.supersedeOffer({
      scope: 'scope', taskId: third.taskId, itemId: originalOffer.itemId, kind: 'report',
      title: 'Review the second draft', body: 'A second report.', key: 'supersede-free', now: T0 + 622,
    });
    assert.notEqual(changedOffer.itemId, originalOffer.itemId);
    assert.equal(store.inboxItem(changedOffer.itemId).wait_item_id, originalOffer.itemId);
    assert.throws(
      () => store.respond('scope', originalOffer.itemId, 'The first draft is fine', T0 + 623, { actor: 'owner', actorKind: 'human' }),
      err => err.statusCode === 409 && err.code === 'offer_superseded',
      'a revision-less answer to the replaced free-text offer is refused',
    );
    assert.throws(
      () => store.respond('scope', originalOffer.itemId, null, T0 + 624, { decline: true, actor: 'owner', actorKind: 'human' }),
      err => err.statusCode === 409 && err.code === 'offer_superseded',
      'and so is a revision-less decline',
    );
    assert.equal(store.inboxItem(changedOffer.itemId).status, 'open');
    const changed = store.respond('scope', changedOffer.itemId, 'The second draft is better', T0 + 625, {
      actor: 'owner', actorKind: 'human',
    });
    assert.equal(changed.status, 'answered');
    assert.equal(changed.offerRevision, changedOffer.offerRevision);
  } finally {
    db.close();
  }
});

test('atomic first-valid-response-wins, idempotent retry, audience/membership, and self-approval guards', () => {
  const db = new DatabaseSync(':memory:');
  const store = openTaskStore(db);
  try {
    const task = createAdmittedTask(store, { key: 'race-1' });
    const parked = store.park({
      ...task,
      kind: 'question',
      title: 'Approve migration?',
      body: 'Choose strategy.',
      choices: TWO_CHOICES,
      audience: ['owner', 'coowner'],
      author: 'canary',
      key: 'park-race',
      now: T0 + 10,
    });

    // Self-approval: agent actor matching offer_author (even if added to audience!) is refused 403.
    const selfTask = createAdmittedTask(store, { key: 'self-1', now: T0 + 20 });
    const selfParked = store.park({
      ...selfTask,
      kind: 'question',
      title: 'Self approve?',
      body: 'Body',
      choices: TWO_CHOICES,
      audience: ['owner', 'canary'],
      author: 'canary',
      key: 'park-self',
      now: T0 + 25,
    });
    assert.throws(
      () => store.respond('scope', selfParked.itemId, undefined, T0 + 30, {
        choiceId: 'use_blue',
        offerRevision: selfParked.offerRevision,
        actor: 'canary',
        actorKind: 'agent',
      }),
      err => err.statusCode === 403 && err.code === 'self_approval_forbidden',
    );

    // Unauthorized actor outside audience is refused 403.
    assert.throws(
      () => store.respond('scope', parked.itemId, undefined, T0 + 30, {
        choiceId: 'use_blue',
        offerRevision: parked.offerRevision,
        actor: 'stranger',
        actorKind: 'human',
      }),
      err => err.statusCode === 403 && err.code === 'unauthorized_actor',
    );

    // Revoked membership is refused 403 even if actor is listed in offer_audience.
    assert.throws(
      () => store.respond('scope', parked.itemId, undefined, T0 + 35, {
        choiceId: 'use_blue',
        offerRevision: parked.offerRevision,
        actor: 'coowner',
        actorKind: 'human',
        activeOwners: new Set(['owner']),
      }),
      err => err.statusCode === 403 && err.code === 'membership_revoked',
    );

    // Missing or invalid choiceId on a typed-choice item is refused 400.
    assert.throws(
      () => store.respond('scope', parked.itemId, 'Free text only', T0 + 36, {
        offerRevision: parked.offerRevision,
        actor: 'owner',
      }),
      err => err.statusCode === 400,
    );
    assert.throws(
      () => store.respond('scope', parked.itemId, undefined, T0 + 37, {
        choiceId: 'nonexistent',
        offerRevision: parked.offerRevision,
        actor: 'owner',
      }),
      err => err.statusCode === 400,
    );

    // First valid responder wins atomically; second conflicting responder gets 409.
    const firstReceipt = store.respond('scope', parked.itemId, 'Go ahead', T0 + 40, {
      choiceId: 'use_canary',
      offerRevision: parked.offerRevision,
      actor: 'owner',
      actorKind: 'human',
      activeOwners: new Set(['owner', 'coowner']),
    });
    assert.equal(firstReceipt.status, 'answered');
    assert.equal(firstReceipt.choiceId, 'use_canary');
    assert.equal(firstReceipt.actor, 'owner');
    assert.equal(firstReceipt.actorKind, 'human');
    assert.ok(firstReceipt.receiptId);

    // Conflicting second responder (`coowner`) or different choice gets 409.
    assert.throws(
      () => store.respond('scope', parked.itemId, 'Go ahead', T0 + 41, {
        choiceId: 'use_canary',
        offerRevision: parked.offerRevision,
        actor: 'coowner',
        actorKind: 'human',
      }),
      err => err.statusCode === 409,
    );
    assert.throws(
      () => store.respond('scope', parked.itemId, 'Go ahead', T0 + 42, {
        choiceId: 'use_blue',
        offerRevision: parked.offerRevision,
        actor: 'owner',
        actorKind: 'human',
      }),
      err => err.statusCode === 409,
    );

    // Identical retry returns the exact original receipt without creating a duplicate receipt or event.
    const retryReceipt = store.respond('scope', parked.itemId, 'Go ahead', T0 + 999, {
      choiceId: 'use_canary',
      offerRevision: parked.offerRevision,
      actor: 'owner',
      actorKind: 'human',
    });
    assert.deepEqual(retryReceipt, firstReceipt);
    assert.equal(store.inboxReceipts(parked.itemId).length, 1);
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM task_events WHERE task_id=? AND kind='response'").get(task.taskId).n,
      1,
    );

    // Task detail (#104) projects choices, offerRevision, offerAuthor, decision + receipt + execution.
    const detail = store.get('scope', task.taskId, T0 + 1000);
    assert.equal(detail.activeItem.offerRevision, parked.offerRevision);
    assert.equal(detail.activeItem.offerAuthor, 'canary');
    assert.deepEqual(detail.activeItem.choices, parked.choices);
    assert.deepEqual(detail.activeItem.decision, {
      choiceId: 'use_canary',
      actor: 'owner',
      actorKind: 'human',
      receiptId: firstReceipt.receiptId,
      offerRevision: parked.offerRevision,
      respondedAt: firstReceipt.respondedAt,
      executionId: task.executionId,
    });
  } finally {
    db.close();
  }
});

test('crash between recording decision and resume delivery repairs cleanly with zero duplicate effect', async t => {
  const pod = await createTaskPod(t, { ledger: 'file' });
  const taskId = pod.createTask({ title: 'Crash resume' });
  const claimed = pod.claim();
  await pod.dispatch(claimed);

  const postInbox = pod.tasks.worker.tools.find(tool => tool.name === 'post_inbox');
  const conversationId = pod.document(taskId).conversationId;
  const signals = new Map();
  const api = {
    taskId,
    conversationId,
    now: () => pod.clock.now,
    commit: pod.harness.commit,
    readSignal: async (_def, key) => (signals.has(key) ? { kind: 'delivered', value: signals.get(key) } : undefined),
  };

  const sleepResult = await postInbox.execute({
    kind: 'question',
    title: 'Choose deploy mode',
    body: 'Choose between blue/green and canary.',
    choices: TWO_CHOICES,
  }, api, {});
  assert.equal(sleepResult.kind, 'sleep');
  const itemId = sleepResult.checkpoint.itemId;
  const openItem = pod.store.openItems(pod.scope)[0];

  const receipt = pod.store.respond(pod.scope, itemId, 'Ship canary', pod.clock.now + 100, {
    choiceId: 'use_canary',
    offerRevision: openItem.offerRevision,
    actor: 'owner',
  });
  assert.equal(pod.row(taskId).status, 'queued');
  assert.equal(pod.row(taskId).execution_kind, 'resume');
  assert.equal(pod.store.inboxItem(itemId).delivered_at, null);

  // Crash the ledger handle before resume is claimed/delivered, then restart.
  pod.die();
  pod.restart();

  // After restart, response and receipt remain intact; retrying the same decision returns the original receipt without double-queueing.
  assert.deepEqual(
    pod.store.respond(pod.scope, itemId, 'Ship canary', pod.clock.now + 200, {
      choiceId: 'use_canary',
      offerRevision: openItem.offerRevision,
      actor: 'owner',
    }),
    receipt,
  );
  assert.equal(pod.store.inboxReceipts(itemId).length, 1);

  const resumedClaim = pod.store.claim(pod.clock.now + 300);
  assert.equal(resumedClaim.id, taskId);
  assert.equal(resumedClaim.execution_id, claimed.execution_id);
  assert.equal(resumedClaim.execution_kind, 'resume');
  assert.equal(
    pod.store.recordAdmission({
      taskId,
      executionId: claimed.execution_id,
      submissionId: 'sub-resume-1',
      itemId,
      now: pod.clock.now + 300,
    }),
    true,
  );

  // Signal delivered to the parked post_inbox call carries full decision metadata.
  signals.set(itemId, {
    status: 'answered',
    choiceId: 'use_canary',
    offerRevision: openItem.offerRevision,
    receiptId: receipt.receiptId,
    actor: 'owner',
    actorKind: 'human',
    response: 'Ship canary',
  });
  const postInboxAfterRestart = pod.tasks.worker.tools.find(tool => tool.name === 'post_inbox');
  const woken = await postInboxAfterRestart.execute({
    kind: 'question',
    title: 'Choose deploy mode',
    body: 'Choose between blue/green and canary.',
    choices: TWO_CHOICES,
  }, api, {});
  assert.equal(woken.isError, false);
  const parsedToolResult = JSON.parse(woken.output[0].text);
  assert.deepEqual(parsedToolResult, {
    itemId,
    status: 'answered',
    choiceId: 'use_canary',
    offerRevision: openItem.offerRevision,
    receiptId: receipt.receiptId,
    actor: 'owner',
    actorKind: 'human',
    response: 'Ship canary',
  });
});

test('decision resume respects #99 maxRunningTasks capacity without bypassing slot limits', () => {
  const db = new DatabaseSync(':memory:');
  const store = openTaskStore(db, { maxRunningTasks: 1 });
  try {
    const first = createAdmittedTask(store, { key: 'cap-1', now: T0 });
    const parked = store.park({
      ...first,
      kind: 'question',
      title: 'Pick one',
      body: 'Body',
      choices: TWO_CHOICES,
      key: 'cap-park',
      now: T0 + 10,
    });
    assert.equal(store.task(first.taskId).slot_held, 0);

    // Another Task takes the single execution slot.
    const holder = createAdmittedTask(store, { key: 'cap-holder', now: T0 + 20 });
    assert.equal(store.task(holder.taskId).slot_held, 1);

    // Accepting a typed decision queues the Task with slot_held=0 and does NOT bypass maxRunningTasks=1.
    const receipt = store.respond('scope', parked.itemId, undefined, T0 + 30, {
      choiceId: 'use_blue',
      offerRevision: parked.offerRevision,
      actor: 'owner',
    });
    assert.equal(receipt.taskStatus, 'queued');
    assert.equal(store.task(first.taskId).status, 'queued');
    assert.equal(store.task(first.taskId).slot_held, 0);
    assert.equal(store.claim(T0 + 40), undefined, 'capacity=1 blocks resume claim while holder runs');

    // Once holder finishes, resume claim succeeds and reuses the same execution.
    store.acceptFinish({ taskId: holder.taskId, executionId: holder.executionId, summary: 'done', key: 'cap-fin', submissionId: holder.submissionId, now: T0 + 50 });
    store.settle({ taskId: holder.taskId, executionId: holder.executionId, outcome: 'done', summary: 'done', key: 'cap-settle', submissionId: holder.submissionId, now: T0 + 50 });
    const resumed = store.claim(T0 + 60);
    assert.equal(resumed.id, first.taskId);
    assert.equal(resumed.execution_kind, 'resume');
    assert.equal(resumed.slot_held, 1);
  } finally {
    db.close();
  }
});

test('relay and worker enforce exact-action x-manolo-approval signing and project #104 detail + Inbox', { timeout: 60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'manolo-typed-inbox-http-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const workerData = join(root, 'worker');
  const relayData = join(root, 'relay');
  await mkdir(workerData, { recursive: true });
  await mkdir(relayData, { recursive: true });
  const relayConfig = join(root, 'relay.json');
  const agentToken = randomBytes(24).toString('hex');
  const password = randomBytes(24).toString('hex');
  const basic = `Basic ${Buffer.from(`owner:${password}`).toString('base64')}`;

  // Seed both a typed-choice Task and a choice-less Task in the worker's SQLite ledger.
  const store = openTaskStore(new DatabaseSync(join(workerData, 'harness.sqlite')));
  const scope = createHash('sha256').update(JSON.stringify(['web-session', 'owner', 'canary'])).digest('hex');
  const task = store.create({
    owner: 'owner',
    agent: 'canary',
    scope,
    originTurnId: 'turn-origin',
    title: 'Choose release target',
    input: 'Pick release target',
    key: 'http-create-1',
    now: T0,
  });
  const claimed = store.claim(T0);
  store.recordAdmission({ taskId: task.id, executionId: claimed.execution_id, submissionId: 'sub-http-1', now: T0 });
  const parked = store.park({
    taskId: task.id,
    executionId: claimed.execution_id,
    kind: 'question',
    title: 'Which release target?',
    body: '## Options\n\nPick one target.',
    choices: TWO_CHOICES,
    key: 'http-park-1',
    submissionId: 'sub-http-1',
    now: T0 + 100,
  });
  const plainTask = store.create({
    owner: 'owner',
    agent: 'canary',
    scope,
    originTurnId: 'turn-origin-2',
    title: 'Plain question',
    input: 'Answer plain question',
    key: 'http-create-plain',
    now: T0 + 1,
  });
  const plainClaimed = store.claim(T0 + 1);
  store.recordAdmission({ taskId: plainTask.id, executionId: plainClaimed.execution_id, submissionId: 'sub-http-plain', now: T0 + 1 });
  const plainParked = store.park({
    taskId: plainTask.id,
    executionId: plainClaimed.execution_id,
    kind: 'question',
    title: 'Plain prompt?',
    body: 'Answer plainly.',
    key: 'http-park-plain',
    submissionId: 'sub-http-plain',
    now: T0 + 101,
  });
  store.db.close();

  const start = async (file, env) => {
    const child = spawn(process.execPath, [file], {
      env: { PATH: process.env.PATH, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    child.stdout.setEncoding('utf8').on('data', c => { logs += c; });
    child.stderr.setEncoding('utf8').on('data', c => { logs += c; });
    const closed = once(child, 'exit');
    t.after(async () => {
      if (child.exitCode === null) child.kill('SIGKILL');
      await closed.catch(() => {});
    });
    return {
      logs: () => logs,
      port: async re => until(() => {
        assert.equal(child.exitCode, null, logs);
        return Number(re.exec(logs)?.[1]) || undefined;
      }, `${file} listen`),
    };
  };

  const worker = await start(workerPath, {
    ...workerEnv(['owner']),
    MANOLO_DATA_DIR: workerData,
    MANOLO_MODE: 'fixture',
    MANOLO_AGENT_ID: 'canary',
    MANOLO_AGENT_TOKEN: agentToken,
    MANOLO_CODING_TOOLS: '0',
    MANOLO_TASK_TICK_MS: '0',
    MANOLO_INBOX_DRAIN_MS: '0',
    PORT: '0',
  });
  const workerPort = await worker.port(/Manolo worker listening on (\d+)/);
  const workerBase = `http://127.0.0.1:${workerPort}`;

  await writeFile(relayConfig, JSON.stringify({
    agents: { canary: { url: workerBase, tokenEnv: 'CANARY_TOKEN' } },
    owners: { owner: { agent: 'canary', passwordEnv: 'OWNER_PASSWORD' } },
    routes: [],
    inbox: [],
  }));

  const relay = await start(relayPath, {
    ...RELAY_ENV,
    MANOLO_RELAY_CONFIG: relayConfig,
    MANOLO_DATA_DIR: relayData,
    MANOLO_DEMO: '1',
    MANOLO_COOKIE_SECURE: '0',
    MANOLO_WORK_SESSION_AGENT: 'canary',
    CANARY_TOKEN: agentToken,
    OWNER_PASSWORD: password,
    PORT: '0',
    MANOLO_INTERNAL_PORT: '0',
  });
  const relayPort = await relay.port(/web listening on .*:(\d+)/);
  const relayBase = `http://127.0.0.1:${relayPort}`;

  // 1. Direct worker calls without x-manolo-approval (on both typed-choice AND choice-less items), or with tampered-digest/forged-actor approval, are refused 403.
  const respondPath = `/v1/tasks/${task.id}/inbox/${parked.itemId}/respond`;
  const missingApproval = await fetch(`${workerBase}${respondPath}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${agentToken}`, [OWNER_HEADER]: 'owner', 'content-type': 'application/json' },
    body: JSON.stringify({ choiceId: 'use_blue', offerRevision: parked.offerRevision }),
  });
  assert.equal(missingApproval.status, 403);

  const missingPlainApproval = await fetch(`${workerBase}/v1/tasks/${plainTask.id}/inbox/${plainParked.itemId}/respond`, {
    method: 'POST',
    headers: { authorization: `Bearer ${agentToken}`, [OWNER_HEADER]: 'owner', 'content-type': 'application/json' },
    body: JSON.stringify({ answer: 'Plain response without approval' }),
  });
  assert.equal(missingPlainApproval.status, 403);

  const wrongDigestToken = authority.mintApproval({
    owner: 'owner',
    agent: 'canary',
    action: 'inbox.respond',
    digest: inboxDecisionDigest({
      taskId: task.id,
      itemId: parked.itemId,
      offerRevision: parked.offerRevision,
      action: 'answer',
      choiceId: 'use_canary',
      answer: null,
    }),
  });
  const tamperedDigest = await fetch(`${workerBase}${respondPath}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${agentToken}`,
      [OWNER_HEADER]: 'owner',
      [APPROVAL_HEADER]: wrongDigestToken,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ choiceId: 'use_blue', offerRevision: parked.offerRevision }),
  });
  assert.equal(tamperedDigest.status, 403);

  const forgedActorToken = authority.mintApproval({
    owner: 'tester',
    agent: 'canary',
    action: 'inbox.respond',
    digest: inboxDecisionDigest({
      taskId: task.id,
      itemId: parked.itemId,
      offerRevision: parked.offerRevision,
      action: 'answer',
      choiceId: 'use_blue',
      answer: null,
    }),
  });
  const forgedActor = await fetch(`${workerBase}${respondPath}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${agentToken}`,
      [OWNER_HEADER]: 'owner',
      [APPROVAL_HEADER]: forgedActorToken,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ choiceId: 'use_blue', offerRevision: parked.offerRevision }),
  });
  assert.equal(forgedActor.status, 403);

  // 2. Relay GET /api/inbox projects choices, offerRevision, offerAuthor and survives parseInbox.
  const inboxRes = await fetch(`${relayBase}/api/inbox`, { headers: { authorization: basic } });
  assert.equal(inboxRes.status, 200);
  const parsedInbox = parseInbox(await inboxRes.json());
  assert.equal(parsedInbox.taskItems.length, 2);
  const typedRow = parsedInbox.taskItems.find(item => item.id === parked.itemId);
  assert.ok(typedRow);
  assert.deepEqual(typedRow.choices, parked.choices);
  assert.equal(typedRow.offerRevision, parked.offerRevision);

  // 3. Omitting offerRevision, sending malformed offerRevision, or stale offerRevision through relay is refused.
  const missingRevChoice = await fetch(`${relayBase}/api/tasks/${task.id}/inbox/${parked.itemId}/respond`, {
    method: 'POST',
    headers: { authorization: basic, 'x-manolo-request': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ choiceId: 'use_blue' }),
  });
  const missingRevChoiceBody = await missingRevChoice.json().catch(() => ({}));
  assert.equal(missingRevChoice.status, 409, JSON.stringify(missingRevChoiceBody));
  assert.equal(missingRevChoiceBody.code, 'offer_revision_mismatch');

  const missingRevDecline = await fetch(`${relayBase}/api/tasks/${task.id}/inbox/${parked.itemId}/respond`, {
    method: 'POST',
    headers: { authorization: basic, 'x-manolo-request': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ decline: true }),
  });
  const missingRevDeclineBody = await missingRevDecline.json().catch(() => ({}));
  assert.equal(missingRevDecline.status, 409, JSON.stringify(missingRevDeclineBody));
  assert.equal(missingRevDeclineBody.code, 'offer_revision_mismatch');

  const malformedRev = await fetch(`${relayBase}/api/tasks/${task.id}/inbox/${parked.itemId}/respond`, {
    method: 'POST',
    headers: { authorization: basic, 'x-manolo-request': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ choiceId: 'use_blue', offerRevision: 'not-a-hex-digest' }),
  });
  assert.equal(malformedRev.status, 400);

  const staleRes = await fetch(`${relayBase}/api/tasks/${task.id}/inbox/${parked.itemId}/respond`, {
    method: 'POST',
    headers: { authorization: basic, 'x-manolo-request': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ choiceId: 'use_blue', offerRevision: 'f'.repeat(64) }),
  });
  const staleBody = await staleRes.json().catch(() => ({}));
  assert.equal(staleRes.status, 409, JSON.stringify(staleBody));
  assert.equal(staleBody.code, 'offer_revision_mismatch');

  // 4. Valid decision through relay mints exact-action x-manolo-approval and returns full receipt.
  const okRes = await fetch(`${relayBase}/api/tasks/${task.id}/inbox/${parked.itemId}/respond`, {
    method: 'POST',
    headers: { authorization: basic, 'x-manolo-request': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ choiceId: 'use_blue', offerRevision: parked.offerRevision, answer: 'Ship blue/green.' }),
  });
  assert.equal(okRes.status, 200);
  const receipt = await okRes.json();
  assert.equal(receipt.status, 'answered');
  assert.equal(receipt.choiceId, 'use_blue');
  assert.equal(receipt.offerRevision, parked.offerRevision);
  assert.equal(receipt.actor, 'owner');
  assert.equal(receipt.actorKind, 'human');
  assert.ok(receipt.receiptId);

  // 5. #104 Task detail via relay projects the exact offer, actor, decision, executionId, and receipt.
  const detailRes = await fetch(`${relayBase}/api/tasks/${task.id}`, { headers: { authorization: basic } });
  assert.equal(detailRes.status, 200);
  const parsedDetail = parseTaskDetail(await detailRes.json());
  assert.equal(parsedDetail.task.activeItem.offerRevision, parked.offerRevision);
  assert.deepEqual(parsedDetail.task.activeItem.decision, {
    choiceId: 'use_blue',
    actor: 'owner',
    actorKind: 'human',
    receiptId: receipt.receiptId,
    offerRevision: parked.offerRevision,
    respondedAt: receipt.respondedAt,
    executionId: claimed.execution_id,
  });

  // 6. Resolved Inbox list via relay also carries decision receipt.
  const resolvedInbox = parseInbox(await (await fetch(`${relayBase}/api/inbox`, { headers: { authorization: basic } })).json());
  assert.equal(resolvedInbox.taskItems.length, 1);
  assert.equal(resolvedInbox.resolvedTaskItems.length, 1);
  assert.equal(resolvedInbox.resolvedTaskItems[0].decision.receiptId, receipt.receiptId);
});

test('server-side audience filtering, self-approval (including different Blueprint), membership revocation, and freshness revisions in ledger', () => {
  const db = new DatabaseSync(':memory:');
  const revisions = openRevisions(db, { topics: WORKER_WORKSPACE_TOPICS });
  const feed = createRevisionFeed({ epoch: 'feed-epoch-92', topics: WORKER_WORKSPACE_TOPICS });
  const seen = [];
  const unsubscribe = feed.subscribe(event => {
    if (event.scope === 'coowner') seen.push(event);
  });
  const store = openTaskStore(db, { feed });
  try {
    const scope = createHash('sha256').update(JSON.stringify(['web-session', 'owner', 'canary'])).digest('hex');
    const coownerScope = createHash('sha256').update(JSON.stringify(['web-session', 'coowner', 'canary'])).digest('hex');
    const strangerScope = createHash('sha256').update(JSON.stringify(['web-session', 'stranger', 'canary'])).digest('hex');

    // Task 1: offer restricted to ['coowner'] (excluding Task owner 'owner'), with an attached image asset.
    const t1 = createAdmittedTask(store, { owner: 'owner', scope, key: 'aud-t1', now: T0 });
    const chartBytes = pngBytes(4, 3, [10, 120, 200]);
    const p1 = store.park({
      ...t1,
      kind: 'report',
      title: 'Coowner-only report',
      body: normaliseInboxBody('## Secret report\n\n![Chart](./chart.png)'),
      readImage: () => chartBytes,
      choices: TWO_CHOICES,
      audience: ['coowner'],
      author: 'blueprint-a',
      key: 'aud-p1',
      now: T0 + 10,
    });
    const asset1 = store.inboxBody(scope, t1.taskId, p1.itemId, { viewer: 'coowner' }).images[0].asset;

    // Legacy item (NULL offer_audience) still visible to Task owner, invisible to stranger.
    const tLegacy = admitAnotherTask(store, { owner: 'owner', scope, key: 'aud-legacy', now: T0 + 20 });
    const pLegacy = store.park({
      ...tLegacy,
      kind: 'question',
      title: 'Legacy item',
      body: 'Legacy body',
      key: 'aud-p-legacy',
      now: T0 + 21,
    });
    db.prepare('UPDATE task_inbox_items SET offer_audience=NULL WHERE id=?').run(pLegacy.itemId);

    // Owner sees legacy item only; coowner sees coowner-only item only; stranger sees neither.
    assert.deepEqual(store.openItems(scope, { viewer: 'owner' }).map(i => i.id), [pLegacy.itemId]);
    assert.deepEqual(store.openItems(coownerScope, { viewer: 'coowner' }).map(i => i.id), [p1.itemId]);
    assert.deepEqual(store.openItems(coownerScope, { viewer: 'coowner' })[0].offerAudience, ['coowner']);
    assert.deepEqual(store.openItems(strangerScope, { viewer: 'stranger' }), []);
    assert.deepEqual(store.openItemCounts(scope, { viewer: 'owner' }), { questions: 1, reports: 0 });
    assert.deepEqual(store.openItemCounts(coownerScope, { viewer: 'coowner' }), { questions: 0, reports: 1 });
    assert.deepEqual(store.openItemCounts(strangerScope, { viewer: 'stranger' }), { questions: 0, reports: 0 });

    // #104 Task detail & active list omit items outside viewer's audience.
    const detailOwner = store.get(scope, t1.taskId, T0 + 25, { viewer: 'owner' });
    assert.deepEqual(detailOwner.items, []);
    assert.equal(detailOwner.activeItem, undefined);
    assert.equal(store.active(scope, T0 + 25, { viewer: 'owner' }).find(t => t.id === t1.taskId).inboxItem, undefined);
    // Shared Inbox visibility never opens another owner's private Task trace (#66).
    assert.equal(store.get(coownerScope, t1.taskId, T0 + 25, { viewer: 'coowner' }), undefined);

    // Direct body/asset/respond for out-of-audience callers fail closed with 403 unauthorized_actor.
    for (const [viewer, viewerScope] of [['owner', scope], ['stranger', strangerScope]]) {
      assert.throws(
        () => store.inboxBody(viewerScope, t1.taskId, p1.itemId, { viewer }),
        err => err.statusCode === 403 && err.code === 'unauthorized_actor',
      );
      assert.throws(
        () => store.inboxAsset(viewerScope, t1.taskId, p1.itemId, asset1, { viewer }),
        err => err.statusCode === 403 && err.code === 'unauthorized_actor',
      );
      assert.throws(
        () => store.respond(viewerScope, p1.itemId, undefined, T0 + 30, {
          choiceId: 'use_blue', offerRevision: p1.offerRevision, actor: viewer, actorKind: 'human',
        }),
        err => err.statusCode === 403 && err.code === 'unauthorized_actor',
      );
    }

    // Legacy/default item for foreign owner still returns undefined (404) without leaking existence.
    assert.equal(store.inboxBody(strangerScope, tLegacy.taskId, pLegacy.itemId, { viewer: 'stranger' }), undefined);

    // Agent self-approval — including a DIFFERENT Blueprint — is always refused 403 self_approval_forbidden.
    const tSelf = admitAnotherTask(store, { owner: 'owner', scope, key: 'aud-self', now: T0 + 40 });
    const pSelf = store.park({
      ...tSelf,
      kind: 'question',
      title: 'Blueprint check',
      body: 'Approve?',
      choices: TWO_CHOICES,
      audience: ['owner', 'reviewer-blueprint'],
      author: 'coder-blueprint',
      key: 'aud-p-self',
      now: T0 + 41,
    });
    assert.throws(
      () => store.respond(scope, pSelf.itemId, undefined, T0 + 42, {
        choiceId: 'use_blue',
        offerRevision: pSelf.offerRevision,
        actor: 'reviewer-blueprint',
        actorKind: 'agent',
      }),
      err => err.statusCode === 403 && err.code === 'self_approval_forbidden',
    );

    // Revoking membership fails closed 403 membership_revoked across list, counts, detail, body, asset, respond.
    const activeOwners = new Set(['owner']);
    for (const fn of [
      () => store.openItems(coownerScope, { viewer: 'coowner', activeOwners }),
      () => store.resolvedItems(coownerScope, { viewer: 'coowner', activeOwners }),
      () => store.openItemCounts(coownerScope, { viewer: 'coowner', activeOwners }),
      () => store.counts(coownerScope, { viewer: 'coowner', activeOwners }),
      () => store.get(scope, t1.taskId, T0 + 45, { viewer: 'coowner', activeOwners }),
      () => store.inboxBody(coownerScope, t1.taskId, p1.itemId, { viewer: 'coowner', activeOwners }),
      () => store.inboxAsset(coownerScope, t1.taskId, p1.itemId, asset1, { viewer: 'coowner', activeOwners }),
      () => store.respond(coownerScope, p1.itemId, undefined, T0 + 45, {
        choiceId: 'use_blue', offerRevision: p1.offerRevision, actor: 'coowner', actorKind: 'human', activeOwners,
      }),
    ]) {
      assert.throws(fn, err => err.statusCode === 403 && err.code === 'membership_revoked');
    }

    // Freshness revisions bumped for coowner on park, supersedeOffer, withdrawOffer, and respond (never stranger).
    const beforeCoownerInbox = revisions.read('coowner').inbox;
    assert.ok(beforeCoownerInbox >= 1);
    assert.equal(revisions.read('stranger').inbox, 0);
    assert.ok(seen.length >= 1);

    const sup = store.supersedeOffer({
      scope, taskId: t1.taskId, itemId: p1.itemId, kind: 'report', title: 'Updated report',
      body: 'Updated body', choices: THREE_CHOICES, audience: ['coowner'], key: 'aud-sup-1', now: T0 + 50,
    });
    assert.equal(revisions.read('coowner').inbox, beforeCoownerInbox + 1);
    const withdrawn = store.withdrawOffer({ scope, itemId: sup.itemId, reason: 'Withdrawn for check', now: T0 + 55 });
    assert.equal(withdrawn.supersededBy, 'withdrawn');
    assert.equal(revisions.read('coowner').inbox, beforeCoownerInbox + 2);
    const reopened = store.supersedeOffer({
      scope, taskId: t1.taskId, itemId: sup.itemId, executionId: t1.executionId, submissionId: t1.submissionId,
      kind: 'report', title: 'Final report', body: 'Final body', choices: THREE_CHOICES, audience: ['coowner'],
      key: 'aud-sup-2', now: T0 + 60,
    });
    assert.equal(revisions.read('coowner').inbox, beforeCoownerInbox + 3);
    store.respond(coownerScope, reopened.itemId, 'Approved', T0 + 65, {
      choiceId: 'opt_b', offerRevision: reopened.offerRevision, actor: 'coowner', actorKind: 'human',
      activeOwners: new Set(['owner', 'coowner']),
    });
    assert.equal(revisions.read('coowner').inbox, beforeCoownerInbox + 4);
    assert.equal(revisions.read('stranger').inbox, 0);

    // Resolved view includes offerAudience + decision for coowner and excludes it for owner.
    const coResolved = store.resolvedItems(coownerScope, { viewer: 'coowner' });
    assert.equal(coResolved.length, 3);
    assert.deepEqual(coResolved[0].offerAudience, ['coowner']);
    assert.equal(coResolved[0].decision.actor, 'coowner');
    assert.deepEqual(store.resolvedItems(scope, { viewer: 'owner' }), []);
  } finally {
    unsubscribe();
    db.close();
  }
});

test('multi-owner worker + relay HTTP enforces audience 403, race 409, replay idempotency, offer lifecycle, membership revocation, and #66 503 outage', { timeout: 60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'manolo-inbox-audience-http-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const workerData = join(root, 'worker');
  const relayData = join(root, 'relay');
  await mkdir(workerData, { recursive: true });
  await mkdir(relayData, { recursive: true });
  const relayConfig = join(root, 'relay.json');
  const agentToken = randomBytes(24).toString('hex');
  const ownerPass = randomBytes(24).toString('hex');
  const coownerPass = randomBytes(24).toString('hex');
  const strangerPass = randomBytes(24).toString('hex');
  const authOf = (user, pass) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
  const ownerAuth = authOf('owner', ownerPass);
  const coownerAuth = authOf('coowner', coownerPass);
  const strangerAuth = authOf('stranger', strangerPass);

  const NOW = Date.now();
  const scopeOwner = createHash('sha256').update(JSON.stringify(['web-session', 'owner', 'canary'])).digest('hex');
  const store = openTaskStore(new DatabaseSync(join(workerData, 'harness.sqlite')));

  // Task 1: shared audience ['owner', 'coowner'] with PNG attachment (for race + replay + direct 403 for stranger).
  const t1 = store.create({
    owner: 'owner', agent: 'canary', scope: scopeOwner, originTurnId: 'turn-1',
    title: 'Shared migration decision', input: 'Migrate DB', key: 'http-aud-1', now: NOW,
  });
  const c1 = store.claim(NOW);
  store.recordAdmission({ taskId: t1.id, executionId: c1.execution_id, submissionId: 'sub-aud-1', now: NOW });
  const p1 = store.park({
    taskId: t1.id, executionId: c1.execution_id, submissionId: 'sub-aud-1',
    kind: 'report', title: 'Shared migration report',
    body: normaliseInboxBody('## Migration\n\n![Plan](./plan.png)'),
    readImage: () => pngBytes(4, 4, [50, 150, 90]),
    choices: TWO_CHOICES, audience: ['owner', 'coowner'], author: 'canary',
    key: 'park-aud-1', now: NOW + 10,
  });
  const asset1 = store.inboxBody(scopeOwner, t1.id, p1.itemId, { viewer: 'owner' }).images[0].asset;

  // Task 2: coowner-only on owner's Task (excludes owner & stranger).
  const t2 = store.create({
    owner: 'owner', agent: 'canary', scope: scopeOwner, originTurnId: 'turn-2',
    title: 'Coowner secret review', input: 'Secret review', key: 'http-aud-2', now: NOW + 1,
  });
  const c2 = store.claim(NOW + 1);
  store.recordAdmission({ taskId: t2.id, executionId: c2.execution_id, submissionId: 'sub-aud-2', now: NOW + 1 });
  const p2 = store.park({
    taskId: t2.id, executionId: c2.execution_id, submissionId: 'sub-aud-2',
    kind: 'report', title: 'Only coowner may see this',
    body: normaliseInboxBody('## Coowner only\n\n![Secret](./secret.png)'),
    readImage: () => pngBytes(4, 4, [200, 40, 40]),
    choices: TWO_CHOICES, audience: ['coowner'], author: 'canary',
    key: 'park-aud-2', now: NOW + 11,
  });
  const asset2 = store.inboxBody(scopeOwner, t2.id, p2.itemId, { viewer: 'coowner' }).images[0].asset;

  // Task 3: offer superseded -> replaced; Task 4: offer withdrawn.
  const t3 = store.create({
    owner: 'owner', agent: 'canary', scope: scopeOwner, originTurnId: 'turn-3',
    title: 'Superseded decision', input: 'Cutover', key: 'http-aud-3', now: NOW + 2,
  });
  const c3 = store.claim(NOW + 2);
  store.recordAdmission({ taskId: t3.id, executionId: c3.execution_id, submissionId: 'sub-aud-3', now: NOW + 2 });
  const p3 = store.park({
    taskId: t3.id, executionId: c3.execution_id, submissionId: 'sub-aud-3',
    kind: 'question', title: 'Old cutover choice', body: 'Old body', choices: TWO_CHOICES,
    audience: ['owner'], key: 'park-aud-3', now: NOW + 12,
  });
  const p3Replacement = store.supersedeOffer({
    scope: scopeOwner, taskId: t3.id, itemId: p3.itemId, executionId: c3.execution_id, submissionId: 'sub-aud-3',
    kind: 'question', title: 'New cutover choice', body: 'New body', choices: THREE_CHOICES,
    audience: ['owner'], key: 'sup-aud-3', now: NOW + 13,
  });

  const t4 = store.create({
    owner: 'owner', agent: 'canary', scope: scopeOwner, originTurnId: 'turn-4',
    title: 'Withdrawn decision', input: 'Warmup', key: 'http-aud-4', now: NOW + 3,
  });
  const c4 = store.claim(NOW + 3);
  store.recordAdmission({ taskId: t4.id, executionId: c4.execution_id, submissionId: 'sub-aud-4', now: NOW + 3 });
  const p4 = store.park({
    taskId: t4.id, executionId: c4.execution_id, submissionId: 'sub-aud-4',
    kind: 'question', title: 'Withdrawn warmup', body: 'Warmup body', choices: TWO_CHOICES,
    audience: ['owner'], key: 'park-aud-4', now: NOW + 14,
  });
  store.withdrawOffer({ scope: scopeOwner, itemId: p4.itemId, reason: 'No longer needed', now: NOW + 15 });
  store.db.close();

  const startProc = async (file, env) => {
    const child = spawn(process.execPath, [file], {
      env: { PATH: process.env.PATH, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    child.stdout.setEncoding('utf8').on('data', c => { logs += c; });
    child.stderr.setEncoding('utf8').on('data', c => { logs += c; });
    const closed = once(child, 'exit');
    const stop = async () => {
      if (child.exitCode === null) child.kill('SIGKILL');
      await closed.catch(() => {});
    };
    t.after(stop);
    return {
      stop,
      port: async re => until(() => {
        assert.equal(child.exitCode, null, logs);
        return Number(re.exec(logs)?.[1]) || undefined;
      }, `${file} listen`),
    };
  };

  let workerProc = await startProc(workerPath, {
    ...workerEnv(['owner', 'coowner', 'stranger']),
    MANOLO_DATA_DIR: workerData,
    MANOLO_MODE: 'fixture',
    MANOLO_AGENT_ID: 'canary',
    MANOLO_AGENT_TOKEN: agentToken,
    MANOLO_CODING_TOOLS: '0',
    MANOLO_TASK_TICK_MS: '0',
    MANOLO_INBOX_DRAIN_MS: '0',
    PORT: '0',
  });
  let workerPort = await workerProc.port(/Manolo worker listening on (\d+)/);
  let workerBase = `http://127.0.0.1:${workerPort}`;

  const startRelayFor = async (name, pass) => {
    const dir = join(root, `relay-${name}`);
    await mkdir(dir, { recursive: true });
    const cfg = join(dir, 'relay.json');
    await writeFile(cfg, JSON.stringify({
      agents: { canary: { url: workerBase, tokenEnv: 'CANARY_TOKEN' } },
      owners: { [name]: { agent: 'canary', passwordEnv: 'OWNER_PASSWORD' } },
      routes: [],
      inbox: [],
    }));
    const proc = await startProc(relayPath, {
      ...RELAY_ENV,
      MANOLO_RELAY_CONFIG: cfg,
      MANOLO_DATA_DIR: dir,
      MANOLO_DEMO: '1',
      MANOLO_COOKIE_SECURE: '0',
      MANOLO_WORK_SESSION_AGENT: 'canary',
      CANARY_TOKEN: agentToken,
      OWNER_PASSWORD: pass,
      PORT: '0',
      MANOLO_INTERNAL_PORT: '0',
    });
    const port = await proc.port(/web listening on .*:(\d+)/);
    return `http://127.0.0.1:${port}`;
  };

  const ownerRelay = await startRelayFor('owner', ownerPass);
  const coownerRelay = await startRelayFor('coowner', coownerPass);
  const strangerRelay = await startRelayFor('stranger', strangerPass);

  // 1. Audience filtering on /api/inbox and /api/workspace/counts.
  const ownerInbox = parseInbox(await (await fetch(`${ownerRelay}/api/inbox`, { headers: { authorization: ownerAuth } })).json());
  assert.deepEqual(ownerInbox.taskItems.map(i => i.id).sort(), [p1.itemId, p3Replacement.itemId].sort());
  assert.deepEqual(ownerInbox.resolvedTaskItems.map(i => [i.id, i.status, i.supersededBy]), [
    [p4.itemId, 'fenced', 'withdrawn'],
    [p3.itemId, 'fenced', p3Replacement.itemId],
  ]);
  const ownerCounts = await (await fetch(`${ownerRelay}/api/workspace/counts`, { headers: { authorization: ownerAuth } })).json();
  assert.deepEqual(ownerCounts.inbox, { questions: 1, reports: 1 });

  const coownerInbox = parseInbox(await (await fetch(`${coownerRelay}/api/inbox`, { headers: { authorization: coownerAuth } })).json());
  assert.deepEqual(coownerInbox.taskItems.map(i => i.id).sort(), [p1.itemId, p2.itemId].sort());
  const coownerCounts = await (await fetch(`${coownerRelay}/api/workspace/counts`, { headers: { authorization: coownerAuth } })).json();
  assert.deepEqual(coownerCounts.inbox, { questions: 0, reports: 2 });

  const strangerInbox = parseInbox(await (await fetch(`${strangerRelay}/api/inbox`, { headers: { authorization: strangerAuth } })).json());
  assert.deepEqual(strangerInbox.taskItems, []);
  assert.deepEqual(strangerInbox.resolvedTaskItems, []);
  const strangerCounts = await (await fetch(`${strangerRelay}/api/workspace/counts`, { headers: { authorization: strangerAuth } })).json();
  assert.deepEqual(strangerCounts.inbox, { questions: 0, reports: 0 });

  // 2. Direct-request 403 enforcement on body, asset, and respond for out-of-audience callers (no content leak).
  for (const [base, auth, taskId, itemId, assetId, label] of [
    [ownerRelay, ownerAuth, t2.id, p2.itemId, asset2, 'owner excluded from coowner-only item'],
    [strangerRelay, strangerAuth, t1.id, p1.itemId, asset1, 'stranger outside shared audience'],
    [strangerRelay, strangerAuth, t2.id, p2.itemId, asset2, 'stranger outside coowner-only audience'],
  ]) {
    const bodyRes = await fetch(`${base}/api/agent-workspace/v2/inbox/${taskId}/body?item=${itemId}`, {
      headers: { authorization: auth },
    });
    assert.equal(bodyRes.status, 403, `${label}: body`);
    const bodyJson = await bodyRes.json();
    assert.equal(bodyJson.code, 'unauthorized_actor');
    assert.equal(JSON.stringify(bodyJson).includes('Migration'), false);
    assert.equal(JSON.stringify(bodyJson).includes('Coowner only'), false);

    const assetRes = await fetch(`${base}/api/agent-workspace/v2/inbox/${taskId}/assets/${assetId}?item=${itemId}`, {
      headers: { authorization: auth },
    });
    assert.equal(assetRes.status, 403, `${label}: asset`);
    assert.equal((await assetRes.json()).code, 'unauthorized_actor');

    const respondRes = await fetch(`${base}/api/tasks/${taskId}/inbox/${itemId}/respond`, {
      method: 'POST',
      headers: { authorization: auth, 'x-manolo-request': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ choiceId: 'use_blue', offerRevision: itemId === p1.itemId ? p1.offerRevision : p2.offerRevision }),
    });
    assert.equal(respondRes.status, 403, `${label}: respond`);
    assert.equal((await respondRes.json()).code, 'unauthorized_actor');
  }

  // #104 detail redacts excluded items in owner's Task and isolates private traces (#66) for coowner.
  const t2OwnerDetail = parseTaskDetail(await (await fetch(`${ownerRelay}/api/tasks/${t2.id}`, { headers: { authorization: ownerAuth } })).json());
  assert.deepEqual(t2OwnerDetail.task.items, []);
  assert.equal(t2OwnerDetail.task.activeItem, undefined);
  assert.equal((await fetch(`${coownerRelay}/api/tasks/${t1.id}`, { headers: { authorization: coownerAuth } })).status, 404);

  // /api/tasks/events must not leak excluded inbox item titles even for the Task owner.
  const ownerEventsRes = await fetch(`${ownerRelay}/api/tasks/events`, { headers: { authorization: ownerAuth } });
  assert.equal(ownerEventsRes.status, 200);
  const ownerEventsJson = await ownerEventsRes.json();
  assert.equal(JSON.stringify(ownerEventsJson).includes('Only coowner may see this'), false);

  // Authorized body + asset reads succeed for coowner on Task 2.
  const coBody = await fetch(`${coownerRelay}/api/agent-workspace/v2/inbox/${t2.id}/body?item=${p2.itemId}`, {
    headers: { authorization: coownerAuth },
  });
  assert.equal(coBody.status, 200);
  const coAsset = await fetch(`${coownerRelay}/api/agent-workspace/v2/inbox/${t2.id}/assets/${asset2}?item=${p2.itemId}`, {
    headers: { authorization: coownerAuth },
  });
  assert.equal(coAsset.status, 200);

  // 3. Superseded and withdrawn offers refuse with 409 offer_superseded and never resume.
  for (const [taskId, staleItem] of [[t3.id, p3], [t4.id, p4]]) {
    const res = await fetch(`${ownerRelay}/api/tasks/${taskId}/inbox/${staleItem.itemId}/respond`, {
      method: 'POST',
      headers: { authorization: ownerAuth, 'x-manolo-request': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ choiceId: 'use_blue', offerRevision: staleItem.offerRevision }),
    });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, 'offer_superseded');
  }

  // 4. Race two authorized responders (owner vs coowner) on Task 1 concurrently.
  const [raceOwner, raceCoowner] = await Promise.all([
    fetch(`${ownerRelay}/api/tasks/${t1.id}/inbox/${p1.itemId}/respond`, {
      method: 'POST',
      headers: { authorization: ownerAuth, 'x-manolo-request': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ choiceId: 'use_blue', offerRevision: p1.offerRevision, answer: 'Owner picks blue' }),
    }),
    fetch(`${coownerRelay}/api/tasks/${t1.id}/inbox/${p1.itemId}/respond`, {
      method: 'POST',
      headers: { authorization: coownerAuth, 'x-manolo-request': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ choiceId: 'use_canary', offerRevision: p1.offerRevision, answer: 'Coowner picks canary' }),
    }),
  ]);
  const statuses = [raceOwner.status, raceCoowner.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409], 'atomic first-wins: one 200 and one 409');
  const winnerRes = raceOwner.status === 200 ? raceOwner : raceCoowner;
  const winnerRelay = raceOwner.status === 200 ? ownerRelay : coownerRelay;
  const winnerAuth = raceOwner.status === 200 ? ownerAuth : coownerAuth;
  const winnerBody = raceOwner.status === 200
    ? { choiceId: 'use_blue', offerRevision: p1.offerRevision, answer: 'Owner picks blue' }
    : { choiceId: 'use_canary', offerRevision: p1.offerRevision, answer: 'Coowner picks canary' };
  const winnerReceipt = await winnerRes.json();

  // 5. Replaying identical click returns the exact same receipt idempotently with zero duplicate resumes.
  const replayRes = await fetch(`${winnerRelay}/api/tasks/${t1.id}/inbox/${p1.itemId}/respond`, {
    method: 'POST',
    headers: { authorization: winnerAuth, 'x-manolo-request': '1', 'content-type': 'application/json' },
    body: JSON.stringify(winnerBody),
  });
  assert.equal(replayRes.status, 200);
  assert.deepEqual(await replayRes.json(), winnerReceipt);

  // Visible winner in #104 Task detail & Inbox resolved view.
  const t1Detail = parseTaskDetail(await (await fetch(`${ownerRelay}/api/tasks/${t1.id}`, { headers: { authorization: ownerAuth } })).json());
  assert.equal(t1Detail.task.activeItem.decision.receiptId, winnerReceipt.receiptId);
  assert.equal(t1Detail.task.activeItem.decision.actor, winnerReceipt.actor);
  assert.equal(t1Detail.task.activeItem.decision.actorKind, 'human');
  assert.equal(t1Detail.task.activeItem.decision.executionId, c1.execution_id);
  assert.deepEqual(t1Detail.task.activeItem.offerAudience, ['coowner', 'owner']);

  // 6. Revoking coowner membership on the worker (restarting worker with MANOLO_OWNERS="owner") rejects coowner 403.
  await workerProc.stop();
  workerProc = await startProc(workerPath, {
    ...workerEnv(['owner']),
    MANOLO_DATA_DIR: workerData,
    MANOLO_MODE: 'fixture',
    MANOLO_AGENT_ID: 'canary',
    MANOLO_AGENT_TOKEN: agentToken,
    MANOLO_CODING_TOOLS: '0',
    MANOLO_TASK_TICK_MS: '0',
    MANOLO_INBOX_DRAIN_MS: '0',
    PORT: String(workerPort),
  });
  await workerProc.port(/Manolo worker listening on (\d+)/);

  const revInbox = await fetch(`${coownerRelay}/api/inbox`, { headers: { authorization: coownerAuth } });
  assert.equal(revInbox.status, 403);
  assert.equal((await revInbox.json()).code, 'membership_revoked');

  const revCounts = await fetch(`${coownerRelay}/api/workspace/counts`, { headers: { authorization: coownerAuth } });
  assert.equal(revCounts.status, 403);
  assert.equal((await revCounts.json()).code, 'membership_revoked');

  const revEvents = await fetch(`${coownerRelay}/api/tasks/events`, { headers: { authorization: coownerAuth } });
  assert.equal(revEvents.status, 403);
  assert.equal((await revEvents.json()).code, 'membership_revoked');

  const revV2Counts = await fetch(`${coownerRelay}/api/agent-workspace/v2/counts`, { headers: { authorization: coownerAuth } });
  assert.equal(revV2Counts.status, 403);
  assert.equal((await revV2Counts.json()).code, 'membership_revoked');

  const revV2Body = await fetch(`${coownerRelay}/api/agent-workspace/v2/inbox/${t2.id}/body?item=${p2.itemId}`, {
    headers: { authorization: coownerAuth },
  });
  assert.equal(revV2Body.status, 403);
  assert.equal((await revV2Body.json()).code, 'membership_revoked');

  const revRespond = await fetch(`${coownerRelay}/api/tasks/${t2.id}/inbox/${p2.itemId}/respond`, {
    method: 'POST',
    headers: { authorization: coownerAuth, 'x-manolo-request': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ choiceId: 'use_blue', offerRevision: p2.offerRevision }),
  });
  assert.equal(revRespond.status, 403);
  assert.equal((await revRespond.json()).code, 'membership_revoked');

  assert.equal((await fetch(`${workerBase}/v2/owner-workspace/inbox/${t2.id}/body?item=${p2.itemId}`, {
    headers: { authorization: `Bearer ${agentToken}`, [OWNER_HEADER]: 'coowner' },
  })).status, 403);
  assert.equal((await fetch(`${workerBase}/v2/owner-workspace/inbox/${t2.id}/assets/${asset2}?item=${p2.itemId}`, {
    headers: { authorization: `Bearer ${agentToken}`, [OWNER_HEADER]: 'coowner' },
  })).status, 403);

  // 7. #66 worker outage returns 503 (never []).
  await workerProc.stop();
  const outageInbox = await fetch(`${ownerRelay}/api/inbox`, { headers: { authorization: ownerAuth } });
  assert.equal(outageInbox.status, 503);
  const outageCounts = await fetch(`${ownerRelay}/api/workspace/counts`, { headers: { authorization: ownerAuth } });
  assert.equal(outageCounts.status, 503);
});

test('empty or malformed offer_audience DB rows fail closed across list, counts, detail, body, and respond', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = openTaskStore(db);
  const scopeOwner = 'web:owner:canary:main';
  const scopeCoowner = 'web:coowner:canary:main';
  const task = store.create({
    owner: 'owner', agent: 'canary', scope: scopeOwner, originTurnId: 'turn-empty-aud',
    title: 'Fail closed task', input: 'Check empty audience', key: 'empty-aud-1', now: T0,
  });
  const claim = store.claim(T0);
  store.recordAdmission({ taskId: task.id, executionId: claim.execution_id, submissionId: 'sub-empty-1', now: T0 });
  const parkedEmpty = store.park({
    taskId: task.id, executionId: claim.execution_id, submissionId: 'sub-empty-1',
    kind: 'question', title: 'Empty audience item', body: 'Secret body', choices: TWO_CHOICES,
    audience: ['owner'], key: 'park-empty-1', now: T0 + 1,
  });
  db.prepare(`UPDATE task_inbox_items SET offer_audience = '[]' WHERE id = ?`).run(parkedEmpty.itemId);

  assert.deepEqual(store.openItems(scopeOwner, { viewer: 'owner' }), []);
  assert.deepEqual(store.openItems(scopeOwner), []);
  assert.deepEqual(store.openItems(scopeCoowner, { viewer: 'coowner' }), []);
  assert.deepEqual(store.openItemCounts(scopeOwner, { viewer: 'owner' }), { questions: 0, reports: 0 });
  assert.deepEqual(store.openItemCounts(scopeOwner), { questions: 0, reports: 0 });
  assert.deepEqual(store.get(scopeOwner, task.id, T0 + 2, { viewer: 'owner' }).items, []);
  assert.deepEqual(store.get(scopeOwner, task.id, T0 + 2).items, []);

  assert.throws(
    () => store.inboxBody(scopeOwner, task.id, parkedEmpty.itemId, { viewer: 'owner' }),
    err => err?.statusCode === 403 && err?.code === 'unauthorized_actor',
  );
  assert.throws(
    () => store.inboxBody(scopeOwner, task.id, parkedEmpty.itemId),
    err => err?.statusCode === 403 && err?.code === 'unauthorized_actor',
  );
  assert.throws(
    () => store.respond(scopeOwner, parkedEmpty.itemId, undefined, T0 + 3, {
      choiceId: 'use_blue', offerRevision: parkedEmpty.offerRevision,
      actor: 'owner', actorKind: 'human', activeOwners: ['owner', 'coowner'],
    }),
    err => err?.statusCode === 403 && err?.code === 'unauthorized_actor',
  );

  db.prepare(`UPDATE task_inbox_items SET offer_audience = 'not-valid-json' WHERE id = ?`).run(parkedEmpty.itemId);
  assert.deepEqual(store.openItems(scopeOwner, { viewer: 'owner' }), []);
  assert.throws(
    () => store.inboxBody(scopeOwner, task.id, parkedEmpty.itemId, { viewer: 'owner' }),
    err => err?.statusCode === 403 && err?.code === 'unauthorized_actor',
  );
});

test('excluded Task owner does not receive Inbox item title leaks via notices, pendingNotices, or claimNotices', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = openTaskStore(db);
  const scopeOwner = 'web:owner:canary:main';
  const task = store.create({
    owner: 'owner', agent: 'canary', scope: scopeOwner, originTurnId: 'turn-notice-leak',
    title: 'Coowner gated task', input: 'Run audit', key: 'notice-leak-1', now: T0,
  });
  const claim = store.claim(T0);
  store.recordAdmission({ taskId: task.id, executionId: claim.execution_id, submissionId: 'sub-notice-1', now: T0 });
  const parked = store.park({
    taskId: task.id, executionId: claim.execution_id, submissionId: 'sub-notice-1',
    kind: 'question', title: 'TOP_SECRET_ITEM_TITLE', body: 'Hidden body', choices: TWO_CHOICES,
    audience: ['coowner'], key: 'park-notice-1', now: T0 + 1,
  });
  store.supersedeOffer({
    scope: scopeOwner, taskId: task.id, itemId: parked.itemId,
    executionId: claim.execution_id, submissionId: 'sub-notice-1',
    kind: 'question', title: 'TOP_SECRET_SUP_TITLE', body: 'Hidden body 2', choices: TWO_CHOICES,
    audience: ['coowner'], key: 'sup-notice-1', now: T0 + 2,
  });

  const ownerNotices = store.notices(scopeOwner, { viewer: 'owner', activeOwners: ['owner', 'coowner'] });
  const defaultNotices = store.notices(scopeOwner);
  for (const list of [ownerNotices, defaultNotices]) {
    assert.equal(list.some(e => e.text.includes('TOP_SECRET_ITEM_TITLE')), false);
    assert.equal(list.some(e => e.text.includes('TOP_SECRET_SUP_TITLE')), false);
  }

  const pendingOwner = store.pendingNotices(scopeOwner, { viewer: 'owner', activeOwners: ['owner', 'coowner'] });
  const pendingDefault = store.pendingNotices(scopeOwner);
  for (const list of [pendingOwner, pendingDefault]) {
    assert.equal(list.some(e => e.text.includes('TOP_SECRET_ITEM_TITLE')), false);
    assert.equal(list.some(e => e.text.includes('TOP_SECRET_SUP_TITLE')), false);
  }

  const claimed = store.claimNotices(scopeOwner, {
    turn: 'turn-owner-claim', beforeAdmission: true, now: T0 + 3,
    viewer: 'owner', activeOwners: ['owner', 'coowner'],
  });
  assert.deepEqual(claimed, []);
});

// A messaging surface has no page and no buttons: what it carries is text, and a reply there is discussion. So the one
// thing a transport notice must add is where the decision actually happens, and the sentence that says so - no offer, no
// choices, no revision, and no approval. The link names the card the Inbox itself mints (`?inbox=task:<itemId>`); it is a
// pointer, and every read and the response behind it still apply the audience on the authenticated page.
test('a messaging notice points at the offer\'s exact Web Inbox card and says a reply in chat is not a decision', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = openTaskStore(db, { publicUrl: 'https://manolo.example' });
  const owner = 'telegram:123456';
  const scope = 'telegram:canary:123456:main';
  const task = store.create({
    owner, agent: 'canary', scope, originTurnId: 'turn-transport',
    title: 'Deploy cutover', input: 'Pick a strategy', key: 'transport-1', now: T0,
  });
  const claimed = store.claim(T0);
  assert.equal(claimed.id, task.id);
  store.recordAdmission({ taskId: task.id, executionId: claimed.execution_id, submissionId: 'sub-transport-1', now: T0 });
  const parked = store.park({
    taskId: task.id, executionId: claimed.execution_id, submissionId: 'sub-transport-1',
    kind: 'question', title: 'Which cutover?', body: 'SECRET_BODY_PROSE', choices: TWO_CHOICES,
    audience: [owner], key: 'park-transport-1', now: T0 + 1,
  });

  const forTransport = store.pendingNotices(scope, { viewer: owner, activeOwners: [owner] });
  const notice = forTransport.find(entry => entry.kind === 'inbox');
  assert.ok(notice, 'the offer is a notice this conversation carries');
  assert.ok(notice.text.includes(`https://manolo.example/?inbox=task:${parked.itemId}`),
    'the notice names the exact card, by the key the Inbox mints for the item');
  assert.ok(notice.text.includes('a reply here is not a decision'));
  // The pointer carries the offer's identity and nothing of the offer.
  for (const secret of ['SECRET_BODY_PROSE', 'use_blue', 'Deploy blue/green cutover', parked.offerRevision, 'OPTIONS']) {
    assert.equal(notice.text.includes(secret), false, `${secret} is not in a transport notice`);
  }
  // The same sentence reaches the model path a messaging turn is admitted with.
  const claimedNotice = store.claimNotices(scope, {
    turn: 'turn-transport-admission', beforeAdmission: true, now: T0 + 2, viewer: owner, activeOwners: [owner],
  }).find(entry => entry.kind === 'inbox');
  assert.ok(claimedNotice.text.includes(`https://manolo.example/?inbox=task:${parked.itemId}`));

  // Reading the notice decides nothing: the offer is still open and still waits.
  assert.equal(store.inboxItem(parked.itemId).status, 'open');
  assert.deepEqual(store.openItems(scope, { viewer: owner }).map(item => item.id), [parked.itemId]);

  // A browser owner's notice is unchanged: the Inbox is one press away and the notice wire is clipped at 500 characters.
  const webScope = 'web:owner:canary:main';
  const webTask = store.create({
    owner: 'owner', agent: 'canary', scope: webScope, originTurnId: 'turn-web',
    title: 'Deploy cutover', input: 'Pick a strategy', key: 'transport-web-1', now: T0 + 10,
  });
  const webClaimed = store.claim(T0 + 10);
  assert.equal(webClaimed.id, webTask.id);
  store.recordAdmission({ taskId: webTask.id, executionId: webClaimed.execution_id, submissionId: 'sub-transport-web', now: T0 + 10 });
  const webParked = store.park({
    taskId: webTask.id, executionId: webClaimed.execution_id, submissionId: 'sub-transport-web',
    kind: 'question', title: 'Which cutover?', body: 'Owner prose', choices: TWO_CHOICES,
    audience: ['owner'], key: 'park-transport-web', now: T0 + 11,
  });
  const webNotice = store.pendingNotices(webScope, { viewer: 'owner', activeOwners: ['owner'] })
    .find(entry => entry.kind === 'inbox');
  assert.equal(webNotice.text, 'Task “Deploy cutover” is waiting for input: Which cutover?');
  assert.equal(webNotice.text.includes('?inbox='), false);
  assert.equal(store.notices(webScope, { viewer: 'owner', activeOwners: ['owner'] })
    .some(entry => entry.text.includes(webParked.itemId)), false);
});

// A pod without a public URL keeps the notice it always wrote rather than pointing a reader at a half-built address, and
// a link builder is only ever an origin: anything else produces no link at all.
test('the Web Inbox pointer needs a configured origin and a real item id', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = openTaskStore(db);
  const owner = 'telegram:123456';
  const scope = 'telegram:canary:123456:none';
  const task = store.create({
    owner, agent: 'canary', scope, originTurnId: 'turn-transport-none',
    title: 'No public URL', input: 'Pick', key: 'transport-none-1', now: T0,
  });
  const claimed = store.claim(T0);
  store.recordAdmission({ taskId: task.id, executionId: claimed.execution_id, submissionId: 'sub-none-1', now: T0 });
  store.park({
    taskId: task.id, executionId: claimed.execution_id, submissionId: 'sub-none-1',
    kind: 'report', title: 'Review this', body: 'Prose', choices: TWO_CHOICES,
    audience: [owner], key: 'park-none-1', now: T0 + 1,
  });
  const notice = store.pendingNotices(scope, { viewer: owner, activeOwners: [owner] }).find(entry => entry.kind === 'inbox');
  assert.equal(notice.text, 'Task “No public URL” submitted a report for review: Review this');
  assert.equal(notice.text.includes('?inbox='), false);

  const itemId = 'a'.repeat(32);
  assert.equal(inboxDecisionUrl('https://manolo.example', itemId), `https://manolo.example/?inbox=task:${itemId}`);
  assert.equal(inboxDecisionUrl('https://manolo.example/', itemId), `https://manolo.example/?inbox=task:${itemId}`);
  for (const origin of [undefined, '', 'manolo.example', 'https://user:pw@manolo.example', 'https://manolo.example/app',
    'https://manolo.example?x=1', 'https://manolo.example#top', 'file:///etc/passwd', 'javascript:alert(1)']) {
    assert.equal(inboxDecisionUrl(origin, itemId), undefined, `${String(origin)} is not an origin`);
    assert.equal(inboxTransportHint(origin, itemId), '');
  }
  for (const bad of [undefined, '', 'short', 'A'.repeat(32), `${'a'.repeat(32)}0`, `../${'a'.repeat(32)}`]) {
    assert.equal(inboxDecisionUrl('https://manolo.example', bad), undefined, `${String(bad)} is not an item id`);
  }
  const badOriginDb = new DatabaseSync(':memory:');
  t.after(() => badOriginDb.close());
  assert.throws(() => openTaskStore(badOriginDb, { publicUrl: 'https://user:pw@manolo.example' }),
    /publicUrl must be an HTTP\(S\) origin/);

  // The principal test the notice read uses: a transport reads text, a browser owner and a device do not.
  assert.equal(isTransportPrincipal('telegram:123456'), true);
  assert.equal(isTransportPrincipal('discord:123456789012345678'), true);
  assert.equal(isTransportPrincipal('owner'), false);
  assert.equal(isTransportPrincipal('device:laptop'), false);
  assert.equal(isTransportPrincipal(undefined), false);
});
