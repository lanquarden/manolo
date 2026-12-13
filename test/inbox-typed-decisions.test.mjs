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
import { APPROVAL_HEADER, OWNER_HEADER } from '../src/authority.mjs';
import { RELAY_ENV, authority, workerEnv } from '../fixtures/admission.mjs';
import {
  MAX_CHOICE_LABEL,
  MAX_INBOX_CHOICES,
  MIN_INBOX_CHOICES,
  computeOfferRevision,
  inboxDecisionDigest,
  validateInboxChoices,
} from '../src/inbox-decision.mjs';
import { openTaskStore } from '../src/task-store.mjs';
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

    // Supersede the open offer with a changed offer; old item is fenced and old revision is refused 409.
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
    assert.notEqual(replacement.itemId, parked.itemId);
    assert.notEqual(replacement.offerRevision, parked.offerRevision);
    assert.equal(store.inboxItem(parked.itemId).status, 'fenced');
    assert.equal(store.inboxItem(parked.itemId).superseded_by, replacement.itemId);

    // Responding to old itemId OR passing old offerRevision to new itemId is refused 409.
    assert.throws(
      () => store.respond('scope', parked.itemId, undefined, T0 + 40, {
        choiceId: 'use_blue',
        offerRevision: parked.offerRevision,
        actor: 'owner',
      }),
      err => err.statusCode === 409 && err.code === 'offer_superseded',
    );
    assert.throws(
      () => store.respond('scope', replacement.itemId, undefined, T0 + 41, {
        choiceId: 'opt_b',
        offerRevision: parked.offerRevision,
        actor: 'owner',
      }),
      err => err.statusCode === 409 && err.code === 'offer_revision_mismatch',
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
