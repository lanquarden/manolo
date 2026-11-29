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
import { RELAY_ENV, turnHeaders, workerEnv } from '../fixtures/admission.mjs';

// Notice binding (design §6 "Notice binding"). A Task notice is delivered once, by the turn that actually carried it. The
// window this closes: the relay used to stamp "delivered" for the notices it *offered*, so a replay of a turn that already
// existed consumed notices that turn had never seen - and the conversation never heard about them.
//
// The worker stamps the notices its admission transaction attached and reports them; the relay records delivery for what
// the worker reports and for nothing else. These are the assertions that make that ordering real, driven end to end
// through the relay a browser uses.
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
    const db = new DatabaseSync(join(relayData, 'relay.sqlite'));
    db.exec('PRAGMA busy_timeout = 2000');
    return db;
  };
  // One undelivered Task notice, in the scope the browser conversation is filed under. Its identity is the row's `seq`,
  // which is what travels with the notice text so the relay can stamp a delivery for exactly this event.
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
      return { ...db.prepare('SELECT delivered_at, turn_id FROM task_events WHERE seq=?').get(seq) };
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
  assert.deepEqual(delivery(first), { delivered_at: null, turn_id: null }, 'a replay stamps no delivery');

  // The next new turn carries it, and it is stamped exactly once - for the turn that carried it.
  await admit('carrying');
  const carrying = await settled('carrying');
  assert.match(carrying.text, /NOTICE-ONE/, carrying.text);
  const stamped = delivery(first);
  assert.ok(stamped.delivered_at, 'the carrying turn stamped the notice');
  assert.equal(stamped.turn_id, 'carrying');

  // A notice raised after a turn carried an earlier one is not consumed by replaying that turn either: the replay reports
  // the notices it actually carried, and the new one is only stamped by the turn that carries it.
  const second = notice('NOTICE-TWO: the export task finished');
  await admit('carrying');
  assert.deepEqual(delivery(second), { delivered_at: null, turn_id: null });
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

// The window the worker-side stamp leaves open (design §6 "Notice binding"): Pi admits the turn, the process dies before
// the projection row is written, and the relay retries the submission with the notices it still believes are owed. The
// retry finds the turn already admitted, so it carries none of them - and a store that stamped them anyway would mark
// delivered a notice that turn never saw, and the conversation would never hear about it. So the admission path is told
// which of the two calls it is: a genuine admission stamps its notices, and a retry stamps nothing while still recording
// the row and the token. The notices stay owed to the next turn.
test('a retry that finds the turn already admitted stamps none of the notices it offers', { timeout: 60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'manolo-notice-retry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const data = join(root, 'worker');
  const agent = 'canary';
  const workerToken = 'fixture-notice-retry-token';
  const worker = start(t, 'worker', {
    MANOLO_AGENT_ID: agent, MANOLO_AGENT_TOKEN: workerToken, MANOLO_DATA_DIR: data, MANOLO_MODE: 'fixture',
    MANOLO_CODING_TOOLS: '0', MANOLO_FIXTURE_TOOLS: '1', MANOLO_FIXTURE_INSPECT_SETUP: '1', PORT: '0',
    // The tick is off on purpose: what is asserted here is the admission path, not a period the test outlasts.
    MANOLO_INBOX_DRAIN_MS: '0',
  });
  const base = addr(await worker.port(/worker listening on (\d+)/));
  const session = key('web-session', 'owner', agent);
  const scoped = clientId => key('web', 'owner', agent, clientId);
  const notices = ['NOTICE-FIRST: the review task finished', 'NOTICE-SECOND: the export task finished'];

  // One submission exactly as the relay makes it: bound to the scoped key, the owner assertion, and the notice text it
  // was assembled with. `reported` is the worker's own answer for which notices the turn actually carries.
  const submit = async (clientId, offer = []) => {
    const id = scoped(clientId);
    const response = await fetch(`${base}/v1/turns/${id}`, {
      method: 'PUT', signal: AbortSignal.timeout(5000),
      headers: {
        authorization: `Bearer ${workerToken}`, 'content-type': 'application/json',
        ...turnHeaders({ turn: id, owner: 'owner', agent, input: instructionsProbe }),
      },
      body: JSON.stringify({
        sessionId: session, text: instructionsProbe, workSessions: true, clientId,
        ...(offer.length > 0 && { noticeIds: offer, taskNotices: offer.map(seq => notices[seq]) }),
      }),
    });
    const body = await response.text();
    assert.ok([200, 202].includes(response.status), body);
    return response.headers.get('x-manolo-notices') ?? '';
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
  // The three rows one admission writes, and the one write that survives the harness: Pi's own submission.
  const database = () => {
    const db = new DatabaseSync(join(data, 'harness.sqlite'));
    db.exec('PRAGMA busy_timeout = 5000');
    return db;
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
  // The crash the fix is about, made observable: the projection row, the token and the notice stamps are gone, while the
  // turn Pi admitted is not - which is exactly the state a relay retry arrives into.
  const beforeTheRow = clientId => {
    const db = database();
    try {
      const id = scoped(clientId);
      db.prepare('DELETE FROM turn_notices WHERE turn=?').run(id);
      db.prepare('DELETE FROM turn_admissions WHERE turn=?').run(id);
      db.prepare('DELETE FROM turns WHERE id=?').run(id);
    } finally { db.close(); }
  };

  // A genuinely new admission carries the notice it was assembled with: that is the baseline the retry is measured against.
  assert.equal(await submit('carrying', [0]), '0');
  const carrying = await settled('carrying');
  assert.match(carrying.text, /NOTICE-FIRST/, carrying.text);
  assert.deepEqual(stored('carrying'), { row: true, token: true, notices: [0] });

  // Pi holds the turn; the row does not. The relay retries, offering the notice it still thinks is owed plus the one that
  // appeared while the pod was down. The retry carries neither, so it must report neither and stamp neither.
  beforeTheRow('carrying');
  assert.deepEqual(stored('carrying'), { row: false, token: false, notices: [] });
  assert.equal(await submit('carrying', [0, 1]), '', 'a retry carries no notices, so it reports none');
  assert.deepEqual(stored('carrying'), { row: true, token: true, notices: [] },
    'the row and the token are recorded for the retry; the notices it offered are not');

  // An identical replay, now that the row exists, stamps nothing either: the guarantee that a replay cannot stamp twice.
  assert.equal(await submit('carrying', [0, 1]), '');
  assert.deepEqual(stored('carrying'), { row: true, token: true, notices: [] });

  // What the turn never carried is still owed, and the next turn carries both notices and reports them.
  assert.equal(await submit('later', [0, 1]), '0,1');
  const later = await settled('later');
  assert.match(later.text, /NOTICE-FIRST/, later.text);
  assert.match(later.text, /NOTICE-SECOND/, later.text);
  assert.deepEqual(stored('later'), { row: true, token: true, notices: [0, 1] });
  assert.deepEqual(stored('carrying').notices, [], 'the retried turn never claims a notice it did not carry');
});
