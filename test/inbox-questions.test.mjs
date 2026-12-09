import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { openRelayStore } from '../src/relay-store.mjs';
import { OWNER_HEADER } from '../src/authority.mjs';
import { RELAY_ENV, turnHeaders, workerEnv } from '../fixtures/admission.mjs';

// Inbox questions belong to the agent's pod (design §2, §9/S1). These tests drive the routes the worker now owns, then
// prove the two windows the move has to close: an answer whose continuation was never admitted, and a question the relay
// could still answer from its own copy.
const workerPath = fileURLToPath(new URL('../src/worker.mjs', import.meta.url));
const token = 'fixture-private-inbox-token';
const agentId = 'canary';
const relayKey = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const scopedTurn = (owner, id) => relayKey('web', owner, agentId, id);
const addr = port => `http://127.0.0.1:${port}`;
const basic = (user, password) => ({ authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` });

async function until(check, label, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(25);
  }
  assert.fail(`Timed out: ${label}`);
}

async function dataDir(t, name) {
  const dir = await mkdtemp(join(tmpdir(), name));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function launch(t, dir, options = {}) {
  const child = spawn(process.execPath, [workerPath], {
    env: {
      MANOLO_DATA_DIR: dir, MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agentId, MANOLO_AGENT_TOKEN: token,
      MANOLO_CODING_TOOLS: '0', PORT: '0', ...workerEnv(['owner', 'tester']), ...options,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { log += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { log += chunk; });
  const closed = once(child, 'exit');
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  return {
    logs: () => log,
    kill: async signal => { child.kill(signal); await closed; },
    async url() {
      const port = await until(() => {
        assert.equal(child.exitCode, null, log);
        return /Manolo worker listening on (\d+)/.exec(log)?.[1];
      }, 'worker listener');
      return addr(port);
    },
  };
}

function call(base, path, { method = 'GET', owner, body, headers = {} } = {}) {
  return fetch(`${base}${path}`, {
    method, signal: AbortSignal.timeout(5000),
    headers: {
      authorization: `Bearer ${token}`, ...(owner && { [OWNER_HEADER]: owner }),
      ...(body !== undefined && { 'content-type': 'application/json' }), ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function json(response) {
  return [response.status, await response.json()];
}

// A turn this worker holds, admitted exactly as the relay admits one: bound by its scoped key and the owner assertion.
async function submit(base, owner, id, text = 'Start here') {
  const scoped = scopedTurn(owner, id);
  const response = await call(base, `/v1/turns/${scoped}`, {
    method: 'PUT',
    owner,
    body: { sessionId: relayKey('web-session', owner, agentId), text, clientId: id },
    headers: turnHeaders({ turn: scoped, owner, agent: agentId, input: text }),
  });
  assert.equal(response.status, 202, await response.clone().text());
  return scoped;
}

const ask = (base, owner, parentTurn, prompt = 'Which date?', idem = 'question-1') => call(base, '/v1/inbox/question', {
  method: 'POST', owner, body: { turnId: parentTurn, prompt }, headers: { 'idempotency-key': idem },
});

test('the worker owns the question, isolates it by owner, and answers it exactly once', { timeout: 30_000 }, async t => {
  const base = await launch(t, await dataDir(t, 'manolo-inbox-owner-'), { MANOLO_INBOX_DRAIN_MS: '50' }).url();
  const parent = await submit(base, 'owner', 'origin');
  const otherParent = await submit(base, 'tester', 'outside');

  // The asking direction is still a tool call inside a turn: it is authorised by the worker's own token and scoped to the
  // owner the relay resolved, and it refuses anything the relay would have refused.
  assert.equal((await ask(base, undefined, parent)).status, 401, 'a request without a bearer is refused');
  assert.equal((await fetch(`${base}/v1/inbox/question`, { method: 'POST' })).status, 401);
  for (const headers of [{}, { 'idempotency-key': 'bad*key' }, { 'idempotency-key': 'x'.repeat(129) }]) {
    assert.equal((await call(base, '/v1/inbox/question', {
      method: 'POST', owner: 'owner', body: { turnId: parent, prompt: 'Which date?' }, headers,
    })).status, 400);
  }
  for (const body of [{ turnId: parent }, { turnId: parent, prompt: ' ' }, { turnId: parent, prompt: 'x'.repeat(2001) },
    { turnId: parent, prompt: 'Which date?', extra: true }, { turnId: 'origin', prompt: 'Which date?' }]) {
    assert.equal((await call(base, '/v1/inbox/question', {
      method: 'POST', owner: 'owner', body, headers: { 'idempotency-key': 'question-1' },
    })).status, 400, JSON.stringify(body));
  }
  // A turn that belongs to another owner, another agent, or nobody is the same refusal: the question cannot be used to
  // probe which turns exist.
  assert.equal((await ask(base, 'owner', otherParent)).status, 404);
  assert.equal((await ask(base, 'owner', 'f'.repeat(64))).status, 404);
  assert.equal((await ask(base, 'tester', parent)).status, 404);
  assert.equal((await ask(base, 'nobody', parent)).status, 403);

  const [created, opened] = await json(await ask(base, 'owner', parent));
  assert.equal(created, 200);
  assert.deepEqual(opened, { id: opened.id, status: 'open' });
  assert.equal(opened.id.length, 64);
  // The same tool call is the same question; a different prompt or a second key for the same turn is a conflict.
  assert.deepEqual(await json(await ask(base, 'owner', parent)), [200, opened]);
  assert.equal((await ask(base, 'owner', parent, 'Different?')).status, 409);
  assert.equal((await ask(base, 'owner', parent, 'Which date?', 'question-2')).status, 409);

  // The list is owner-scoped: one owner's open item is another owner's empty Inbox, and a foreign answer is the same 404
  // as a missing one. Every row also carries the time it was asked, which is what the Inbox sorts its mixed question list by.
  const [openStatus, openInbox] = await json(await call(base, '/v1/inbox', { owner: 'owner' }));
  assert.equal(openStatus, 200);
  assert.equal(openInbox.questions.length, 1);
  assert.equal(Number.isFinite(Date.parse(openInbox.questions[0].createdAt)), true, JSON.stringify(openInbox.questions[0]));
  assert.deepEqual(openInbox.questions.map(({ createdAt, ...row }) => row), [
    { id: opened.id, parentTurnId: 'origin', prompt: 'Which date?', status: 'open' },
  ]);
  assert.deepEqual(await json(await call(base, '/v1/inbox', { owner: 'tester' })), [200, { questions: [] }]);
  assert.equal((await call(base, '/v1/inbox')).status, 401);
  assert.equal((await call(base, '/v1/inbox', { owner: 'nobody' })).status, 403);
  assert.equal((await call(base, `/v1/inbox/${'f'.repeat(64)}/respond`, { method: 'POST', owner: 'owner', body: { answer: 'Tuesday' } })).status, 404);
  assert.equal((await call(base, `/v1/inbox/${opened.id}/respond`, { method: 'POST', owner: 'tester', body: { answer: 'Tuesday' } })).status, 404);

  const path = `/v1/inbox/${opened.id}/respond`;
  for (const body of [{}, { answer: ' ' }, { decline: false }, { answer: 'Tuesday', decline: true }, { answer: 'x'.repeat(4001) }]) {
    assert.equal((await call(base, path, { method: 'POST', owner: 'owner', body })).status, 400, JSON.stringify(body));
  }
  const answer = () => call(base, path, { method: 'POST', owner: 'owner', body: { answer: 'Tuesday' } });
  const [first, second] = await Promise.all([answer(), answer()]);
  const [[firstStatus, receipt], [secondStatus, duplicate]] = [await json(first), await json(second)];
  assert.equal(firstStatus, 200);
  assert.equal(secondStatus, 200);
  assert.equal(receipt.status, 'answered');
  assert.equal(receipt.continuationTurnId, `inbox-answer-${opened.id}`);
  assert.deepEqual(duplicate, receipt, 'a concurrent replay is the same receipt');
  assert.deepEqual(await json(await answer()), [200, receipt]);
  assert.equal((await call(base, path, { method: 'POST', owner: 'owner', body: { answer: 'Wednesday' } })).status, 409);
  assert.equal((await call(base, path, { method: 'POST', owner: 'owner', body: { decline: true } })).status, 409);
  // The receipt is what the list reports, so the workspace cannot show an item as open once it is answered.
  assert.deepEqual((await (await call(base, '/v1/inbox', { owner: 'owner' })).json()).questions.map(({ createdAt, ...row }) => row), [
    { id: opened.id, parentTurnId: 'origin', prompt: 'Which date?', status: 'answered', continuationTurnId: receipt.continuationTurnId },
  ]);

  // Exactly one continuation, on the parent's own conversation, carrying the parent's prompt and the owner's answer.
  const continuation = await until(async () => {
    const response = await call(base, `/v1/turns/${receipt.continuationTurnId}`, { owner: 'owner' });
    if (response.status === 404) return undefined;
    assert.equal(response.status, 200);
    const turn = await response.json();
    return turn.status !== 'pending' && turn;
  }, 'the continuation is admitted');
  assert.equal(continuation.status, 'done');
  assert.match(continuation.text, /Tuesday/);
  assert.equal((await call(base, `/v1/turns/${receipt.continuationTurnId}`, { owner: 'tester' })).status, 404,
    'the continuation belongs to the owner who answered');
  const history = (await (await call(base, '/v1/conversations', { owner: 'owner' })).json()).turns;
  assert.deepEqual(history.map(row => row.id), ['origin', receipt.continuationTurnId], 'one continuation, one row');
});

// The window the move had to close (design §8 "Handoff windows"): the answer commits, the continuation is not admitted,
// and the pod dies. What used to be lost here was the continuation - the item read "answered" while nothing owed a turn.
test('an answered question is never stranded: the receipt commits, admission is refused, one restart admits one continuation', { timeout: 40_000 }, async t => {
  const dir = await dataDir(t, 'manolo-inbox-strand-');
  // The tick is off, so the answer commits its receipt and its intent and nothing else admits it: that is the outage this
  // window is about, with the admission path refused rather than slow.
  const before = launch(t, dir, { MANOLO_INBOX_DRAIN_MS: '0' });
  const base = await before.url();
  const parent = await submit(base, 'owner', 'origin', 'Start here');
  const [asked, opened] = await json(await ask(base, 'owner', parent));
  assert.equal(asked, 200);
  const [answered, receipt] = await json(await call(base, `/v1/inbox/${opened.id}/respond`, {
    method: 'POST', owner: 'owner', body: { answer: 'Tuesday' },
  }));
  assert.equal(answered, 200);
  assert.equal(receipt.status, 'answered');
  // Committed, and owed: the receipt exists while the turn it names does not.
  assert.equal((await call(base, `/v1/turns/${receipt.continuationTurnId}`, { owner: 'owner' })).status, 404);
  assert.deepEqual((await (await call(base, '/v1/inbox', { owner: 'owner' })).json()).questions.map(row => row.status), ['answered']);
  await before.kill('SIGKILL');

  const after = launch(t, dir);
  const restarted = await after.url();
  // The restart admits what the receipt owed, under the continuation's own ID as the idempotency key.
  const continuation = await until(async () => {
    const response = await call(restarted, `/v1/turns/${receipt.continuationTurnId}`, { owner: 'owner' });
    if (response.status === 404) return undefined;
    assert.equal(response.status, 200);
    const turn = await response.json();
    return turn.status !== 'pending' && turn;
  }, 'the restart admits the owed continuation');
  assert.match(continuation.text, /Tuesday/);
  // Exactly one: the intent is discharged once, the question is closed once, and a second answer is the same receipt.
  const history = (await (await call(restarted, '/v1/conversations', { owner: 'owner' })).json()).turns;
  assert.deepEqual(history.map(row => row.id), ['origin', receipt.continuationTurnId]);
  assert.deepEqual(await json(await call(restarted, `/v1/inbox/${opened.id}/respond`, {
    method: 'POST', owner: 'owner', body: { answer: 'Tuesday' },
  })), [200, receipt]);
  assert.equal((await call(restarted, `/v1/inbox/${opened.id}/respond`, {
    method: 'POST', owner: 'owner', body: { answer: 'Wednesday' },
  })).status, 409);
  const questions = (await (await call(restarted, '/v1/inbox', { owner: 'owner' })).json()).questions;
  assert.equal(questions.length, 1, 'the item exists once');
  assert.equal(questions[0].status, 'answered');
  assert.equal(questions[0].continuationTurnId, receipt.continuationTurnId);
  // And the obligation is gone rather than retried: nothing is left pending in the pod's own state.
  const intents = new DatabaseSync(join(dir, 'harness.sqlite')).prepare('SELECT state FROM inbox_continuations').all();
  assert.deepEqual(intents.map(row => row.state), ['admitted']);
  // A later turn opens a new question as before: one answer, one continuation, no accumulated debt.
  await submit(restarted, 'owner', 'later', 'Start again');
  const [againStatus, again] = await json(await ask(restarted, 'owner', scopedTurn('owner', 'later'), 'Anything else?', 'question-2'));
  assert.equal(againStatus, 200);
  const late = await until(async () => {
    const response = await call(restarted, `/v1/inbox/${again.id}/respond`, { method: 'POST', owner: 'owner', body: { decline: true } });
    assert.equal(response.status, 200);
    return response.json();
  }, 'the declined item is closed');
  assert.deepEqual(late, { id: again.id, status: 'declined' });
  assert.equal((await call(restarted, `/v1/turns/inbox-answer-${again.id}`, { owner: 'owner' })).status, 404,
    'a decline owes no continuation');
});

test('the relay proxies the owner Inbox and keeps no question of its own', { timeout: 40_000 }, async t => {
  const root = await dataDir(t, 'manolo-inbox-relay-');
  const env = {
    CANARY_TOKEN: randomBytes(24).toString('hex'),
    OWNER_PASSWORD: randomBytes(24).toString('hex'),
  };
  const relayData = join(root, 'relay');
  const conf = join(root, 'relay.json');
  // A stable loopback address for the worker, so the relay can be restarted without reconfiguring it.
  let internal = 'http://127.0.0.1:1';
  const proxy = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const response = await fetch(internal + req.url, {
        method: req.method,
        headers: Object.fromEntries(Object.entries(req.headers)
          .filter(([name]) => ['authorization', 'content-type', 'idempotency-key', 'x-manolo-owner', 'x-manolo-admission'].includes(name))),
        body: Buffer.concat(chunks),
      });
      res.writeHead(response.status, { 'content-type': 'application/json' });
      res.end(await response.text());
    } catch { res.writeHead(503).end(); }
  }).listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });

  const start = async (file, extra) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL(`../src/${file}.mjs`, import.meta.url))], {
      env: { PATH: process.env.PATH, ...(file === 'relay' ? RELAY_ENV : workerEnv()), ...extra },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { log += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { log += chunk; });
    const closed = once(child, 'exit');
    t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
    return {
      child, log: () => log,
      stop: async () => { child.kill('SIGKILL'); await closed; },
      port: async re => until(() => {
        assert.equal(child.exitCode, null, log);
        return Number(re.exec(log)?.[1]) || undefined;
      }, `${file} listener`),
    };
  };

  const worker = await start('worker', {
    CANARY_TOKEN: env.CANARY_TOKEN, MANOLO_AGENT_ID: agentId, MANOLO_AGENT_TOKEN: env.CANARY_TOKEN,
    MANOLO_DATA_DIR: join(root, 'worker'), MANOLO_MODE: 'fixture', MANOLO_CODING_TOOLS: '0',
    MANOLO_FIXTURE_TOOLS: '1', PORT: '0', MANOLO_RELAY_URL: addr(proxy.address().port),
  });
  const workerUrl = addr(await worker.port(/worker listening on (\d+)/));
  await (await import('node:fs/promises')).writeFile(conf, JSON.stringify({
    agents: { canary: { url: workerUrl, tokenEnv: 'CANARY_TOKEN' } },
    owners: { owner: { agent: 'canary', passwordEnv: 'OWNER_PASSWORD' } }, routes: [], inbox: [],
  }));
  const relay = await start('relay', {
    ...env, MANOLO_RELAY_CONFIG: conf, MANOLO_DATA_DIR: relayData, MANOLO_WORK_SESSION_AGENT: agentId,
    PORT: '0', MANOLO_INTERNAL_PORT: '0',
  });
  internal = addr(await relay.port(/internal listening on .*:(\d+)/));
  const web = addr(await relay.port(/web listening on .*:(\d+)/));
  const auth = basic('owner', env.OWNER_PASSWORD);
  const mutation = { 'x-manolo-request': '1' };
  const request = (path, method = 'GET', body) => fetch(`${web}${path}`, {
    method, headers: { ...auth, ...(body && { 'content-type': 'application/json' }), ...mutation },
    body: body && JSON.stringify(body), signal: AbortSignal.timeout(5000),
  });

  // The asking turn's tool call still reaches this agent's worker through the relay, which is what keeps routing config the
  // ceiling; the question itself is stored there.
  const prompt = 'Which date should I use?';
  const source = { id: 'source-turn', text: `fixture-tool:${JSON.stringify({ name: 'request_human_input', args: { prompt } })}` };
  assert.equal((await request('/api/turns', 'POST', source)).status, 200);
  const question = await until(async () => {
    const response = await request('/api/inbox');
    assert.equal(response.status, 200);
    return (await response.json()).questions?.find(item => item.parentTurnId === source.id);
  }, 'the relay serves the worker question');
  assert.deepEqual(Object.keys(question).sort(), ['createdAt', 'id', 'parentTurnId', 'prompt', 'status']);
  assert.equal(Number.isFinite(Date.parse(question.createdAt)), true, 'the question carries the time it was asked');
  assert.equal(question.prompt, prompt);
  // The relay's own Inbox shape is unchanged: the transport messages it still holds, the questions the worker owns, and the
  // Task items its ledger owns until S2.
  const inbox = await (await request('/api/inbox')).json();
  assert.deepEqual(Object.keys(inbox).sort(), ['messages', 'questions', 'resolvedTaskItems', 'taskItems']);
  assert.deepEqual(inbox.messages, []);
  assert.deepEqual(inbox.taskItems, []);
  // The open list and the closed one are two fields, and both are here: this pod answers `{ items, resolved: [] }`, so the
  // relay forwards an empty closed list - which is the pod saying it has resolved nothing, and is not the same fact as the
  // field being absent, which is a pod (or a malformed answer) that never listed them at all.
  assert.deepEqual(inbox.resolvedTaskItems, []);

  const receipt = await (await request(`/api/inbox/questions/${question.id}/respond`, 'POST', { answer: 'Tuesday' })).json();
  assert.equal(receipt.status, 'answered');
  assert.equal(receipt.continuationTurnId, `inbox-answer-${question.id}`);
  // The answered question exists only on the worker: the relay has no table, no row, and no entrypoint that could make one.
  const relayDb = join(relayData, 'relay.sqlite');
  const relayTables = new DatabaseSync(relayDb).prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name);
  assert.equal(relayTables.includes('relay_inbox_questions'), false, 'the relay schema has no Inbox question table');
  const workerRow = new DatabaseSync(join(root, 'worker', 'harness.sqlite'))
    .prepare('SELECT status, continuation FROM inbox_questions WHERE id=?').get(question.id);
  assert.deepEqual({ ...workerRow }, { status: 'answered', continuation: receipt.continuationTurnId });
  // And a second answer is the same receipt, so a replayed submission through the relay opens no second turn.
  assert.deepEqual(await (await request(`/api/inbox/questions/${question.id}/respond`, 'POST', { answer: 'Tuesday' })).json(), receipt);

  // An unreachable worker is a 503 for the whole Inbox read and for the answer: never an empty list, never a silent pass.
  await worker.stop();
  assert.equal((await request('/api/inbox')).status, 503);
  assert.equal((await request(`/api/inbox/questions/${question.id}/respond`, 'POST', { answer: 'Tuesday' })).status, 503);
  // The relay's own state still answers its own questions, which is exactly the distinction the move makes: this store has
  // no question to serve, so it says so rather than inventing one.
  const store = openRelayStore(relayDb);
  try {
    assert.deepEqual(store.db.prepare('PRAGMA table_info(relay_inbox_questions)').all(), []);
    assert.equal(store.inboxQuestions, undefined);
  } finally { store.db.close(); }
});

// An answered question must not depend on a periodic timer (design §8 "Handoff windows"). `MANOLO_INBOX_DRAIN_MS=0` means
// "no periodic tick", and other tests rely on that to hold an obligation open - so progress without one has to come from
// ordinary traffic: a completed turn admission drains what is owed, and so does an Inbox read. Nothing restarts here and no
// tick ever runs; what admits the continuation is the turn the owner submits next.
test('with the drain tick off, ordinary traffic admits what an answer owes', { timeout: 30_000 }, async t => {
  const dir = await dataDir(t, 'manolo-inbox-traffic-');
  const base = await launch(t, dir, { MANOLO_INBOX_DRAIN_MS: '0' }).url();
  const parent = await submit(base, 'owner', 'origin', 'Start here');
  const [, opened] = await json(await ask(base, 'owner', parent));
  const [answered, receipt] = await json(await call(base, `/v1/inbox/${opened.id}/respond`, {
    method: 'POST', owner: 'owner', body: { answer: 'Tuesday' },
  }));
  assert.equal(answered, 200);
  // Committed and owed: with no tick and no traffic yet, the continuation is not admitted.
  assert.equal((await call(base, `/v1/turns/${receipt.continuationTurnId}`, { owner: 'owner' })).status, 404);

  // One ordinary turn is now enough. Nothing restarts, nothing ticks, and the answer still reaches its conversation.
  await submit(base, 'owner', 'next', 'Anything else');
  const continuation = await until(async () => {
    const response = await call(base, `/v1/turns/${receipt.continuationTurnId}`, { owner: 'owner' });
    if (response.status === 404) return undefined;
    assert.equal(response.status, 200);
    const turn = await response.json();
    return turn.status !== 'pending' && turn;
  }, 'the admission drains the owed continuation');
  assert.equal(continuation.status, 'done');
  assert.match(continuation.text, /Tuesday/);
  assert.deepEqual((await (await call(base, '/v1/inbox', { owner: 'owner' })).json()).questions[0].continuationTurnId,
    receipt.continuationTurnId);

  // The read is the second trigger, and it is the read alone: this answer is committed after the last admission, so nothing
  // but the list request following it can admit the continuation - and the tick is still off.
  await submit(base, 'owner', 'second', 'One more');
  const [, second] = await json(await ask(base, 'owner', scopedTurn('owner', 'second'), 'Which time?', 'question-2'));
  const [, secondReceipt] = await json(await call(base, `/v1/inbox/${second.id}/respond`, {
    method: 'POST', owner: 'owner', body: { answer: 'Nine' },
  }));
  assert.equal(secondReceipt.status, 'answered');
  assert.equal((await call(base, `/v1/turns/${secondReceipt.continuationTurnId}`, { owner: 'owner' })).status, 404);
  // The list itself is the traffic: it answers with the item, and the obligation is discharged behind it.
  assert.equal((await (await call(base, '/v1/inbox', { owner: 'owner' })).json()).questions.length, 2);
  const secondContinuation = await until(async () => {
    const response = await call(base, `/v1/turns/${secondReceipt.continuationTurnId}`, { owner: 'owner' });
    if (response.status === 404) return undefined;
    assert.equal(response.status, 200);
    const turn = await response.json();
    return turn.status !== 'pending' && turn;
  }, 'the Inbox read drains the owed continuation');
  assert.match(secondContinuation.text, /Nine/);
  // Still exactly one continuation per answer: an obligation is discharged once, not once per drain. The continuations
  // are the admitted turns that were owed; the others are the turns this test submitted itself.
  const history = (await (await call(base, '/v1/conversations', { owner: 'owner' })).json()).turns.map(row => row.id);
  assert.deepEqual(history.filter(id => id.startsWith('inbox-answer-')),
    [receipt.continuationTurnId, secondReceipt.continuationTurnId]);
  assert.deepEqual(history.filter(id => !id.startsWith('inbox-answer-')), ['origin', 'next', 'second']);
});
