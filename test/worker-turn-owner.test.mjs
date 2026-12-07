import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ADMISSION_HEADER, OWNER_HEADER, createAdmission } from '../src/authority.mjs';
import { openTurnStore } from '../src/turn-store.mjs';
import { KID, authority as admission, privateKeyJwk, publicKeysJwk, workerEnv } from '../fixtures/admission.mjs';

const workerPath = fileURLToPath(new URL('../src/worker.mjs', import.meta.url));
const token = 'fixture-private-turn-owner-bearer';
const agentId = 'test-manolo';
const auth = { authorization: `Bearer ${token}` };
// The schedule the relay derives, recomputed here so a change on either side breaks the test rather than the wire.
const relayKey = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const sessionId = owner => relayKey('web-session', owner, agentId);

// The keypair comes from the suite's shared fixture, so this worker verifies with the same published set every other
// worker in the run is given. Only the deliberately malformed key sets below build their own material.
// A verifier clock pinned into the past mints a token that is already past its window and the allowed skew.
const stale = createAdmission({ privateKey: privateKeyJwk, publicKeys: publicKeysJwk, kid: KID, now: () => Date.now() - 120_000 });
const mint = (turn, owner, input, options = {}, authority = admission) => authority.mint({
  turn, owner, agent: agentId, input, ...options,
});

async function until(check, label) {
  const deadline = Date.now() + 5000;
  do {
    const result = await check();
    if (result) return result;
    await sleep(20);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${label}`);
}

async function dataDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-worker-turn-owner-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const baseEnv = dir => ({
  MANOLO_DATA_DIR: dir, MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agentId, MANOLO_AGENT_TOKEN: token, PORT: '0',
  ...workerEnv(['alice', 'bob']),
});

function launch(t, dir, options = {}) {
  const child = spawn(process.execPath, [workerPath], { env: { ...baseEnv(dir), ...options }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
  const closed = once(child, 'close');
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  return {
    logs: () => stdout + stderr,
    async start() {
      const port = await until(() => {
        assert.equal(child.exitCode, null, stdout + stderr);
        return /Manolo worker listening on (\d+)/.exec(stdout)?.[1];
      }, 'worker listener');
      return `http://127.0.0.1:${port}`;
    },
    async exit() {
      child.kill('SIGTERM');
      return closed;
    },
  };
}

async function request(url, path, headers = {}, options = {}) {
  const response = await fetch(url + path, { signal: AbortSignal.timeout(4000), headers, ...options });
  const type = response.headers.get('content-type') ?? '';
  const body = type.startsWith('application/json') ? await response.json() : Buffer.from(await response.arrayBuffer());
  return { code: response.status, body, type, headers: response.headers };
}

const ownerHeaders = (owner, turn, text, options = {}, authority = admission) => ({
  ...auth,
  [OWNER_HEADER]: owner,
  [ADMISSION_HEADER]: mint(turn, owner, text, options, authority),
});

function put(url, id, text, owner = 'alice', options = {}, fields = {}) {
  return request(url, `/v1/turns/${id}`, {
    ...ownerHeaders(owner, id, text, options), 'content-type': 'application/json',
  }, { method: 'PUT', body: JSON.stringify({ sessionId: sessionId(owner), text, ...fields }) });
}

// A settled turn's reply carries two things: the state and text these assertions are about, and the token aggregate its
// worker recorded. The aggregate is asserted where it is the point (the first test below); the other shapes are compared
// without it, so a fixture's prompt length cannot make a state assertion flaky.
const withoutUsage = ({ usage, ...rest }) => rest;

// Reads are scoped by the asserted owner alone; the relay strips anything a client sends and re-injects this header.
const readHeaders = owner => ({ ...auth, [OWNER_HEADER]: owner });
const read = (url, path, owner) => request(url, path, readHeaders(owner));
const shape = ({ code, body, type }) => ({ code, body, type });

test('a turn is admitted, read back, re-admitted idempotently, and projected for its owner', { timeout: 15_000 }, async t => {
  const dir = await dataDir(t);
  const url = await launch(t, dir).start();

  const admitted = await put(url, 'lamp', 'Switch on the lamp');
  assert.equal(admitted.code, 202, JSON.stringify(admitted.body));
  assert.deepEqual(admitted.body, { status: 'pending' });

  const readBack = await read(url, '/v1/turns/lamp', 'alice');
  assert.equal(readBack.code, 200);
  assert.ok(['pending', 'done'].includes(readBack.body.status), JSON.stringify(readBack.body));

  // A retry with the same bytes is the same admission, not a second turn.
  const retried = await put(url, 'lamp', 'Switch on the lamp');
  assert.ok([200, 202].includes(retried.code), JSON.stringify(retried.body));

  const done = await until(async () => {
    const result = await read(url, '/v1/turns/lamp', 'alice');
    return result.code === 200 && result.body.status === 'done' ? result.body : undefined;
  }, 'admitted turn to finish');
  // The settled reply carries the turn's own token aggregate, read from Pi once and kept on the row: the Chat status line
  // shows it on the turn, and a reload reads it back from the history instead of asking for a ledger per rendered turn.
  const { usage } = done;
  assert.ok(Number.isSafeInteger(usage?.input) && usage.input > 0 && Number.isSafeInteger(usage?.output) && usage.output > 0,
    JSON.stringify(usage));
  assert.deepEqual(withoutUsage(done), { status: 'done', text: 'Fixture: Switch on the lamp' });

  const conversations = await read(url, '/v1/conversations', 'alice');
  assert.equal(conversations.code, 200);
  assert.deepEqual(conversations.body.turns.map(turn => [turn.id, turn.text, turn.status, turn.reply]),
    [['lamp', 'Switch on the lamp', 'done', 'Fixture: Switch on the lamp']],
    'the history row carries the same turn');
  assert.deepEqual(conversations.body.turns[0].usage, usage, 'history reports the aggregate the settled reply reported');

  const sessions = await read(url, '/v1/sessions', 'alice');
  assert.equal(sessions.code, 200);
  // The Sessions projection is the work-session list for the scope this owner's turns are addressed by, which is what
  // the relay used to forward from `/v1/work-sessions/:scope`; no work was delegated here, so it is empty.
  const scope = relayKey('web-session', 'alice', agentId);
  assert.deepEqual(sessions.body, { sessions: [] });
  assert.deepEqual(sessions.body, (await read(url, `/v1/work-sessions/${scope}`, 'alice')).body,
    'the owner-addressed projection is the same payload the relay forwarded');
  assert.deepEqual((await read(url, '/v1/sessions', 'bob')).body, { sessions: [] },
    'another owner resolves to another scope, never this one');
});

test('a history read that settles a turn reports its token aggregate in the same answer', { timeout: 15_000 }, async t => {
  const url = await launch(t, await dataDir(t)).start();
  assert.equal((await put(url, 'settling', 'Switch on the lamp')).code, 202);

  // Nothing polls this turn: the history read is what reconciles it with Pi on a reload. The answer that first reports it
  // settled carries its aggregate too, because the aggregate is captured once the row is no longer pending.
  const settled = await until(async () => {
    const result = await read(url, '/v1/conversations', 'alice');
    const row = result.body.turns.find(turn => turn.id === 'settling');
    return row?.status === 'done' ? row : undefined;
  }, 'the history read to settle the turn');
  assert.ok(Number.isSafeInteger(settled.usage?.input) && settled.usage.input > 0 &&
    Number.isSafeInteger(settled.usage?.output) && settled.usage.output > 0, JSON.stringify(settled.usage));

  // The next read serves the same pair from the row: history does not ask Pi for a ledger per rendered turn.
  const again = (await read(url, '/v1/conversations', 'alice')).body.turns.find(turn => turn.id === 'settling');
  assert.deepEqual(again.usage, settled.usage);
  assert.deepEqual((await read(url, '/v1/turns/settling', 'alice')).body.usage, settled.usage,
    'the per-turn read and the history row report one aggregate');
});

test('reusing a turn ID with different text is a 409 and leaves the admitted turn intact', { timeout: 15_000 }, async t => {
  const url = await launch(t, await dataDir(t)).start();
  assert.equal((await put(url, 'once', 'first input')).code, 202);
  const conflict = await put(url, 'once', 'second input');
  assert.equal(conflict.code, 409, JSON.stringify(conflict.body));
  assert.deepEqual(conflict.body, { error: 'turn ID already used' });
  const done = await until(async () => {
    const result = await read(url, '/v1/turns/once', 'alice');
    return result.code === 200 && result.body.status === 'done' ? result.body : undefined;
  }, 'first admission to finish');
  assert.deepEqual(withoutUsage(done), { status: 'done', text: 'Fixture: first input' });
  const conversations = await read(url, '/v1/conversations', 'alice');
  assert.equal(conversations.body.turns.length, 1);
  assert.equal(conversations.body.turns[0].text, 'first input');
});

test('an absent, unconfigured or mismatched owner or admission credential is refused before admission', { timeout: 15_000 }, async t => {
  const url = await launch(t, await dataDir(t)).start();
  const body = { sessionId: sessionId('alice'), text: 'Open the door' };
  const send = headers => request(url, '/v1/turns/refused', headers, { method: 'PUT', body: JSON.stringify(body) });

  assert.equal((await send({ ...auth, 'content-type': 'application/json' })).code, 401, 'a missing owner is refused');
  assert.equal((await send({
    ...auth, 'content-type': 'application/json', [OWNER_HEADER]: 'not an owner!',
    [ADMISSION_HEADER]: mint('refused', 'alice', body.text),
  })).code, 401, 'a malformed owner is refused');
  assert.equal((await send({
    ...auth, 'content-type': 'application/json', [OWNER_HEADER]: 'mallory',
    [ADMISSION_HEADER]: mint('refused', 'mallory', body.text),
  })).code, 403, 'an owner this agent does not serve is refused');
  assert.equal((await send({
    ...auth, 'content-type': 'application/json', [OWNER_HEADER]: 'alice',
    [ADMISSION_HEADER]: mint('refused', 'bob', body.text),
  })).code, 403, 'a token for another owner cannot be replayed under this header');
  assert.equal((await send({ ...auth, 'content-type': 'application/json', [OWNER_HEADER]: 'alice' })).code, 403,
    'a missing token is refused');

  // Wrong turn, wrong agent and wrong input are all the same 403 with the same body.
  for (const token of [
    mint('some-other-turn', 'alice', body.text),
    admission.mint({ turn: 'refused', owner: 'alice', agent: 'other-agent', input: body.text }),
    mint('refused', 'alice', 'a different input'),
  ]) {
    const refused = await send({ ...auth, 'content-type': 'application/json', [OWNER_HEADER]: 'alice', [ADMISSION_HEADER]: token });
    assert.equal(refused.code, 403, JSON.stringify(refused.body));
    assert.deepEqual(refused.body, { error: 'admission refused' });
  }
  assert.deepEqual((await read(url, '/v1/conversations', 'alice')).body.turns, [], 'nothing was admitted');
  assert.equal((await read(url, '/v1/turns/refused', 'alice')).code, 404);
});

test('an expired token is refused, never accepted on the strength of its owner', { timeout: 15_000 }, async t => {
  const url = await launch(t, await dataDir(t)).start();
  const expired = mint('stale', 'alice', 'Turn on the radio', { ttlMs: 1000 }, stale);
  const refused = await request(url, '/v1/turns/stale', {
    ...auth, 'content-type': 'application/json', [OWNER_HEADER]: 'alice', [ADMISSION_HEADER]: expired,
  }, { method: 'PUT', body: JSON.stringify({ sessionId: sessionId('alice'), text: 'Turn on the radio' }) });
  assert.equal(refused.code, 403, JSON.stringify(refused.body));
  assert.deepEqual(refused.body, { error: 'admission refused' });
  assert.equal((await read(url, '/v1/turns/stale', 'alice')).code, 404);
});

test("another owner's turn, live state, images and sessions are invisible and indistinguishable from missing", { timeout: 15_000 }, async t => {
  const url = await launch(t, await dataDir(t)).start();
  assert.equal((await put(url, 'alice-turn', 'Alice private request', 'alice')).code, 202);

  const missingTurn = await read(url, '/v1/turns/never-admitted', 'bob');
  const foreignTurn = await read(url, '/v1/turns/alice-turn', 'bob');
  assert.deepEqual(shape(foreignTurn), shape(missingTurn), 'a foreign turn is the same 404 as a missing one');

  const missingLive = await read(url, '/v1/turns/never-admitted/live', 'bob');
  const foreignLive = await read(url, '/v1/turns/alice-turn/live', 'bob');
  assert.deepEqual(shape(foreignLive), shape(missingLive), 'a foreign live snapshot is the same 404 as a missing one');

  const missingImage = await read(url, '/v1/turns/never-admitted/images/0', 'bob');
  const foreignImage = await read(url, '/v1/turns/alice-turn/images/0', 'bob');
  assert.deepEqual(shape(foreignImage), shape(missingImage), 'a foreign image is the same 404 as a missing one');

  assert.deepEqual((await read(url, '/v1/conversations', 'bob')).body.turns, []);
  assert.deepEqual((await read(url, '/v1/sessions', 'bob')).body, { sessions: [] });

  const ownConversations = await read(url, '/v1/conversations', 'alice');
  assert.deepEqual(ownConversations.body.turns.map(turn => turn.id), ['alice-turn'],
    'the owning scope still sees the turn it admitted');
  assert.deepEqual((await read(url, '/v1/sessions', 'alice')).body, { sessions: [] },
    'an empty work-session store for this owner is still not another owner\'s');
});

test('tool images round-trip byte for byte and are bounded by index', { timeout: 15_000 }, async t => {
  const dir = await dataDir(t);
  const url = await launch(t, dir).start();
  assert.equal((await put(url, 'with-images', 'Draw two pictures', 'alice')).code, 202);

  // The execution pipeline that records transcripts lands in a later stage; here the store itself is seeded through the
  // same database, and the HTTP surface must serve exactly what was stored.
  const store = openTurnStore(join(dir, 'harness.sqlite'));
  try {
    const row = store.row({ owner: 'alice', agent: agentId, id: 'with-images' });
    assert.ok(row, 'the admitted turn has an owner-scoped row');
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const gif = Buffer.from('GIF89a image bytes');
    store.advance({
      id: row.id, state: 'done', output: 'Two images',
      tools: [{ name: 'bash', status: 'ok', images: [
        { mimeType: 'image/png', data: png.toString('base64') },
        { mimeType: 'image/gif', data: gif.toString('base64') },
      ] }],
    });
    assert.deepEqual(store.turn({ owner: 'alice', agent: agentId, id: 'with-images' }), {
      status: 'done', text: 'Two images', tools: [{ name: 'bash', status: 'ok', images: [
        { mimeType: 'image/png', index: 0 }, { mimeType: 'image/gif', index: 1 },
      ] }],
    });
    assert.equal(store.visibleTurnId({ owner: 'alice', agent: agentId, turnId: row.id }), 'with-images',
      'the client-visible ID stays resolvable in this scope only');
    assert.equal(store.visibleTurnId({ owner: 'bob', agent: agentId, turnId: row.id }), undefined);
  } finally {
    store.db.close();
  }

  const first = await read(url, '/v1/turns/with-images/images/0', 'alice');
  assert.equal(first.code, 200);
  assert.equal(first.type, 'image/png');
  assert.equal(first.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(first.body, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  const second = await read(url, '/v1/turns/with-images/images/1', 'alice');
  assert.equal(second.code, 200);
  assert.equal(second.type, 'image/gif');
  assert.deepEqual(second.body, Buffer.from('GIF89a image bytes'));

  assert.equal((await read(url, '/v1/turns/with-images/images/2', 'alice')).code, 404, 'a missing index is a 404');

  // A live snapshot owned by another owner's turn is not reachable through this one, and a live route on a foreign
  // turn is indistinguishable from one on a turn that never existed.
  const live = await read(url, '/v1/turns/with-images/live', 'bob');
  assert.equal(live.code, 404);
  assert.deepEqual(shape(await read(url, '/v1/turns/never-admitted/live', 'bob')), shape(live), 'foreign live is missing live');
});

test('one admission admits one row: the scoped key and the client-visible id cannot disagree', { timeout: 20_000 }, async t => {
  const dir = await dataDir(t);
  const aliceWorker = launch(t, dir);
  const url = await aliceWorker.start();
  const scoped = relayKey('web', 'alice', agentId, 'lamp');
  // The documented shape: `:id` is the relay-scoped key the token binds and the row is filed under, `clientId` is the ID
  // the owner was shown.
  assert.equal((await put(url, scoped, 'Switch on the lamp', 'alice', {}, { clientId: 'lamp' })).code, 202);
  // The same token against the same `:id` but a different client id. Before this check the token admitted a second row under
  // the second id - one admission, two turns - and `/v1/turns/:id/scope` then answered nothing for the turn the token
  // named. It is refused before anything is written.
  const replay = await put(url, scoped, 'Switch on the lamp', 'alice', {}, { clientId: 'other' });
  assert.equal(replay.code, 403, JSON.stringify(replay.body));
  assert.deepEqual(replay.body, { error: 'admission refused' });
  assert.equal((await read(url, '/v1/turns/other', 'alice')).code, 404, 'no row was written under the second id');
  assert.deepEqual((await read(url, '/v1/conversations', 'alice')).body.turns.map(turn => turn.id), ['lamp']);
  // The scope lookup answers the turn the token named, and only for an owner this worker serves.
  assert.deepEqual((await request(url, `/v1/turns/${scoped}/scope`, auth)).body, { owner: 'alice', id: 'lamp' });
  // The legacy shape - a relay that predates the split - sends no client id at all, and then the one ID is both. It is the
  // only shape that skips the invariant, and it is only reachable when `clientId` is absent.
  assert.equal((await put(url, 'legacy', 'Turn on the radio')).code, 202);
  assert.ok(['pending', 'done'].includes((await read(url, '/v1/turns/legacy', 'alice')).body.status));
  // One writer per volume, so the second worker waits for the first to stop. Configured for other principals it does not
  // answer whose turn this is, exactly as it refuses every other read for an owner it does not serve: the relay's own
  // config ceiling is not the only one.
  await aliceWorker.exit();
  const foreign = await launch(t, dir, workerEnv(['bob'])).start();
  assert.equal((await request(foreign, `/v1/turns/${scoped}/scope`, auth)).code, 404);
  // The worker that does serve alice answered for the same row a moment earlier (asserted above), so this is the owner
  // set deciding the answer, not a row that was never written.
});

test('startup fails clearly when the admission public keys are missing, malformed or unusable', { timeout: 20_000 }, async t => {
  const startsAndWaits = async value => {
    const dir = await dataDir(t);
    const env = baseEnv(dir);
    if (value === undefined) delete env.MANOLO_ADMISSION_PUBLIC_KEYS;
    else env.MANOLO_ADMISSION_PUBLIC_KEYS = value;
    const child = spawn(process.execPath, [workerPath], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
    const [code] = await once(child, 'close');
    return { code, stderr };
  };
  const cases = [
    [undefined, /MANOLO_ADMISSION_PUBLIC_KEYS/],
    ['not json', /MANOLO_ADMISSION_PUBLIC_KEYS/],
    ['[]', /JSON object/],
    ['{}', /MANOLO_ADMISSION_PUBLIC_KEYS/],
    [JSON.stringify({ k1: generateKeyPairSync('x25519').publicKey.export({ format: 'jwk' }) }), /MANOLO_ADMISSION_PUBLIC_KEYS/],
  ];
  for (const [value, expected] of cases) {
    const { code, stderr } = await startsAndWaits(value);
    assert.notEqual(code, 0, `a worker with ${JSON.stringify(value)} must not start`);
    assert.match(stderr, expected);
  }
});

test('an unconfigured owner set admits nobody rather than everybody', { timeout: 15_000 }, async t => {
  const url = await launch(t, await dataDir(t), { MANOLO_OWNERS: '' }).start();
  const refused = await put(url, 'nobody', 'Turn on the light');
  assert.equal(refused.code, 403, JSON.stringify(refused.body));
  assert.deepEqual(refused.body, { error: 'forbidden' });
});

test('the sessions projection is the owner-scoped work-session list the relay forwarded', { timeout: 20_000 }, async t => {
  const url = await launch(t, await dataDir(t), {
    MANOLO_FIXTURE_TOOLS: '1', MANOLO_RELAY_URL: 'http://127.0.0.1:1',
  }).start();
  const input = `fixture-tool:${JSON.stringify({ name: 'delegate_work', args: { title: 'Alice work', task: 'Read the notes.' } })}`;
  assert.equal((await put(url, 'parent', input, 'alice', {}, { workSessions: true })).code, 202);
  const scope = relayKey('web-session', 'alice', agentId);
  const alice = await until(async () => {
    const result = await read(url, '/v1/sessions', 'alice');
    return result.code === 200 && result.body.sessions.length > 0 ? result.body : undefined;
  }, 'work session projection');
  assert.equal(alice.sessions.length, 1);
  assert.equal(alice.sessions[0].parentTurnId, 'parent');
  assert.equal(alice.sessions[0].target, 'pod');
  assert.match(alice.sessions[0].title, /Alice work/);
  // The same payload the relay used to build `/api/sessions` from the worker's own scope.
  assert.deepEqual(alice, (await read(url, `/v1/work-sessions/${scope}`, 'alice')).body);
  assert.deepEqual((await read(url, '/v1/sessions', 'bob')).body, { sessions: [] },
    'another owner resolves to another scope and sees none of it');
});
