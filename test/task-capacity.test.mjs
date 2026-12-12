import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { test } from 'node:test';
import { DEFAULT_PROFILE_BUCKET, MAX_ACTIVE_CHILDREN, openTaskStore } from '../src/task-store.mjs';

// #99, the worker's half: a plan may declare more Tasks than this worker can run, and consent to the plan is not a
// reservation of one slot per entry. The options are opt-in and the legacy claim is the default. With them on, a claim
// counts the durable reservations - every running execution, including an uncertain live submission, a resume, and a
// cancellation whose stop is not yet confirmed - and refuses once the worker, or the row's profile bucket, is full. What
// it must not do is what fan-out does: it never refuses a create, it never touches the profile cooldown or its probe, and
// a full bucket is skipped rather than blocking the queue behind it. A parked question, a queued obligation and a
// confirmed stop hold no slot, so the room they leave is claimable at once.
//
// The cases are the ones that decide whether the bound is real:
//
//   * no options: the old head selection, no bound;
//   * the worker bound is counted over durable rows and released by a park, a finish and a confirmed stop;
//   * an uncertain in-flight admission is a reservation, not a free slot;
//   * profile buckets, `default` for unprofiled and unnamed work, and a Blueprint's inherited profile charged to that
//     profile;
//   * a full bucket at the head is skipped instead of blocking an eligible Task behind it;
//   * an accepted Inbox answer records once and waits for a slot, and the resume is the same execution;
//   * the reservations survive a restart and concurrent, independent connections cannot both pass the bound;
//   * the fan-out cap, the cooldown and the single probe behave exactly as before.

const T0 = 1_700_000_000_000;
const SCOPE = 'scope';

function fixture(options = {}, db = new DatabaseSync(':memory:')) {
  const store = openTaskStore(db, options);
  let created = 0;
  let admitted = 0;
  const key = label => `${label}-${++created}`;
  const create = ({ profile, blueprint, title, now = T0 + created, notBefore } = {}) => store.create({
    owner: 'owner', agent: 'agent', scope: SCOPE, originTurnId: 'turn-origin',
    title: title ?? `Task ${created + 1}`, input: 'Do the work.',
    ...(profile !== undefined && { profile }),
    ...(blueprint !== undefined && { blueprintSnapshot: blueprint }),
    ...(notBefore !== undefined && { notBefore }),
    key: key('create'), now,
  });
  const claim = (now = T0 + 100) => store.claim(now);
  // Claim and admit in one step: the ledger's own submission fence is what a park, a finish or a resume names.
  const admit = (task, now = T0 + 100, submissionId = `submission-${++admitted}`) => {
    const claimed = claim(now);
    assert.equal(claimed?.id, task.id, 'the fixture claims the row it means to admit');
    assert.equal(store.recordAdmission({ taskId: task.id, executionId: claimed.execution_id, submissionId, now }), true);
    return { ...claimed, submissionId };
  };
  const finish = (task, executionId, submissionId, now = T0 + 200) => {
    store.acceptFinish({ taskId: task.id, executionId, summary: 'done', key: key('finish'), submissionId, now });
    return store.settle({
      taskId: task.id, executionId, outcome: 'done', summary: 'done', key: key('settle'), submissionId, now: now + 1,
    });
  };
  const status = (id, now = T0 + 100) => store.get(SCOPE, id, now).status;
  const raw = id => store.db.prepare('SELECT * FROM task_ledger WHERE id=?').get(id);
  return { store, db, create, claim, admit, finish, key, status, raw };
}

const profile = id => ({ id, model: `${id}-model` });
const taskBlueprint = (profileId, id = 'blueprint-task') => ({ id, role: 'task', revision: 'r1', profile: profile(profileId) });

test('with no capacity options a claim keeps the legacy head selection and no bound', () => {
  const { store, db, create, claim } = fixture();
  try {
    assert.equal(store.maxRunningTasks, undefined, 'the worker slot count is opt-in');
    assert.equal(store.maxRunningTasksByProfile, undefined, 'the profile limits are opt-in');
    const tasks = Array.from({ length: 5 }, (_, index) => create({ now: T0 + index }));
    const claimed = tasks.map((_, index) => claim(T0 + 50 + index).id);
    assert.deepEqual(claimed, tasks.map(task => task.id), 'every due Task is claimed, in ledger order');
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM task_ledger WHERE status='running'").get().n, 5);
  } finally { db.close(); }
});

test('the worker bound is counted over durable rows and released by a park, a finish and a confirmed stop', () => {
  const { store, db, create, claim, admit, finish, key, status } = fixture({ maxRunningTasks: 2 });
  try {
    const a = create();
    const b = create();
    const c = create();
    assert.equal(store.maxRunningTasks, 2, 'the boundary reports what it applies');
    const claimedA = admit(a);
    const claimedB = admit(b);
    assert.equal(claim(T0 + 150), undefined, 'two running executions fill two slots');
    // A parked question holds no slot: the Task is `waiting`, not `running`.
    const item = store.park({
      taskId: a.id, executionId: claimedA.execution_id, kind: 'question', title: 'Which?', body: 'Which?',
      key: key('item'), submissionId: claimedA.submissionId, now: T0 + 200,
    });
    assert.equal(status(a.id, T0 + 200), 'waiting');
    const claimedC = admit(c, T0 + 300);
    assert.equal(claimedC.id, c.id, 'the parked Task released its slot to the next queued Task');
    assert.equal(claim(T0 + 350), undefined, 'the freed slot is now taken by the running resume candidate');
    // A cancelled execution whose abort is still owed is an uncertain live submission, not a free slot.
    store.cancel(SCOPE, b.id, T0 + 400);
    assert.equal(claim(T0 + 450), undefined, 'a stop nobody has confirmed still holds its slot');
    assert.equal(store.dischargeAbort({ taskId: b.id, reason: 'aborted', now: T0 + 500 }), true);
    const d = create({ now: T0 + 500 });
    assert.equal(claim(T0 + 550).id, d.id, 'a confirmed stop released the slot');
    // A queued obligation consumes nothing, so it waits rather than being admitted over the bound.
    assert.equal(claim(T0 + 600), undefined);
    assert.equal(status(d.id, T0 + 600), 'running');
    // Finishing an execution releases the slot it held.
    finish(c, claimedC.execution_id, claimedC.submissionId, T0 + 700);
    const e = create({ now: T0 + 700 });
    assert.equal(claim(T0 + 800).id, e.id);
    assert.equal(store.get(SCOPE, c.id, T0 + 800).status, 'done');
    assert.ok(item.itemId);
  } finally { db.close(); }
});

test('an uncertain live submission is a reservation, and a lost one releases its slot', () => {
  const { store, db, create, claim, admit } = fixture({ maxRunningTasks: 1 });
  try {
    const a = create();
    const claimedA = admit(a);
    // A submission Pi confirmed was never placed is not live, so the slot goes back at once; the same execution's retry
    // must reacquire it atomically before its own admission.
    assert.equal(store.reclaimResubmit({
      taskId: a.id, executionId: claimedA.execution_id, expectedSubmissionId: claimedA.submissionId, now: T0 + 200,
    }), true);
    const b = create({ now: T0 + 200 });
    assert.equal(claim(T0 + 300).id, b.id, 'the confirmed-withdrawn execution released its slot');
    // While b owns the only slot, the retry cannot reacquire: the refusal is the atomic gate, not a read followed by an
    // admission that would exceed the bound.
    assert.deepEqual(store.acquireSlot({ taskId: a.id, executionId: claimedA.execution_id, now: T0 + 400 }),
      { held: false, reason: 'capacity' });
    assert.deepEqual(store.beginAdmission({ taskId: a.id, executionId: claimedA.execution_id, now: T0 + 410 }),
      { allowed: false, reason: 'capacity' }, 'the admission window stays closed when the slot cannot be reacquired');
    // The execution is genuinely gone: the failure leaves its slot released.
    assert.equal(store.reclaimLost({ taskId: a.id, executionId: claimedA.execution_id, reason: 'worker lost', now: T0 + 500 }), true);
    assert.equal(store.get(SCOPE, a.id, T0 + 500).status, 'failed');
    // An admission window is open before its submission is recorded: the submission may have landed, so it is not a free slot.
    assert.deepEqual(store.beginAdmission({ taskId: b.id, executionId: store.db.prepare('SELECT execution_id FROM task_ledger WHERE id=?').get(b.id).execution_id, now: T0 + 600 }), { allowed: true });
    const c = create({ now: T0 + 600 });
    assert.equal(claim(T0 + 700), undefined, 'an uncertain in-flight submission is not a free slot');
    const bExecution = store.db.prepare('SELECT execution_id FROM task_ledger WHERE id=?').get(b.id).execution_id;
    assert.equal(store.reclaimLost({ taskId: b.id, executionId: bExecution, reason: 'worker lost', now: T0 + 800 }), true);
    assert.equal(claim(T0 + 900).id, c.id, 'a lost execution released its slot');
  } finally { db.close(); }
});

test('profile buckets reserve room, default covers unprofiled and unnamed work, and a full bucket is skipped', () => {
  const { store, db, create, claim, admit, finish } = fixture({
    maxRunningTasks: 4,
    maxRunningTasksByProfile: { alpha: 1, [DEFAULT_PROFILE_BUCKET]: 1 },
  });
  try {
    assert.equal(DEFAULT_PROFILE_BUCKET, 'default');
    assert.ok(Object.isFrozen(store.maxRunningTasksByProfile), 'the applied policy is not a mutable map');
    // Ledger order is the head order: alpha, another alpha, an alpha inherited from the Blueprint, an unnamed beta, an
    // unprofiled Task.
    const first = create({ profile: profile('alpha') });
    const second = create({ profile: profile('alpha') });
    const inherited = create({ blueprint: taskBlueprint('alpha', 'inherited') });
    const beta = create({ profile: profile('beta') });
    const unprofiled = create();
    const claimedFirst = admit(first);
    // The head is now a full alpha bucket. It is skipped, together with the Blueprint-inherited alpha behind it, and the
    // first row whose default bucket has room is claimed - the queue is not blocked by a profile that is full.
    const claimedBeta = admit(beta);
    assert.equal(claimedBeta.id, beta.id);
    assert.equal(claim(T0 + 400), undefined, 'alpha and default are each full, so nothing else fits');
    assert.equal(store.get(SCOPE, second.id, T0 + 400).status, 'queued');
    assert.equal(store.get(SCOPE, inherited.id, T0 + 400).status, 'queued');
    // Finishing alpha admits the second alpha, and the Blueprint-inherited one stays charged to alpha rather than being
    // mistaken for a default-bucket Task.
    finish(first, claimedFirst.execution_id, claimedFirst.submissionId, T0 + 500);
    const claimedSecond = admit(second, T0 + 600);
    assert.equal(claimedSecond.id, second.id);
    assert.equal(claim(T0 + 650), undefined);
    // Finishing the default bucket admits the unprofiled Task...
    finish(beta, claimedBeta.execution_id, claimedBeta.submissionId, T0 + 700);
    const claimedUnprofiled = admit(unprofiled, T0 + 800);
    assert.equal(claimedUnprofiled.id, unprofiled.id);
    // ...and finishing alpha again admits the inherited alpha, which proves it was charged to alpha all along.
    finish(second, claimedSecond.execution_id, claimedSecond.submissionId, T0 + 900);
    const claimedInherited = admit(inherited, T0 + 1_000);
    assert.equal(claimedInherited.id, inherited.id);
    assert.equal(store.get(SCOPE, unprofiled.id, T0 + 1_000).status, 'running');
  } finally { db.close(); }
});

test('a full bucket past the first candidate batch does not hide eligible work behind it', () => {
  const { store, db, create, claim, admit } = fixture({
    maxRunningTasks: 40,
    maxRunningTasksByProfile: { alpha: 1, [DEFAULT_PROFILE_BUCKET]: 1 },
  });
  try {
    const head = create({ profile: profile('alpha'), now: T0 });
    admit(head);
    // More alpha work than one candidate batch holds, so only the scan beyond the first read can find the beta Task.
    for (let index = 0; index < 40; index += 1) create({ profile: profile('alpha'), now: T0 + 1 + index });
    const eligible = create({ profile: profile('beta'), now: T0 + 50 });
    assert.equal(claim(T0 + 100).id, eligible.id, 'the eligible Task behind a full bucket is claimed');
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM task_ledger WHERE status='running'").get().n, 2);
  } finally { db.close(); }
});

test('a profile the map does not name is unbounded unless a default entry bounds it with unprofiled work', () => {
  const { store, db, create, claim, admit } = fixture({ maxRunningTasksByProfile: { named: 1 } });
  try {
    const named = create({ profile: profile('named') });
    admit(named);
    const unnamed = create({ profile: profile('other') });
    const unprofiled = create();
    assert.equal(claim(T0 + 300).id, unnamed.id, 'an unnamed profile is not in the map and is not limited by `named`');
    assert.equal(claim(T0 + 400).id, unprofiled.id, 'unprofiled work is unlimited without a default entry');
    assert.equal(store.maxRunningTasks, undefined, 'a profile-only policy does not impose a worker bound');
  } finally { db.close(); }
  // `default` is the bucket every row the map does not name is charged to, unprofiled work included, so one entry bounds
  // a named-but-unmapped profile and an unprofiled Task together.
  const defaults = fixture({ maxRunningTasksByProfile: { default: 1 } });
  try {
    const unnamed = defaults.create({ profile: profile('other') });
    defaults.admit(unnamed);
    const unprofiled = defaults.create({ now: T0 + 2 });
    assert.equal(defaults.claim(T0 + 300), undefined, 'the default bucket is full for a row nobody named');
    assert.equal(defaults.store.get(SCOPE, unprofiled.id, T0 + 300).status, 'queued');
  } finally { defaults.db.close(); }
});

test('an accepted Inbox answer is recorded once, keeps the answer when full, and resumes the same execution', () => {
  const { store, db, create, claim, admit, finish, key, status } = fixture({ maxRunningTasks: 1 });
  try {
    const task = create();
    const claimed = admit(task);
    const parked = store.park({
      taskId: task.id, executionId: claimed.execution_id, kind: 'question', title: 'Which branch?',
      body: 'Which branch?', key: key('item'), submissionId: claimed.submissionId, now: T0 + 200,
    });
    assert.equal(status(task.id, T0 + 200), 'waiting');
    // Another Task takes the only slot while the question is open.
    const other = create({ now: T0 + 200 });
    const claimedOther = admit(other, T0 + 300);
    assert.equal(claimedOther.id, other.id);
    // The answer is accepted even though capacity is full: it is queued work, not an admission. Refusing it would ask the
    // person to answer again for a scheduler condition they cannot see.
    const receipt = store.respond(SCOPE, parked.itemId, 'main', T0 + 400);
    assert.deepEqual(receipt, { itemId: parked.itemId, taskId: task.id, status: 'answered', taskStatus: 'queued' });
    assert.equal(status(task.id, T0 + 400), 'queued');
    assert.equal(claim(T0 + 450), undefined, 'the planned resume waits while the slot is full');
    // A retry of the same answer returns the recorded receipt and writes nothing.
    assert.deepEqual(store.respond(SCOPE, parked.itemId, 'main', T0 + 500), receipt);
    const queuedDetail = store.get(SCOPE, task.id, T0 + 500);
    assert.equal(queuedDetail.items.length, 1, 'the answer did not become a second item');
    assert.equal(queuedDetail.items[0].response, 'main');
    assert.equal(queuedDetail.items[0].status, 'answered');
    assert.equal(store.respond(SCOPE, parked.itemId, 'main', T0 + 550).status, 'answered', 'an identical retry is a replay');
    assert.throws(() => store.respond(SCOPE, parked.itemId, 'other', T0 + 570), { statusCode: 409 }, 'a conflicting response is refused');
    // finishing the slot holder releases the room, and the resume is the same child execution.
    finish(other, claimedOther.execution_id, claimedOther.submissionId, T0 + 600);
    const resumed = claim(T0 + 700);
    assert.equal(resumed.id, task.id);
    assert.equal(resumed.execution_kind, 'resume');
    assert.equal(resumed.execution_id, claimed.execution_id, 'a resume continues the parked execution, it does not mint one');
    assert.equal(resumed.resume_item_id, parked.itemId);
    // A resume is a reservation like any other: a fresh Task may not be admitted beside it.
    const waiting = create({ now: T0 + 700 });
    assert.equal(claim(T0 + 750), undefined, 'a claimed resume counts against the bound');
    assert.equal(store.recordAdmission({
      taskId: task.id, executionId: claimed.execution_id, submissionId: 'submission-resume',
      itemId: parked.itemId, now: T0 + 800,
    }), true);
    const delivered = store.get(SCOPE, task.id, T0 + 800);
    assert.ok(delivered.items[0].deliveredAt, 'the answer reached the execution');
    assert.equal(delivered.items[0].response, 'main', 'the accepted answer is still the recorded one');
    assert.equal(status(waiting.id, T0 + 800), 'queued');
  } finally { db.close(); }
});

test('reservations survive a restart: a reopened ledger still sees the slots the last process held', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-capacity-'));
  try {
    const path = join(dir, 'harness.sqlite');
    const first = fixture({ maxRunningTasks: 2 }, new DatabaseSync(path));
    const a = first.create();
    const b = first.create();
    const c = first.create();
    const claimedA = first.admit(a);
    first.admit(b, T0 + 100);
    assert.equal(first.claim(T0 + 200), undefined);
    first.db.close();
    // A second process, with its own handle, opens the same file. The commitments are rows, not memory.
    const reopened = fixture({ maxRunningTasks: 2 }, new DatabaseSync(path));
    try {
      assert.equal(reopened.claim(T0 + 300), undefined, 'the restarted worker is still full');
      assert.equal(reopened.status(a.id, T0 + 300), 'running');
      reopened.finish(a, claimedA.execution_id, claimedA.submissionId, T0 + 400);
      assert.equal(reopened.claim(T0 + 500).id, c.id, 'finishing after the restart released one slot');
    } finally { reopened.db.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('independent concurrent connections cannot both pass the bound', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-capacity-'));
  try {
    const path = join(dir, 'harness.sqlite');
    const setup = fixture({ maxRunningTasks: 2 }, new DatabaseSync(path));
    for (let index = 0; index < 8; index += 1) setup.create({ now: T0 + index });
    const before = setup.db.prepare("SELECT count(*) AS n FROM task_ledger WHERE status='queued'").get().n;
    assert.equal(before, 8);
    // Each worker owns a connection and its own store over one ledger. Connects are opened one at a time (the ledger's
    // open is itself a migration write), then every worker claims on the same signal, so the claims genuinely race.
    // `BEGIN IMMEDIATE` plus the reservation count inside it is what makes the two slots total, not per connection.
    const source = `
      const { parentPort, workerData } = require('node:worker_threads');
      const { DatabaseSync } = require('node:sqlite');
      (async () => {
        const { openTaskStore } = await import(workerData.storeUrl);
        const store = openTaskStore(new DatabaseSync(workerData.path), workerData.options);
        parentPort.postMessage({ ready: true });
        parentPort.once('message', async () => {
          try {
            const claimed = [];
            for (let round = 0; round < workerData.rounds; round += 1) {
              const task = store.claim(workerData.now);
              if (task) claimed.push(task.id);
              await new Promise(resolve => setImmediate(resolve));
            }
            store.db.close();
            parentPort.postMessage({ claimed });
          } catch (error) {
            parentPort.postMessage({ error: String((error && error.stack) || error) });
          }
        });
      })().catch(error => parentPort.postMessage({ error: String((error && error.stack) || error) }));
    `;
    const open = () => new Promise((resolve, reject) => {
      const worker = new Worker(source, {
        eval: true,
        workerData: {
          storeUrl: new URL('../src/task-store.mjs', import.meta.url).href,
          path, options: { maxRunningTasks: 2 }, now: T0 + 100, rounds: 12,
        },
      });
      worker.once('error', reject);
      worker.once('exit', code => { if (code !== 0) reject(new Error(`worker exited ${code}`)); });
      worker.once('message', message => resolve({ worker, message }));
    });
    const opened = [];
    for (let index = 0; index < 4; index += 1) {
      const { worker, message } = await open();
      assert.deepEqual(message, { ready: true }, 'the connection opened');
      opened.push(worker);
    }
    const results = await Promise.all(opened.map(worker => new Promise((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.postMessage('claim');
    })));
    const errors = results.filter(result => result.error !== undefined);
    assert.deepEqual(errors, [], 'every connection completed its claims');
    const claimed = results.flatMap(result => result.claimed);
    assert.equal(claimed.length, 2, 'exactly two slots were admitted across every connection');
    assert.equal(new Set(claimed).size, 2, 'no Task was claimed twice');
    assert.equal(setup.db.prepare("SELECT count(*) AS n FROM task_ledger WHERE status='running'").get().n, 2);
    assert.equal(setup.db.prepare("SELECT count(*) AS n FROM task_ledger WHERE status='queued'").get().n, 6);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('the fan-out cap is unchanged, and a worker slot refusal is not a create refusal', () => {
  const { store, db, create, claim, admit, key } = fixture({ maxRunningTasks: 1, maxActiveChildren: 2 });
  try {
    assert.equal(MAX_ACTIVE_CHILDREN, 2);
    assert.equal(store.maxActiveChildren, 2);
    // The orchestrator itself is a running, admitted parent whose session children name.
    const parent = create({ blueprint: { id: 'orchestrator', revision: 'r1', orchestrator: true }, now: T0 });
    const claimedParent = admit(parent);
    assert.equal(store.bindTaskSession({
      taskId: parent.id, executionId: claimedParent.execution_id, sessionId: `pi-${parent.id}`, now: T0 + 100,
    }), true);
    const spawn = (title, now) => store.create({
      owner: 'owner', agent: 'agent', scope: SCOPE, originTurnId: 'turn-origin', title, input: 'child',
      blueprintSnapshot: { id: 'worker', role: 'task', revision: 'r1' },
      parentSessionId: `pi-${parent.id}`, key: key('child'), now, notBefore: T0 + 10_000,
      parentExecution: { taskId: parent.id, executionId: claimedParent.execution_id, submissionId: claimedParent.submissionId },
    });
    spawn('first child', T0 + 200);
    spawn('second child', T0 + 300);
    assert.throws(() => spawn('third child', T0 + 400), { code: 'fan_out_cap', active: 2, limit: 2 });
    // Roots are not one parent's fan-out, so a full worker does not turn a create into a refusal: it queues.
    const root = create({ now: T0 + 500 });
    assert.equal(store.get(SCOPE, root.id, T0 + 500).status, 'queued');
    assert.equal(claim(T0 + 600), undefined, 'the worker is full, but the Task was still filed whole');
    // A cancelled parent with an owed abort still holds the slot until Pi confirms the stop; the root then takes it.
    const cancellation = store.cancel(SCOPE, parent.id, T0 + 700);
    assert.equal(cancellation.abortPending, true);
    assert.equal(claim(T0 + 750), undefined, 'the unconfirmed stop still holds the slot');
    assert.equal(store.dischargeAbort({ taskId: parent.id, reason: 'aborted', now: T0 + 800 }), true);
    assert.equal(claim(T0 + 900).id, root.id);
  } finally { db.close(); }
});

test('capacity does not touch the profile cooldown or take its single probe', () => {
  const { store, db, create, claim, admit } = fixture({ maxRunningTasks: 1 });
  try {
    store.profiles.cool({ profileId: 'alpha', until: T0 + 10 * 60_000, reason: 'quota exhausted', now: T0 });
    assert.ok(store.profiles.cooling('alpha', T0 + 1), 'the profile is cooling');
    const cooling = create({ profile: profile('alpha') });
    // The claim does not consult the cooldown: skipping a cooling profile is the dispatch gate's job, and it keeps its
    // one-probe behaviour there. The slot is simply held by the running Task.
    const claimed = admit(cooling);
    assert.equal(claimed.id, cooling.id);
    const full = store.profiles.admit('alpha', T0 + 2);
    assert.equal(full.state, 'cooling', 'capacity took no probe lease');
    assert.equal(full.entry.probe, undefined);
    const next = create({ profile: profile('alpha'), now: T0 + 2 });
    assert.equal(claim(T0 + 3), undefined, 'the profile bucket and the worker slot are both full');
    assert.equal(store.profiles.cooling('alpha', T0 + 4)?.profileId, 'alpha', 'the cooldown still stands');
    assert.equal(store.get(SCOPE, next.id, T0 + 4).status, 'queued');
  } finally { db.close(); }
});

test('capacity options are validated at the open, before anything is written', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-capacity-'));
  try {
    const path = join(dir, 'harness.sqlite');
    const db = new DatabaseSync(path);
    try {
      for (const value of [0, -1, 1.5, '2', null, Number.NaN]) {
        assert.throws(() => openTaskStore(db, { maxRunningTasks: value }), TypeError);
      }
      for (const value of [[], '2', 5, null]) {
        assert.throws(() => openTaskStore(db, { maxRunningTasksByProfile: value }), TypeError);
      }
      for (const value of [{ default: 0 }, { alpha: '1' }, { alpha: 1.5 }, { '': 1 }]) {
        assert.throws(() => openTaskStore(db, { maxRunningTasksByProfile: value }), TypeError);
      }
      assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table'").get().n, 0,
        'a refused open is not a ledger');
    } finally { db.close(); }
    // `{}` is not a policy: it opens in the legacy mode rather than becoming an invisible zero.
    const empty = openTaskStore(new DatabaseSync(':memory:'), { maxRunningTasksByProfile: {} });
    try {
      assert.equal(empty.maxRunningTasksByProfile, undefined);
      assert.equal(empty.maxRunningTasks, undefined);
    } finally { empty.db.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// --- regressions for the four review findings ----------------------------------------------------------------
//
// The first probe reproduced these against the committed slice:
//
//   * a cancel while a start placement could have landed recorded no submission id, cleared the admission window and left
//     the slot free, so the next Task ran beside a submission Pi still held;
//   * cancelling parked or queued resume work released the room only after the abort discharged, because the *historical*
//     admitted id on the row was read as an uncertain live submission;
//   * a Task blocked on a confirmed withdrawn cooldown kept the worker's only slot, so unrelated work waited for a clock;
//   * a legacy assignment that pinned only a Blueprint id and revision was charged to `default` while the dispatch resolved
//     a named profile, so its named-profile limit was silently bypassed.
//
// The slot is `slot_held` on the row now, not a derivation over status and admitted ids, which is what these tests own.

test('cancelling a start while its admission may be placing keeps the slot until the stop is confirmed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-capacity-'));
  try {
    const path = join(dir, 'harness.sqlite');
    const first = fixture({ maxRunningTasks: 1 }, new DatabaseSync(path));
    const a = first.create();
    const b = first.create();
    const claimed = first.claim();
    assert.equal(claimed.id, a.id);
    // The admission window is open and no submission is recorded yet: the placement may have landed. This is the exact
    // instant the probe cancelled in, through Pi's own commit.
    assert.deepEqual(first.store.beginAdmission({ taskId: a.id, executionId: claimed.execution_id, now: T0 + 100 }), { allowed: true });
    first.store.cancel(SCOPE, a.id, T0 + 200);
    const cancelled = first.raw(a.id);
    assert.equal(cancelled.admitted_submission_id, null);
    assert.equal(cancelled.abort_pending, 1);
    assert.equal(cancelled.slot_held, 1, 'an uncertain placement is not a free slot');
    assert.equal(first.claim(T0 + 300), undefined, 'the next Task waits while the stop is unconfirmed');
    first.db.close();
    // A restart keeps the reservation: the migration promotes a live running row but never a cancelled one, and never
    // clears what the stop is still holding.
    const reopened = fixture({ maxRunningTasks: 1 }, new DatabaseSync(path));
    try {
      assert.equal(reopened.raw(a.id).slot_held, 1);
      assert.equal(reopened.claim(T0 + 400), undefined, 'the restarted worker still reserves the slot');
      assert.equal(reopened.store.dischargeAbort({ taskId: a.id, reason: 'aborted', now: T0 + 500 }), true);
      assert.equal(reopened.claim(T0 + 600).id, b.id, 'the confirmed stop returned the slot');
    } finally { reopened.db.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('parked and queued resume cancellations take no slot from a historical admission', () => {
  // Parked: the child holds a person's turn, so the slot was already released. The admitted id on the row is the
  // submission that parked, not a live one, and cancelling must not turn it into a reservation.
  const parked = fixture({ maxRunningTasks: 1 });
  try {
    const a = parked.create();
    const claimed = parked.admit(a);
    parked.store.park({
      taskId: a.id, executionId: claimed.execution_id, kind: 'question', title: 'Which?', body: 'Which?',
      key: parked.key('item'), submissionId: claimed.submissionId, now: T0 + 200,
    });
    const b = parked.create({ now: T0 + 200 });
    assert.equal(parked.raw(a.id).slot_held, 0);
    parked.store.cancel(SCOPE, a.id, T0 + 300);
    assert.equal(parked.raw(a.id).admitted_submission_id, claimed.submissionId, 'the historical id stays as evidence');
    assert.equal(parked.raw(a.id).abort_pending, 1, 'the stop is still owed');
    assert.equal(parked.raw(a.id).slot_held, 0, 'but it reserves nothing');
    assert.equal(parked.claim(T0 + 400).id, b.id, 'the room is claimable before the abort is discharged');
  } finally { parked.db.close(); }
  // Queued resume: an accepted answer queues the same execution. The row still names the parked submission; cancelling it
  // before it is claimed must not take a slot from that id either.
  const queued = fixture({ maxRunningTasks: 1 });
  try {
    const a = queued.create();
    const claimed = queued.admit(a);
    const { itemId } = queued.store.park({
      taskId: a.id, executionId: claimed.execution_id, kind: 'question', title: 'Which?', body: 'Which?',
      key: queued.key('item'), submissionId: claimed.submissionId, now: T0 + 200,
    });
    queued.store.respond(SCOPE, itemId, 'one', T0 + 300);
    const b = queued.create({ now: T0 + 300 });
    assert.equal(queued.raw(a.id).status, 'queued');
    assert.equal(queued.raw(a.id).slot_held, 0);
    queued.store.cancel(SCOPE, a.id, T0 + 400);
    assert.equal(queued.raw(a.id).admitted_submission_id, claimed.submissionId);
    assert.equal(queued.raw(a.id).slot_held, 0);
    assert.equal(queued.claim(T0 + 500).id, b.id, 'a queued resume cancelled before its claim reserves nothing');
  } finally { queued.db.close(); }
});

test('a resume cancelled once claimed keeps the slot until the stop is confirmed', () => {
  const { store, db, create, claim, admit, key, raw } = fixture({ maxRunningTasks: 1 });
  try {
    const a = create();
    const claimed = admit(a);
    const { itemId } = store.park({
      taskId: a.id, executionId: claimed.execution_id, kind: 'question', title: 'Which?', body: 'Which?',
      key: key('item'), submissionId: claimed.submissionId, now: T0 + 200,
    });
    store.respond(SCOPE, itemId, 'one', T0 + 300);
    const other = create({ now: T0 + 300 });
    const resumed = claim(T0 + 400);
    assert.equal(resumed.id, a.id);
    assert.equal(resumed.execution_kind, 'resume');
    assert.equal(raw(a.id).slot_held, 1);
    // The delivery may have woken the child. Cancelling at this instant is not proof that nothing is running.
    store.cancel(SCOPE, a.id, T0 + 500);
    assert.equal(raw(a.id).slot_held, 1, 'a claimed resume may be live, so its slot stays reserved');
    assert.equal(claim(T0 + 600), undefined);
    assert.equal(store.dischargeAbort({ taskId: a.id, reason: 'aborted', now: T0 + 700 }), true);
    assert.equal(claim(T0 + 800).id, other.id, 'the confirmed stop returned the slot');
  } finally { db.close(); }
});

test('a confirmed withdrawn cooldown hands its slot back, the retry reacquires atomically, and the single probe remains', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-capacity-'));
  try {
    const path = join(dir, 'harness.sqlite');
    const first = fixture({ maxRunningTasks: 1 }, new DatabaseSync(path));
    const a = first.create({ profile: profile('alpha'), now: T0 });
    const b = first.create({ profile: profile('beta'), now: T0 + 1 });
    const claimedA = first.admit(a, T0 + 100);
    first.store.profiles.cool({ profileId: 'alpha', until: T0 + 600_000, reason: 'quota exhausted', now: T0 + 100 });
    // The dispatch gate refuses on the cooling profile with `withdraw: true`: Pi confirmed the submission never landed, so
    // there is no live execution for the slot to protect.
    assert.equal(first.store.block({
      taskId: a.id, executionId: claimedA.execution_id, reason: 'The pinned model profile “alpha” is cooling down.',
      withdraw: true, eventKind: 'profile', retryAfterMs: 600_000, now: T0 + 200,
    }), true);
    const cooling = first.raw(a.id);
    assert.equal(cooling.admission_withdrawn, 1);
    assert.equal(cooling.slot_held, 0, 'a confirmed withdrawal is not a reservation');
    // Unrelated work advances instead of waiting for a clock.
    const claimedB = first.admit(b, T0 + 300);
    assert.equal(claimedB.id, b.id);
    // The retry's atomic reacquisition is refused while b holds the only slot, and the refusal sets its own horizon so a
    // dispatch that does not defer cannot hot-loop.
    assert.deepEqual(first.store.acquireSlot({ taskId: a.id, executionId: claimedA.execution_id, profileId: 'alpha', now: T0 + 400 }),
      { held: false, reason: 'capacity', profileId: 'alpha' });
    assert.ok(first.raw(a.id).next_at > T0 + 400, 'the refusal defers the retry');
    assert.equal(first.raw(a.id).slot_held, 0);
    first.db.close();
    // The restart must not promote the released cooldown slot back: the row is running but its submission was withdrawn.
    const reopened = fixture({ maxRunningTasks: 1 }, new DatabaseSync(path));
    try {
      assert.equal(reopened.raw(a.id).slot_held, 0, 'the release survives the restart');
      assert.equal(reopened.claim(T0 + 500), undefined, 'b still owns the only slot');
      // Exactly one probe exists. A dispatch may take it before its admission; if capacity then refuses, the probe is handed
      // back instead of being held for the rest of its lease by a Task that will not run.
      const until = T0 + 600_000;
      assert.equal(reopened.store.profiles.admit('alpha', until, { holder: a.id }).state, 'probe');
      assert.deepEqual(reopened.store.acquireSlot({ taskId: a.id, executionId: claimedA.execution_id, profileId: 'alpha', now: until + 1 }),
        { held: false, reason: 'capacity', profileId: 'alpha' });
      assert.equal(reopened.store.profiles.admit('alpha', until + 2, { holder: 'other' }).state, 'probe',
        'the refused dispatch handed its probe back');
      const second = reopened.store.profiles.admit('alpha', until + 3);
      assert.equal(second.state, 'cooling');
      assert.ok(second.entry?.probe, 'the one probe is still the only one');
      reopened.finish(b, claimedB.execution_id, claimedB.submissionId, T0 + 600);
      // With the slot free the retry reacquires it, and the admission window then opens normally.
      assert.deepEqual(reopened.store.acquireSlot({ taskId: a.id, executionId: claimedA.execution_id, profileId: 'alpha', now: T0 + 700 }),
        { held: true, profileId: 'alpha' });
      assert.equal(reopened.raw(a.id).slot_held, 1);
      assert.deepEqual(reopened.store.beginAdmission({ taskId: a.id, executionId: claimedA.execution_id, profileId: 'alpha', now: T0 + 800 }),
        { allowed: true });
    } finally { reopened.db.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a legacy assignment without a snapshot is charged to its resolved profile, not silently to default', () => {
  const { store, db, create, claim, admit, finish, raw } = fixture({ maxRunningTasksByProfile: { alpha: 1 } });
  try {
    const pinned = create({ profile: profile('alpha'), now: T0 });
    // Pins only a Blueprint id and revision, the shape an older build wrote. Its profile exists only in the live catalog
    // the dispatch resolves from, so the ledger row itself cannot name it.
    const legacy = create({ blueprint: { id: 'legacy-blueprint', role: 'task', revision: 'r1' }, now: T0 + 1 });
    const claimedPinned = admit(pinned, T0 + 100);
    const claimedLegacy = claim(T0 + 200);
    assert.equal(claimedLegacy.id, legacy.id, 'a claim cannot resolve a legacy profile before the first dispatch');
    assert.equal(raw(legacy.id).slot_held, 1);
    // The dispatch resolves alpha for the legacy row and reports it before opening the admission. The named limit applies
    // to the resolved profile, so the second alpha execution is refused rather than bypassing through `default`.
    assert.deepEqual(store.acquireSlot({
      taskId: legacy.id, executionId: claimedLegacy.execution_id, profileId: 'alpha', now: T0 + 300,
    }), { held: false, reason: 'profile', profileId: 'alpha' });
    assert.equal(raw(legacy.id).slot_held, 0, 'the refused row may not squat a slot');
    assert.equal(raw(legacy.id).resolved_profile, 'alpha', 'the resolution is durable on the row');
    assert.ok(raw(legacy.id).next_at > T0 + 300);
    assert.deepEqual(store.beginAdmission({ taskId: legacy.id, executionId: claimedLegacy.execution_id, now: T0 + 400 }),
      { allowed: false, reason: 'capacity' }, 'the window refuses while alpha is full');
    // Finishing the first alpha execution releases the bucket; the retry reacquires and the window opens.
    finish(pinned, claimedPinned.execution_id, claimedPinned.submissionId, T0 + 500);
    assert.deepEqual(store.acquireSlot({
      taskId: legacy.id, executionId: claimedLegacy.execution_id, profileId: 'alpha', now: T0 + 600,
    }), { held: true, profileId: 'alpha' });
    assert.deepEqual(store.beginAdmission({ taskId: legacy.id, executionId: claimedLegacy.execution_id, now: T0 + 700 }),
      { allowed: true });
    // A second legacy row is gated the same way: it can be claimed (its profile is still unknown), but its first resolved
    // admission is what enforces the named bucket.
    const legacyAgain = create({ blueprint: { id: 'legacy-blueprint', role: 'task', revision: 'r1' }, now: T0 + 700 });
    const claimedAgain = claim(T0 + 800);
    assert.equal(claimedAgain.id, legacyAgain.id);
    assert.deepEqual(store.acquireSlot({
      taskId: legacyAgain.id, executionId: claimedAgain.execution_id, profileId: 'alpha', now: T0 + 900,
    }), { held: false, reason: 'profile', profileId: 'alpha' });
    assert.equal(raw(legacyAgain.id).slot_held, 0);
  } finally { db.close(); }
});

// --- the upgrade path ----------------------------------------------------------------------------------------
//
// A worker that is upgraded does not start on an empty ledger. The `slot_held` column arrives with this build, so the first
// open of a ledger written by an earlier one has to decide, once, which historical rows may still be live. The rows below
// are that upgrade: a real old-schema table, a real file, a real reopen - not a mock of the migration.

// The pre-#99 ledger shape, verbatim from the build the worker runs today: no `slot_held`, no `resolved_profile`, and none
// of the later columns either, so the open runs the whole additive migration before it reads a row.
const LEGACY_LEDGER = `
  CREATE TABLE task_ledger (
    id TEXT PRIMARY KEY NOT NULL,
    scope TEXT NOT NULL,
    owner TEXT NOT NULL,
    agent TEXT NOT NULL,
    origin_turn_id TEXT NOT NULL,
    title TEXT NOT NULL,
    input TEXT NOT NULL,
    blueprint_id TEXT,
    blueprint_revision TEXT,
    blueprint_snapshot TEXT,
    profile_snapshot TEXT,
    status TEXT NOT NULL CHECK(status IN ('queued','running','waiting','done','failed','cancelled')),
    finish_required INTEGER NOT NULL DEFAULT 1,
    finish_accepted_at TEXT,
    finish_summary TEXT,
    handoff_evidence TEXT,
    blocked_reason TEXT,
    review_snapshot TEXT,
    requires_pr INTEGER NOT NULL DEFAULT 0,
    not_before INTEGER NOT NULL DEFAULT 0,
    execution_id TEXT,
    execution_kind TEXT NOT NULL DEFAULT 'start' CHECK(execution_kind IN ('start','resume')),
    resume_item_id TEXT,
    admitted_submission_id TEXT,
    admission_withdrawn INTEGER NOT NULL DEFAULT 0,
    admission_pending INTEGER NOT NULL DEFAULT 0,
    context TEXT,
    claim_at INTEGER,
    claim_expires INTEGER,
    next_at INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    stop_pending INTEGER NOT NULL DEFAULT 0,
    abort_pending INTEGER NOT NULL DEFAULT 0,
    abort_attempts INTEGER NOT NULL DEFAULT 0,
    abort_reason TEXT,
    stop_confirmed_at TEXT,
    outcome TEXT,
    failure TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX task_ledger_due ON task_ledger(status, not_before, next_at);
  CREATE INDEX task_ledger_scope ON task_ledger(scope, created_at);
`;

function legacyLedger(path, rows) {
  const db = new DatabaseSync(path);
  try {
    db.exec(LEGACY_LEDGER);
    const insert = db.prepare(`INSERT INTO task_ledger (id, scope, owner, agent, origin_turn_id, title, input, status,
        execution_id, admitted_submission_id, admission_withdrawn, admission_pending, abort_pending, stop_confirmed_at,
        created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    for (const row of rows) {
      const at = new Date(row.now ?? T0).toISOString();
      insert.run(row.id, SCOPE, 'owner', 'agent', 'turn-origin', row.title ?? row.id, 'Do the work.', row.status,
        row.executionId ?? null, row.admittedSubmissionId ?? null, row.admissionWithdrawn ?? 0, row.admissionPending ?? 0,
        row.abortPending ?? 0, row.stopConfirmedAt ?? null, at, at);
    }
  } finally { db.close(); }
}

test('an upgraded ledger reserves a legacy cancellation whose stop was never confirmed, and discharge returns it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-capacity-'));
  try {
    const path = join(dir, 'ledger.db');
    // The exact row the deployed build leaves: the tombstone committed, one execution that may still be live, and no abort
    // debt written yet (that build recorded the stop separately).
    legacyLedger(path, [
      { id: 'stopped', status: 'cancelled', executionId: 'exec-1', admittedSubmissionId: 'submission-live', now: T0 },
      { id: 'next', status: 'queued', now: T0 + 1 },
    ]);
    const upgraded = fixture({ maxRunningTasks: 1 }, new DatabaseSync(path));
    try {
      const cancelled = upgraded.raw('stopped');
      assert.equal(cancelled.abort_pending, 1, 'the unconfirmed stop is recorded as the debt it is');
      assert.equal(cancelled.slot_held, 1, 'an uncertain legacy cancellation is not a free slot');
      assert.equal(upgraded.claim(T0 + 100), undefined, 'no replacement runs beside a submission nobody stopped');
      assert.equal(upgraded.store.dueAbort(T0 + 100).map(row => row.id).join(), 'stopped', 'the debt is the work queue');
      // The debt is discharged by Pi's answer, and the discharge is what returns the slot.
      assert.equal(upgraded.store.dischargeAbort({ taskId: 'stopped', reason: 'aborted', now: T0 + 200 }), true);
      assert.equal(upgraded.raw('stopped').slot_held, 0, 'the confirmed stop freed the room');
      const claimed = upgraded.claim(T0 + 300);
      assert.equal(claimed.id, 'next', 'the queued obligation took the slot the stop released');
      assert.equal(upgraded.raw('next').slot_held, 1);
    } finally { upgraded.db.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a legacy cancellation reserves until discharge even when its admitted submission id was lost', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-capacity-'));
  try {
    const path = join(dir, 'ledger.db');
    // No admitted id survives: the admission window was still open, or a withdrawal cleared it. The execution the row names
    // is the only remaining evidence, and it is enough - the debt is read from the unconfirmed stop, not from an id.
    legacyLedger(path, [
      { id: 'lostid', status: 'cancelled', executionId: 'exec-2', admissionPending: 1, now: T0 },
      { id: 'blocked-out', status: 'queued', now: T0 + 1 },
    ]);
    const upgraded = fixture({ maxRunningTasks: 1 }, new DatabaseSync(path));
    try {
      assert.equal(upgraded.raw('lostid').admitted_submission_id, null);
      assert.equal(upgraded.raw('lostid').slot_held, 1, 'a lost id is not a confirmed stop');
      assert.equal(upgraded.claim(T0 + 100), undefined);
      assert.equal(upgraded.store.dischargeAbort({ taskId: 'lostid', reason: 'not_found', now: T0 + 200 }), true);
      assert.equal(upgraded.claim(T0 + 300).id, 'blocked-out');
    } finally { upgraded.db.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a legacy cancellation that never ran, whose note ended, or whose stop was confirmed, reserves nothing at the upgrade', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-capacity-'));
  try {
    const path = join(dir, 'ledger.db');
    // `parked`: cancelled before its first claim, so it names no execution. `discharged`: the stop was confirmed before the
    // upgrade, which is the one answer that settles it. `parked-running`: a row a person's answer suspended, cancelled
    // while its execution was parked and not live. `ghost-debt`: a cancellation that carries an abort debt but names no
    // execution at all, which can never be live however the debt got there. `withdrawn`: an execution Pi confirmed was
    // never placed, cancelled before its abort was discharged - the running build keeps that row at no slot, so the
    // upgrade must not reserve one either.
    legacyLedger(path, [
      { id: 'parked', status: 'cancelled', admittedSubmissionId: 'historical', now: T0 },
      { id: 'discharged', status: 'cancelled', executionId: 'exec-3', admittedSubmissionId: 'submission-1',
        stopConfirmedAt: '2023-11-14T22:13:19.000Z', now: T0 + 1 },
      { id: 'ghost-debt', status: 'cancelled', abortPending: 1, now: T0 + 2 },
      { id: 'withdrawn', status: 'cancelled', executionId: 'exec-5', admissionWithdrawn: 1, now: T0 + 3 },
      { id: 'done', status: 'done', executionId: 'exec-4', now: T0 + 4 },
      { id: 'queued', status: 'queued', now: T0 + 5 },
    ]);
    const upgraded = fixture({ maxRunningTasks: 1 }, new DatabaseSync(path));
    try {
      for (const id of ['parked', 'discharged', 'ghost-debt', 'withdrawn', 'done', 'queued']) {
        assert.equal(upgraded.raw(id).slot_held, 0, `${id} was never holding a live execution`);
      }
      assert.equal(upgraded.raw('ghost-debt').abort_pending, 1, 'the debt itself is still owed and retried');
      assert.equal(upgraded.raw('withdrawn').abort_pending, 1, 'and the withdrawal is still owed an abort');
      assert.equal(upgraded.raw('discharged').abort_pending, 0, 'a confirmed stop owes no further abort');
      assert.equal(upgraded.claim(T0 + 100).id, 'queued', 'the upgraded worker starts with its slot free');
    } finally { upgraded.db.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('a slot the upgraded build releases after the upgrade is not handed back on the next restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-capacity-'));
  try {
    const path = join(dir, 'ledger.db');
    legacyLedger(path, [{ id: 'legacy', status: 'queued', now: T0 }]);
    // The upgrade itself writes no slot for a queued obligation.
    const roomy = fixture({ maxRunningTasks: 3 }, new DatabaseSync(path));
    const x = roomy.create({ now: T0 + 1 });
    const y = roomy.create({ now: T0 + 2 });
    let claimedX;
    try {
      assert.equal(roomy.claim(T0 + 10).id, 'legacy');
      claimedX = roomy.claim(T0 + 20);
      assert.equal(claimedX.id, x.id);
      assert.equal(roomy.claim(T0 + 30).id, y.id);
      assert.equal(roomy.raw(x.id).slot_held, 1);
    } finally { roomy.db.close(); }
    // The worker is then reopened with a lower bound, under the two executions it already reserved. The retry of `x` asks
    // for its slot back and is refused: the room is taken, and the refusal is a deferral, not an uncertainty. The row stays
    // running with no submission and no withdrawal, which is exactly the shape a per-open promotion used to grab.
    const tight = fixture({ maxRunningTasks: 1 }, new DatabaseSync(path));
    try {
      assert.deepEqual(tight.store.acquireSlot({ taskId: x.id, executionId: claimedX.execution_id, now: T0 + 100 }),
        { held: false, reason: 'capacity' });
      assert.equal(tight.raw(x.id).slot_held, 0, 'a capacity refusal hands the slot back');
      assert.equal(tight.raw(x.id).status, 'running', 'the execution that will retry is still running');
      assert.equal(tight.raw(x.id).admission_withdrawn, 0);
      assert.equal(tight.raw(x.id).admitted_submission_id, null);
    } finally { tight.db.close(); }
    const reopened = fixture({ maxRunningTasks: 1 }, new DatabaseSync(path));
    try {
      assert.equal(reopened.raw(x.id).slot_held, 0, 'the released slot stayed released across the restart');
      assert.equal(reopened.db.prepare('SELECT count(*) AS n FROM task_ledger WHERE slot_held=1').get().n, 2,
        'each live execution reserved one slot; the refused retry reserved none');
      assert.equal(reopened.claim(T0 + 200), undefined, 'the live execution still owns the only slot');
    } finally { reopened.db.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('handles that open one upgraded ledger at the same time all open, and the migration lands once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-capacity-'));
  try {
    const path = join(dir, 'ledger.db');
    legacyLedger(path, [
      { id: 'stopped', status: 'cancelled', executionId: 'exec-1', admittedSubmissionId: 'submission-live', now: T0 },
      { id: 'next', status: 'queued', now: T0 + 1 },
    ]);
    // The open is itself a migration write. Each worker owns a connection to the same legacy file and opens on one signal,
    // so the column read and the ALTERs of one handle can land while another is waiting for the write lock. Reading the
    // schema inside `BEGIN IMMEDIATE` is what makes the second open see the first handle's migration instead of failing on
    // a column that already exists.
    const source = `
      const { parentPort, workerData } = require('node:worker_threads');
      const { DatabaseSync } = require('node:sqlite');
      (async () => {
        const { openTaskStore } = await import(workerData.storeUrl);
        parentPort.once('message', () => {
          try {
            const store = openTaskStore(new DatabaseSync(workerData.path), { maxRunningTasks: 1 });
            const row = store.db.prepare('SELECT slot_held, abort_pending FROM task_ledger WHERE id=?').get('stopped');
            const claimed = store.claim(workerData.now);
            store.db.close();
            parentPort.postMessage({ row, claimed: claimed?.id ?? null });
          } catch (error) {
            parentPort.postMessage({ error: String((error && error.stack) || error) });
          }
        });
        // A ready frame, not the result: the parent must be able to wait for every listener before it signals the opens,
        // otherwise the test deadlocks waiting for an answer nobody was asked for.
        parentPort.postMessage({ ready: true });
      })().catch(error => parentPort.postMessage({ error: String((error && error.stack) || error) }));
    `;
    const opened = [];
    for (let index = 0; index < 3; index += 1) {
      const worker = new Worker(source, {
        eval: true,
        workerData: { storeUrl: new URL('../src/task-store.mjs', import.meta.url).href, path, now: T0 + 100 },
      });
      await new Promise((resolve, reject) => {
        worker.once('message', message => (message?.ready === true
          ? resolve()
          : reject(new Error(`worker did not become ready: ${JSON.stringify(message)}`))));
        worker.once('error', reject);
      });
      opened.push(worker);
    }
    const results = await Promise.all(opened.map(worker => new Promise((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.postMessage('open');
    })));
    const errors = results.filter(result => result.error !== undefined);
    assert.deepEqual(errors, [], 'every racing open completed');
    for (const result of results) {
      assert.deepEqual({ ...result.row }, { slot_held: 1, abort_pending: 1 },
        'each handle reads the same reserved cancellation');
      assert.equal(result.claimed, null, 'no handle ran a replacement beside the unconfirmed stop');
    }
    const db = new DatabaseSync(path);
    try {
      assert.equal(db.prepare('SELECT slot_held FROM task_ledger WHERE id=?').get('stopped').slot_held, 1);
      assert.equal(db.prepare('SELECT status FROM task_ledger WHERE id=?').get('next').status, 'queued');
    } finally { db.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
