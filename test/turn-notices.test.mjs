import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { key } from '../src/relay-config.mjs';
import { OWNER_HEADER } from '../src/authority.mjs';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createRegistry, defineExtension, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { RELAY_ENV, turnHeaders, workerEnv } from '../fixtures/admission.mjs';
import { createTaskPod } from '../fixtures/task-pod-harness.mjs';
import { selectNotices } from '../src/task-notices.mjs';
import { turnService } from '../src/worker.mjs';
import { createWorkerModels } from '../src/worker-runtime.mjs';

// Notice binding (design §6 "Notice binding", §11 D8). A Task notice is delivered once, by the turn that actually carried
// it. Since S2b the whole path is the pod's: the ledger is in the worker, the admission selects what the turn may carry and
// stamps what it did carry, and `turn_notices` is the authority the projection is repaired from. The relay neither offers
// nor stamps a notice.
//
// The window these assertions close: a stamp written for the notices a *caller offered* would let a replay of a turn that
// already existed consume notices that turn had never seen, and the conversation would never hear about them.
const addr = port => `http://127.0.0.1:${port}`;
const basic = (user, password) => ({ authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` });
const instructionsProbe = 'fixture:instructions';

async function until(check, label) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(25);
  }
  assert.fail(`Timed out: ${label}`);
}

function start(t, file, env) {
  const child = spawn(process.execPath, [fileURLToPath(new URL(`../src/${file}.mjs`, import.meta.url))], {
    env: { PATH: process.env.PATH, ...(file === 'relay' ? RELAY_ENV : workerEnv()), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { log += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { log += chunk; });
  const closed = once(child, 'exit');
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  return {
    log: () => log,
    async port(re) {
      return until(() => {
        assert.equal(child.exitCode, null, log);
        return Number(re.exec(log)?.[1]) || undefined;
      }, `${file} listener`);
    },
    async stop(signal = 'SIGTERM') { child.kill(signal); await closed; },
  };
}

test('a replayed turn does not consume a Task notice, and the notice reaches the next turn once', { timeout: 60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'manolo-notices-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { CANARY_TOKEN: randomBytes(24).toString('hex'), OWNER_PASSWORD: randomBytes(24).toString('hex') };
  const relayData = join(root, 'relay');
  const workerData = join(root, 'worker');
  const conf = join(root, 'relay.json');
  const worker = start(t, 'worker', {
    CANARY_TOKEN: env.CANARY_TOKEN, MANOLO_AGENT_ID: 'canary', MANOLO_AGENT_TOKEN: env.CANARY_TOKEN,
    MANOLO_DATA_DIR: workerData, MANOLO_MODE: 'fixture', MANOLO_CODING_TOOLS: '0', MANOLO_FIXTURE_TOOLS: '1',
    MANOLO_FIXTURE_INSPECT_SETUP: '1', PORT: '0',
  });
  const workerUrl = addr(await worker.port(/worker listening on (\d+)/));
  await writeFile(conf, JSON.stringify({
    agents: { canary: { url: workerUrl, tokenEnv: 'CANARY_TOKEN' } },
    owners: { owner: { agent: 'canary', passwordEnv: 'OWNER_PASSWORD' } }, routes: [], inbox: [],
  }));
  const relay = start(t, 'relay', {
    ...env, MANOLO_RELAY_CONFIG: conf, MANOLO_DATA_DIR: relayData, MANOLO_WORK_SESSION_AGENT: 'canary',
    PORT: '0', MANOLO_INTERNAL_PORT: '0',
  });
  const web = addr(await relay.port(/web listening on .*:(\d+)/));
  const auth = basic('owner', env.OWNER_PASSWORD);
  const mutation = { 'x-manolo-request': '1' };
  const request = (path, method = 'GET', body) => fetch(`${web}${path}`, {
    method, headers: { ...auth, ...(body && { 'content-type': 'application/json' }), ...mutation },
    body: body && JSON.stringify(body), signal: AbortSignal.timeout(5000),
  });

  const ledger = () => {
    // The ledger is the pod's own database now (design §4/S2), beside the turns it schedules.
    const db = new DatabaseSync(join(workerData, 'harness.sqlite'));
    db.exec('PRAGMA busy_timeout = 2000');
    return db;
  };
  // One undelivered Task notice, in the scope the browser conversation is filed under. Its identity is the row's `seq`,
  // which is what travels with the notice text, so the admission that carries it stamps exactly this event.
  const notice = (text) => {
    const db = ledger();
    try {
      const scope = key('web-session', 'owner', 'canary');
      db.prepare(`INSERT INTO task_events(task_id,scope,kind,text,created_at) VALUES(?,?,?,?,?)`)
        .run('a'.repeat(32), scope, 'outcome', text, new Date().toISOString());
      return db.prepare('SELECT seq FROM task_events ORDER BY seq DESC LIMIT 1').get().seq;
    } finally { db.close(); }
  };
  const delivery = seq => {
    const db = ledger();
    try {
      const row = db.prepare('SELECT delivered_at, turn_id, submission_id FROM task_events WHERE seq=?').get(seq);
      // The submission is asserted as "some submission, recorded", never as a value the test mints: the only thing that may
      // write it is the admission that carried the notice.
      return { delivered_at: row.delivered_at, turn_id: row.turn_id, submission: typeof row.submission_id === 'string' };
    } finally { db.close(); }
  };
  const admit = async (id, text = instructionsProbe) => {
    const response = await request('/api/turns', 'POST', { id, text });
    assert.equal(response.status, 200, await response.clone().text());
  };
  const settled = async id => until(async () => {
    const turn = await (await request(`/api/turns/${id}`)).json();
    return turn.status !== 'pending' && turn;
  }, `settled turn ${id}`);

  // A turn admitted while no notice exists carries none, and stamping nothing is not the same as stamping everything.
  await admit('early');
  const early = await settled('early');
  assert.equal(early.text.includes('Task notifications since your last turn'), false);

  // A notice appears after that turn was admitted. Its replay offers the notice to a turn that already exists: the worker
  // attaches nothing and reports nothing, so the notice stays owed to the next turn instead of being consumed here.
  const first = notice('NOTICE-ONE: the review task finished');
  await admit('early');
  assert.deepEqual(delivery(first), { delivered_at: null, turn_id: null, submission: false }, 'a replay stamps no delivery');

  // The next new turn carries it, and it is stamped exactly once - for the turn that carried it.
  await admit('carrying');
  const carrying = await settled('carrying');
  assert.match(carrying.text, /NOTICE-ONE/, carrying.text);
  const stamped = delivery(first);
  assert.ok(stamped.delivered_at, 'the carrying turn stamped the notice');
  assert.deepEqual([stamped.turn_id, stamped.submission], ['carrying', true], 'the delivery names the turn and the submission');

  // A notice raised after a turn carried an earlier one is not consumed by replaying that turn either: the replay reports
  // the notices it actually carried, and the new one is only stamped by the turn that carries it.
  const second = notice('NOTICE-TWO: the export task finished');
  await admit('carrying');
  assert.deepEqual(delivery(second), { delivered_at: null, turn_id: null, submission: false });
  // The earlier notice keeps the one stamp it already had: a replay never re-stamps it for a turn that did not carry it.
  assert.deepEqual(delivery(first), stamped);

  await admit('later');
  const later = await settled('later');
  assert.match(later.text, /NOTICE-TWO/, later.text);
  assert.equal(later.text.includes('NOTICE-ONE'), false, 'a delivered notice is not offered again');
  assert.equal(delivery(second).turn_id, 'later');

  // And the worker's own record agrees with the relay's: the notices each admission attached, one row per turn and notice.
  const turns = new DatabaseSync(join(workerData, 'harness.sqlite'));
  try {
    const perTurn = turns.prepare(`SELECT t.client_id AS turn, group_concat(n.seq) AS seqs FROM turns t
      LEFT JOIN turn_notices n ON n.turn = t.id GROUP BY t.id ORDER BY t.rowid`).all();
    assert.deepEqual(perTurn.map(row => [row.turn, row.seqs]), [['early', null], ['carrying', String(first)], ['later', String(second)]]);
  } finally { turns.close(); }
});

// The window the two-connection design leaves open (design §6, §11 D8), in its worst case: Pi admitted the turn, and *every*
// pod-side record of that admission is gone - the turn row, its token, its notice authority and the ledger projection. Pi
// holds the turn, so a retry finds it already admitted and is not an admission: it records the row and the token and stamps
// nothing it selected, and the notices stay owed to the conversation's next turn.
//
// This is deliberately the wiped case rather than the recoverable one. A real death between Pi's admission and the turn row
// leaves the notice *claim* behind, and the claim is what makes the recovery possible - Pi's own record names the submission
// the turn was admitted under, so the notices are stamped for that turn instead of being delivered twice. That repair is
// proved against the ledger and Pi's record in `test/task-invariants.test.mjs` ("notices: a claim survives the crash ..."),
// because it cannot be observed through a request that has lost every record of the first one.
test('a retry that finds the turn already admitted stamps none of the notices it selected', { timeout: 60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'manolo-notice-retry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = join(root, 'worker');
  const agent = 'canary';
  const workerToken = 'fixture-notice-retry-token';
  const worker = start(t, 'worker', {
    MANOLO_AGENT_ID: agent, MANOLO_AGENT_TOKEN: workerToken, MANOLO_DATA_DIR: data, MANOLO_MODE: 'fixture',
    MANOLO_CODING_TOOLS: '0', MANOLO_FIXTURE_TOOLS: '1', MANOLO_FIXTURE_INSPECT_SETUP: '1', PORT: '0',
    // The scheduler is off to the side of this: what is asserted is the admission path, not a period the test outlasts.
    MANOLO_INBOX_DRAIN_MS: '0', MANOLO_TASK_TICK_MS: '0',
  });
  const base = addr(await worker.port(/worker listening on (\d+)/));
  const session = key('web-session', 'owner', agent);
  const scoped = clientId => key('web', 'owner', agent, clientId);
  const notices = ['NOTICE-FIRST: the review task finished', 'NOTICE-SECOND: the export task finished'];

  // One submission exactly as the relay makes it: bound to the scoped key and the owner assertion. The notices it carries
  // are chosen by the worker from its own ledger now, so the body names none.
  const submit = async clientId => {
    const id = scoped(clientId);
    const response = await fetch(`${base}/v1/turns/${id}`, {
      method: 'PUT', signal: AbortSignal.timeout(5000),
      headers: {
        authorization: `Bearer ${workerToken}`, 'content-type': 'application/json',
        ...turnHeaders({ turn: id, owner: 'owner', agent, input: instructionsProbe }),
      },
      body: JSON.stringify({ sessionId: session, text: instructionsProbe, workSessions: true, clientId }),
    });
    const body = await response.text();
    assert.ok([200, 202].includes(response.status), body);
    return response.status;
  };
  const settled = clientId => until(async () => {
    const response = await fetch(`${base}/v1/turns/${clientId}`, {
      headers: { authorization: `Bearer ${workerToken}`, [OWNER_HEADER]: 'owner' },
    });
    if (response.status === 404) return undefined;
    assert.equal(response.status, 200, await response.clone().text());
    const turn = await response.json();
    return turn.status !== 'pending' && turn;
  }, `settled turn ${clientId}`);
  const database = () => {
    const db = new DatabaseSync(join(data, 'harness.sqlite'));
    db.exec('PRAGMA busy_timeout = 5000');
    return db;
  };
  // Two undelivered notices in this conversation's scope: the supply the admission selects from, straight into the ledger the
  // pod owns.
  const pending = () => {
    const db = database();
    try {
      for (const text of notices) {
        db.prepare(`INSERT INTO task_events(task_id,scope,kind,text,created_at) VALUES(?,?,'outcome',?,?)`)
          .run('a'.repeat(32), session, text, new Date().toISOString());
      }
      return db.prepare('SELECT seq FROM task_events ORDER BY seq').all().map(row => String(row.seq));
    } finally { db.close(); }
  };
  const stamp = () => {
    const db = database();
    try {
      return db.prepare('SELECT seq, turn_id, submission_id FROM task_events ORDER BY seq').all()
        .map(row => [String(row.seq), row.turn_id, typeof row.submission_id === 'string']);
    } finally { db.close(); }
  };
  const stored = clientId => {
    const db = database();
    try {
      const id = scoped(clientId);
      const count = sql => db.prepare(sql).get(id).n;
      return {
        row: count('SELECT count(*) AS n FROM turns WHERE id=?') === 1,
        token: count('SELECT count(*) AS n FROM turn_admissions WHERE turn=?') === 1,
        notices: db.prepare('SELECT seq FROM turn_notices WHERE turn=? ORDER BY seq').all(id).map(row => row.seq),
      };
    } finally { db.close(); }
  };
  // The crash, made observable: the turn row, its token, its notice stamps and the ledger's projection are all gone, while
  // the turn Pi admitted is not - which is exactly the state a retry arrives into.
  const beforeTheRow = clientId => {
    const db = database();
    try {
      const id = scoped(clientId);
      db.prepare('DELETE FROM turn_notices WHERE turn=?').run(id);
      db.prepare('DELETE FROM turn_admissions WHERE turn=?').run(id);
      db.prepare('DELETE FROM turns WHERE id=?').run(id);
      db.prepare('UPDATE task_events SET delivered_at=NULL, turn_id=NULL, submission_id=NULL').run();
    } finally { db.close(); }
  };

  const seqs = pending();
  // A genuinely new admission carries everything owed: that is the baseline the retry is measured against.
  assert.match(String(await submit('carrying')), /^20[02]$/);
  const carrying = await settled('carrying');
  assert.match(carrying.text, /NOTICE-FIRST/, carrying.text);
  assert.match(carrying.text, /NOTICE-SECOND/, carrying.text);
  assert.deepEqual(stored('carrying'), { row: true, token: true, notices: seqs.map(Number) });
  assert.deepEqual(stamp(), seqs.map(seq => [seq, 'carrying', true]));

  // Pi holds the turn; the pod holds nothing. The retry selects the same notices again - they are owed, because no stamp
  // survived - but it is not an admission, so it stamps none of them.
  beforeTheRow('carrying');
  assert.deepEqual(stored('carrying'), { row: false, token: false, notices: [] });
  assert.match(String(await submit('carrying')), /^20[02]$/);
  assert.deepEqual(stored('carrying'), { row: true, token: true, notices: [] },
    'the row and the token are recorded for the retry; the notices it selected are not');
  assert.deepEqual(stamp(), seqs.map(seq => [seq, null, false]), 'and the projection records no delivery either');

  // An identical replay, now that the row exists, stamps nothing either: the guarantee that a replay cannot stamp twice.
  assert.match(String(await submit('carrying')), /^20[02]$/);
  assert.deepEqual(stored('carrying'), { row: true, token: true, notices: [] });

  // What the turn never carried is still owed, and the next turn carries both notices.
  assert.match(String(await submit('later')), /^20[02]$/);
  const later = await settled('later');
  assert.match(later.text, /NOTICE-FIRST/, later.text);
  assert.match(later.text, /NOTICE-SECOND/, later.text);
  assert.deepEqual(stored('later'), { row: true, token: true, notices: seqs.map(Number) });
  assert.deepEqual(stamp(), seqs.map(seq => [seq, 'later', true]));
  assert.deepEqual(stored('carrying').notices, [], 'the retried turn never claims a notice it did not carry');
});

test('same-turn admissions make one notice claim, and recovery stamps only what the winner carried', async t => {
  const pod = await createTaskPod(t);
  const registry = createRegistry();
  const extension = defineExtension({ name: 'notice-race-fixture' });
  registry.install(extension);
  const { models, model } = await createWorkerModels({ mode: 'fixture', agentId: 'agent' }, { MANOLO_FIXTURE_INSPECT_SETUP: '1' });
  const harness = await Harness.open(await openNodeSqliteStorage(pod.path), { registry, models }, context);
  t.after(() => harness.close(context));
  pod.tasks.attach(harness);
  harness.resume();

  const gates = Array.from({ length: 2 }, () => ({ entered: Promise.withResolvers(), resume: Promise.withResolvers() }));
  let next = 0;
  const turns = turnService(harness, model, undefined, 'Race fixture instructions.', text => text, undefined,
    extension, extension, () => {
      const gate = gates[next++];
      gate.entered.resolve();
      return gate.resume.promise;
    });
  const id = 'pi-turn';
  const turn = 'stored-turn';
  const body = { sessionId: pod.scope, text: instructionsProbe, workSessions: true };
  const taskId = pod.createTask();
  const event = text => pod.store.db.prepare(
    "INSERT INTO task_events(task_id,scope,kind,text,created_at) VALUES(?,?,'outcome',?,?) RETURNING seq",
  ).get(taskId, pod.scope, text, new Date(pod.clock.now).toISOString()).seq;
  const selections = [];
  const submit = (name, observed) => turns.put(id, body, {
    observed,
    claim: () => {
      const notes = selectNotices(pod.store, {
        ...body, turn, piTurn: id, beforeAdmission: true, now: pod.clock.now,
      });
      selections.push([name, notes.map(note => note.seq)]);
      return { turn, notes };
    },
  });

  // Both requests see the turn absent. A would select nothing if it claimed at that read. B arrives after the
  // notice and would reserve it under A's turn, then lose admission. Neither request projects a turn row or stamp.
  const winner = {};
  const loser = {};
  const first = submit('A', winner);
  await gates[0].entered.promise;
  const carried = event('NOTICE-CARRIED');
  const second = submit('B', loser);
  await gates[1].entered.promise;
  gates[0].resume.resolve('');
  await first;
  gates[1].resume.resolve('');
  await second;

  const settled = await until(async () => {
    const result = await turns.get(id);
    return result.status !== 'pending' && result;
  }, 'race winner');
  // Also model a stray reservation with no committed receipt, as if its reserving attempt lost and then died.
  const stray = event('NOTICE-STRANDED');
  pod.store.db.prepare('INSERT INTO task_notice_claims(seq,turn,created_at,before_admission,pi_turn) VALUES(?,?,?,1,?)')
    .run(stray, turn, new Date(pod.clock.now).toISOString(), id);
  await t.test('only the committed receipt is repairable', async () => {
    assert.equal(await pod.loop.repairNotices(), 1);
  });
  await t.test('the losing request never selects from its stale snapshot', () => {
    assert.deepEqual(selections, [['A', [carried]]]);
  });
  assert.deepEqual(winner.noticeReceipt, { turn, seqs: [carried] });
  assert.deepEqual(loser, winner, 'the loser sees the existing submission, not its own claim');
  assert.equal(settled.status, 'done');
  assert.match(settled.text, /NOTICE-CARRIED/);
  assert.doesNotMatch(settled.text, /NOTICE-STRANDED/);
  assert.deepEqual(
    pod.store.db.prepare('SELECT submission_id FROM task_events ORDER BY seq').all().map(row => row.submission_id),
    [String(winner.submissionId), null],
  );
  assert.deepEqual(pod.store.noticeClaims(), [], 'the unbound reservation is released even while young');
  assert.deepEqual(selectNotices(pod.store, {
    ...body, turn: 'next-turn', piTurn: 'next-pi-turn', beforeAdmission: true, now: pod.clock.now,
  }).map(note => note.seq), [stray]);
});
