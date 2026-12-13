import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openTaskStore } from '../src/task-store.mjs';
import { APPROVAL_HEADER } from '../src/authority.mjs';
import { inboxDecisionDigest } from '../src/inbox-decision.mjs';
import { authority, turnHeaders, workerEnv } from '../fixtures/admission.mjs';

// #99 end to end, on a local fixture worker: `src/worker.mjs` in fixture mode, its real Pi Durable store on a file, and the
// real Task ledger the scheduler claims from. Nothing here is the ledger-only capacity fixture any more - the bound is read
// from `MANOLO_TASK_SLOTS`, the scheduler is the worker's own `createTaskLoop`, and every execution is a real Pi
// submission.
//
// What the test proves, in the order the issue states it:
//
//   * a Conversation turn admitted *after* the saturated work completes while the one private background slot is held
//     (interactive turns never queue behind it);
//   * a queued Task waits while the bound is full, and advances when the slot is released;
//   * an owner's Inbox answer is recorded once while the bound is full, the planned resume waits without being asked again,
//     and it resumes the *same* execution exactly once when the slot frees.
//
// A gate file and a real park make the ordering a fact instead of a race, so no assertion depends on a wall time: the held
// Task blocks inside its first model call until a gate file exists, and the parking Task posts its question through the
// real `post_inbox` tool, which releases its slot while the owner decides. A durable trigger records what each claim saw -
// the running count and the reservation count at the transition itself - so "the bound admitted one at a time" is read
// from the ledger's own history rather than sampled by a poll. The test never asserts that the worker is momentarily
// empty: between a park and the next tick it may legitimately claim again, and that is correctness, not a race.

const workerPath = fileURLToPath(new URL('../src/worker.mjs', import.meta.url));
const token = 'fixture-task-capacity-token';
const agentId = 'capacity-worker';
const owner = 'owner';
const derive = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
// The worker's own browser-session scope for this owner and agent: the ledger rows a Task is filed under and the session a
// Conversation turn joins are derived here exactly as the worker derives them, so the routes below reach the same state.
const sessionKey = derive('web-session', owner, agentId);
const scope = sessionKey;
const turnKey = id => derive('web', owner, agentId, id);

async function until(check, label, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(20);
  }
  assert.fail(`Timed out: ${label}`);
}

async function dataDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-task-capacity-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

function launch(t, dir, options = {}) {
  const child = spawn(process.execPath, [workerPath], {
    env: {
      MANOLO_DATA_DIR: dir, MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agentId, MANOLO_AGENT_TOKEN: token,
      MANOLO_CODING_TOOLS: '0', PORT: '0', ...workerEnv(), ...options,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let log = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { log += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { log += chunk; });
  const closed = once(child, 'close');
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    await closed;
  };
  t.after(stop);
  return {
    logs: () => log,
    async base() {
      const port = await until(() => {
        assert.equal(child.exitCode, null, log);
        return /Manolo worker listening on (\d+)/.exec(log)?.[1];
      }, 'worker listener');
      return `http://127.0.0.1:${port}`;
    },
  };
}

function call(base, path, { method = 'GET', body, headers } = {}) {
  return fetch(`${base}${path}`, {
    method, signal: AbortSignal.timeout(10_000),
    headers: {
      authorization: `Bearer ${token}`, ...(body !== undefined && { 'content-type': 'application/json' }),
      // The owner a relay would have asserted for every request below; the Task routes take it from here.
      'x-manolo-owner': owner,
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const json = async response => [response.status, await response.json()];

// A Conversation turn, admitted exactly as the relay admits one: bound by its scoped key and the admission token for the
// exact turn, owner, agent and text.
async function converse(base, id, text) {
  const scoped = turnKey(id);
  const response = await fetch(`${base}/v1/turns/${scoped}`, {
    method: 'PUT', signal: AbortSignal.timeout(10_000),
    headers: {
      authorization: `Bearer ${token}`, 'content-type': 'application/json',
      ...turnHeaders({ turn: scoped, owner, agent: agentId, input: text }),
    },
    body: JSON.stringify({ sessionId: sessionKey, text, clientId: id }),
  });
  assert.equal(response.status, 202, await response.clone().text());
  return until(async () => {
    // The client-facing read names the turn the way its owner knows it, which is the client ID - the scoped key is only
    // what the admission binds and Pi files the turn under.
    const [status, body] = await json(await call(base, `/v1/turns/${id}`));
    assert.equal(status, 200, JSON.stringify(body));
    return body.status !== 'pending' && body;
  }, `terminal turn ${id}`);
}

test('the private Task slot bounds work while a newer Conversation turn is served and an Inbox answer waits for the same execution', { timeout: 90_000 }, async t => {
  const dir = await dataDir(t);
  const gatePath = join(dir, 'release-the-held-task');
  const scriptPath = join(dir, 'post-inbox.json');
  await writeFile(scriptPath, JSON.stringify({
    steps: [{ name: 'post_inbox', args: { kind: 'question', title: 'Which date?', body: 'Which date should the report use?' } }],
  }));

  // Three Tasks, filed whole before the worker starts, in the order the issue describes: one that parks on a person, one
  // held inside its own model call, and one that has to wait behind the bound. Their not-before times are distinct and in
  // the past, so the claim order is the explicit one below even if all three were eligible at the same instant, rather than
  // an accident of insertion order. `observed_claims` is the ledger's own record of what each queued -> running transition
  // saw: how many rows were running and how many held a reservation, written by SQLite inside the claim's transaction.
  const filedAt = Date.now() - 60_000;
  const setup = openTaskStore(new DatabaseSync(join(dir, 'harness.sqlite')));
  const created = {};
  try {
    setup.db.exec(`CREATE TABLE observed_claims (running INTEGER, reserved INTEGER);
      CREATE TRIGGER observe_claim AFTER UPDATE OF status ON task_ledger
      WHEN NEW.status='running' AND OLD.status='queued' BEGIN
        INSERT INTO observed_claims (running, reserved) VALUES (
          (SELECT count(*) FROM task_ledger WHERE status='running'),
          (SELECT count(*) FROM task_ledger WHERE slot_held=1));
      END`);
    created.parked = setup.create({
      key: 'create-parked', owner, agent: agentId, scope, originTurnId: 'turn-origin',
      title: 'Asks the owner', input: `Ask one question before continuing.\nfixture-tool-script:${scriptPath}`,
      now: filedAt, notBefore: filedAt,
    }).id;
    created.held = setup.create({
      key: 'create-held', owner, agent: agentId, scope, originTurnId: 'turn-origin',
      title: 'Held execution', input: `Hold this execution until the gate opens.\nfixture:gate:${gatePath}`,
      now: filedAt + 1, notBefore: filedAt + 1,
    }).id;
    created.queued = setup.create({
      key: 'create-queued', owner, agent: agentId, scope, originTurnId: 'turn-origin',
      title: 'Queued behind the bound', input: 'Finish when claimed.\nfixture:finish',
      now: filedAt + 2, notBefore: filedAt + 2,
    }).id;
  } finally { setup.db.close(); }

  const worker = launch(t, dir, { MANOLO_TASK_SLOTS: '1', MANOLO_TASK_TICK_MS: '25' });
  const base = await worker.base();
  const db = new DatabaseSync(join(dir, 'harness.sqlite'), { readOnly: true });
  t.after(() => db.close());
  const row = id => db.prepare('SELECT * FROM task_ledger WHERE id=?').get(id);
  const items = id => db.prepare('SELECT * FROM task_inbox_items WHERE task_id=? ORDER BY rowid').all(id);
  const reserved = () => db.prepare('SELECT count(*) AS n FROM task_ledger WHERE slot_held=1').get().n;
  const running = () => db.prepare("SELECT count(*) AS n FROM task_ledger WHERE status='running'").get().n;

  // The bound is the worker's own configuration, and it is what the claim applies.
  assert.equal(row(created.queued).status, 'queued');

  // The parking Task runs, opens its question, and gives its slot back: a parked obligation consumes no execution slot.
  const question = await until(() => row(created.parked).status === 'waiting' && items(created.parked).find(item => item.status === 'open'),
    'the first Task parks its question');
  // The durable fact is the parked row's own slot, not a count of the whole worker taken at an arbitrary moment: the next
  // Task may already be claimed by the time this read happens, and that is the bound working.
  assert.equal(row(created.parked).slot_held, 0, 'a parked question holds no slot');
  assert.equal(row(created.parked).status, 'waiting');

  // The held Task then takes the only slot - and stays in it, because its first model call is waiting on a file this test
  // has not written. The queued Task has been eligible the whole time and is still queued.
  await until(() => row(created.held).status === 'running' && row(created.held).slot_held === 1 && row(created.held).admitted_submission_id,
    'the held Task reserves the only slot under a real submission');
  const heldExecution = row(created.held).execution_id;
  // The held row holds its own slot and the bound is one, so this is the bound's invariant, not a sampled empty window.
  assert.equal(reserved(), 1, 'exactly one reservation exists while the bound is full');
  assert.equal(row(created.queued).status, 'queued', 'the third Task was not claimed over the bound');
  assert.equal(row(created.queued).execution_id, null, 'a waiting Task has no execution of its own');
  assert.equal(running(), 1);

  // The owner answers the parked Task while the bound is full. The answer is recorded once - the receipt is the row - the
  // Task is queued to resume, and nothing is admitted: the slot is still held by the execution inside its gate.
  const respond = body => {
    const approval = authority.mintApproval({
      owner,
      agent: agentId,
      action: 'inbox.respond',
      digest: inboxDecisionDigest({
        taskId: created.parked,
        itemId: question.id,
        offerRevision: body?.offerRevision ?? null,
        action: body?.decline === true ? 'decline' : 'answer',
        choiceId: body?.choiceId ?? null,
        answer: body?.decline === true ? null : (body?.answer ?? null),
      }),
    });
    return call(base, `/v1/tasks/${created.parked}/inbox/${question.id}/respond`, {
      method: 'POST',
      body,
      headers: { [APPROVAL_HEADER]: approval },
    });
  };
  const [answered, receipt] = await json(await respond({ answer: 'Tuesday' }));
  assert.equal(answered, 200);
  assert.equal(receipt.itemId, question.id);
  assert.equal(receipt.taskId, created.parked);
  assert.equal(receipt.status, 'answered');
  assert.equal(receipt.taskStatus, 'queued');
  assert.equal(receipt.actor, owner);
  assert.equal(receipt.actorKind, 'human');
  assert.ok(receipt.receiptId);
  assert.deepEqual(await json(await respond({ answer: 'Tuesday' })), [200, receipt], 'a retry is the same receipt, not a second answer');
  assert.equal((await respond({ answer: 'Wednesday' })).status, 409, 'a different judgement of a closed item is refused');

  const parkedExecution = row(created.parked).execution_id;
  assert.equal(row(created.parked).status, 'queued');
  assert.equal(row(created.parked).execution_kind, 'resume');
  assert.equal(row(created.parked).slot_held, 0, 'the queued resume waits without a reservation');
  assert.match(row(created.parked).context, /Tuesday/, 'the recorded answer is what the resume will carry');
  assert.equal(items(created.parked)[0].response, 'Tuesday');

  // The Conversation is served while the background bound is full: a newer turn is admitted and settles, and the ledger
  // still holds one execution. Two turns, so the assertion covers more than one scheduler pass behind the gate.
  const first = await converse(base, 'while-saturated-1', 'Answer this while the background bound is full.');
  assert.equal(first.status, 'done');
  assert.match(first.text, /Fixture: Answer this while the background bound is full\./);
  const second = await converse(base, 'while-saturated-2', 'This turn is newer than the saturated work.');
  assert.equal(second.status, 'done');
  assert.equal(row(created.held).status, 'running', 'the held Task never lost its slot to a Conversation turn');
  assert.equal(row(created.held).execution_id, heldExecution);
  assert.equal(row(created.parked).status, 'queued', 'the Inbox resume is still waiting for room');
  assert.equal(row(created.queued).status, 'queued');
  assert.equal(running(), 1);
  assert.equal(reserved(), 1);

  // Release the gate. The held Task finishes on its own, its slot is returned, and the waiters advance in ledger order:
  // the answered resume claims first, then the queued Task.
  await writeFile(gatePath, 'released');
  await until(() => row(created.held).status === 'done', 'the held Task finishes once its gate opens');

  await until(() => row(created.parked).status === 'done', 'the answered Task resumes and finishes');
  assert.equal(row(created.parked).execution_id, parkedExecution, 'the resume is the same execution, not a second one');
  const delivered = items(created.parked);
  assert.equal(delivered.length, 1, 'the question exists once');
  assert.equal(delivered[0].status, 'answered');
  assert.ok(delivered[0].delivered_at, 'the resume delivery has its own receipt');
  assert.equal(delivered[0].response, 'Tuesday');
  const responses = db.prepare("SELECT count(*) AS n FROM task_events WHERE task_id=? AND kind='response'").get(created.parked).n;
  assert.equal(responses, 1, 'the answer was recorded once');

  await until(() => row(created.queued).status === 'done', 'the queued Task advances after the slot is released');
  assert.equal(row(created.queued).execution_id !== null, true, 'the queued Task really ran');

  // The bound was never exceeded. Every queued -> running transition in this local fixture worker saw exactly one running
  // row and exactly one reservation - the reservation that transition itself took - instead of inheriting a leftover slot.
  // Four claims in all - the parking start, the held start, the answered resume and the Task that waited for room - and the
  // counts are the claim's own durable evidence, not a poll that could catch the worker between a park and the next tick.
  const observed = db.prepare('SELECT running, reserved FROM observed_claims ORDER BY rowid').all();
  assert.equal(observed.length, 4, `four claims were observed, got ${JSON.stringify(observed)}`);
  assert.deepEqual(observed.map(entry => entry.running), [1, 1, 1, 1],
    `no transition ran two background executions, got ${JSON.stringify(observed)}`);
  assert.deepEqual(observed.map(entry => entry.reserved), [1, 1, 1, 1],
    `no transition found a slot it did not take, got ${JSON.stringify(observed)}`);
  // And with every Task settled, nothing is left reserved.
  assert.equal(reserved(), 0, 'a finished worker holds no slot');
});
