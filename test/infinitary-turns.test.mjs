import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { openInfinitaryTurns } from '../src/infinitary-turns.mjs';

const pending = { status: 'pending' };
const busy = { status: 'busy' };
const failed = { status: 'failed' };
const done = text => ({ status: 'done', text });
const owner = 'alice';
const dm = 'telegram:101';
const input = { owner, clientId: 'turn1', sessionId: 'web-session', text: '  write a sample  ' };
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'infinitary-turns-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const profile = join(root, 'profile');
  mkdirSync(profile, { mode: 0o700 });
  const state = join(root, 'state');
  const identity = { agent: 'fresh', profile, owner, telegram: { bot: '503', user: '101' } };
  function open(axi = {}, options = {}) {
    const turns = openInfinitaryTurns({ state, identity, axi: { send() {}, read: () => pending, ...axi }, ...options });
    t.after(() => turns.close());
    return turns;
  }
  return { identity, state, root, open };
}

test('durable exact input fence admits one concurrent sender; ACK is not evidence', async t => {
  const { open, state } = fixture(t);
  const sent = [];
  const read = [];
  let fence;
  let evidence = pending;
  const turns = open({ send(message) {
    sent.push(message);
    const db = new DatabaseSync(join(state, 'turns.sqlite'), { readOnly: true });
    try { fence = db.prepare('SELECT owner, client_id, session_id, text, marker, status FROM turns').get(); }
    finally { db.close(); }
    return done('counterfeit ACK result');
  }, read(message) { read.push(message); return evidence; } });
  const duplicate = open({ send: message => sent.push(message) });
  assert.deepEqual(await Promise.all([
    turns.submit(input), duplicate.submit(input), turns.submit({ ...input, text: input.text.trim() }),
    turns.submit({ ...input, sessionId: 'other-session' }),
  ]), [pending, pending, { status: 'conflict' }, { status: 'conflict' }]);
  assert.deepEqual(await turns.status(owner, input.clientId), pending);
  assert.deepEqual(sent, []);
  assert.deepEqual(read, []);
  await setImmediate();
  assert.equal(sent.length, 1);
  assert.match(sent[0], new RegExp(`^write a sample\\n\\n\\[manolo:${UUID}\\]$`));
  assert.deepEqual({ ...fence }, { owner, client_id: input.clientId, session_id: input.sessionId,
    text: input.text, marker: sent[0].slice(-37, -1), status: 'pending' });
  assert.deepEqual(await turns.status(owner, input.clientId), pending);
  assert.deepEqual(read, sent);
  evidence = done('exact completed reply');
  assert.deepEqual(await turns.status(owner, input.clientId), evidence);
  assert.deepEqual(await duplicate.submit(input), evidence);
  turns.close();
  duplicate.close();
  const reopened = open({ send: message => sent.push(message), read: message => { read.push(message); return pending; } });
  assert.deepEqual(await reopened.status(owner, input.clientId), evidence);
  assert.deepEqual(await reopened.submit(input), evidence);
  await setImmediate();
  assert.equal(sent.length, 1);
  assert.deepEqual(read, [sent[0], sent[0]]);
});

test('one home-wide pending turn across handles; busy admissions leave no row, send or evidence read', async t => {
  const { open } = fixture(t);
  const sent = [];
  const reads = [];
  const axi = { send: message => sent.push(message), read(message) { reads.push(message); return done('reply'); } };
  const browser = open(axi);
  const telegram = open(axi);
  const dmInput = { ...input, owner: dm, sessionId: 'private-dm', text: 'DM text' }; // The same client ID is a different key.
  const next = { ...input, clientId: 'next' };
  assert.deepEqual(await Promise.all([browser.submit(input), telegram.submit(dmInput), browser.submit(next)]), [pending, busy, busy]);
  await setImmediate();
  assert.equal(sent.length, 1);
  assert.deepEqual(await telegram.history(dm), []);
  assert.equal(await telegram.status(dm, input.clientId), undefined);
  assert.equal(await browser.status(owner, next.clientId), undefined);
  assert.deepEqual(await telegram.submit(input), pending);
  assert.deepEqual(await telegram.submit({ ...input, text: input.text.trim() }), { status: 'conflict' });
  assert.deepEqual(reads, []);
  assert.deepEqual(await browser.status(owner, input.clientId), done('reply'));
  assert.deepEqual(await telegram.submit({ ...dmInput, text: 'changed before first admission' }), pending);
  await setImmediate();
  assert.equal(sent.length, 2);
  assert.match(sent[1], /^changed before first admission\n/);
  assert.equal(reads.length, 1);
});

test('independent SQLite writers racing across threads persist only one reservation', { timeout: 5000 }, async t => {
  const { open, state, identity } = fixture(t);
  const observer = open();
  const entry = new URL('../src/infinitary-turns.mjs', import.meta.url).href;
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const contenders = [input, { ...input, owner: dm, sessionId: 'private-dm' }];
  const workers = contenders.map(candidate => new Worker(`
    const { parentPort, workerData: { gate, state, identity, candidate } } = require('node:worker_threads');
    (async () => {
      const { openInfinitaryTurns } = await import(${JSON.stringify(entry)});
      const turns = openInfinitaryTurns({ state, identity, axi: { send() {}, read() {} } });
      parentPort.postMessage('ready');
      Atomics.wait(gate, 0, 0);
      const result = await turns.submit(candidate);
      turns.close();
      parentPort.postMessage(result.status);
    })();
  `, { eval: true, workerData: { gate, state, identity, candidate } }));
  t.after(() => Promise.all(workers.map(worker => worker.terminate())));
  assert.deepEqual(await Promise.all(workers.map(worker => once(worker, 'message'))), [['ready'], ['ready']]);
  const results = Promise.all(workers.map(async worker => (await once(worker, 'message'))[0]));
  Atomics.store(gate, 0, 1);
  Atomics.notify(gate, 0);
  const actual = await results;
  assert.deepEqual([...actual].sort(), ['busy', 'pending']);
  for (const [i, status] of actual.entries()) {
    assert.equal((await observer.history(contenders[i].owner)).length, status === 'pending' ? 1 : 0);
  }
});

test('SIGKILL during send loses ACK, not the fence; only exact polling can settle after restart', { timeout: 5000 }, async t => {
  const { open, state, identity } = fixture(t);
  const entry = new URL('../src/infinitary-turns.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', `
    import { openInfinitaryTurns } from ${JSON.stringify(entry)};
    import { setInterval } from 'node:timers';
    const [state, raw] = process.argv.slice(1);
    const turns = openInfinitaryTurns({state, identity: JSON.parse(raw), axi: {
      send(message) { console.log(JSON.stringify(message)); return new Promise(() => {}); },
      read() { throw new Error('unexpected read'); }
    }});
    await turns.submit(${JSON.stringify(input)});
    setInterval(() => {}, 1000);
  `, state, JSON.stringify(identity)], { stdio: ['ignore', 'pipe', 'inherit'],
    env: { TMPDIR: tmpdir(), ...(process.env.NODE_COMPILE_CACHE && { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE }) } });
  const lines = createInterface({ input: child.stdout });
  const exited = once(child, 'exit');
  t.after(() => { child.kill('SIGKILL'); lines.close(); });
  const observed = await Promise.race([once(lines, 'line'), exited.then(() => assert.fail('child exited before send'))]);
  const message = JSON.parse(observed[0]);
  const killed = child.kill('SIGKILL');
  assert.equal(killed, true);
  assert.deepEqual(await exited, [null, 'SIGKILL']);
  const polls = [];
  let redispatch = 0;
  const turns = open({ send() { redispatch++; }, read(observedMessage) {
    if (polls.push(observedMessage) === 1) throw new Error('captain temporarily unavailable');
    return done('stock completed the exact marked turn');
  } });
  assert.deepEqual(await turns.submit(input), pending);
  assert.deepEqual(await turns.submit({ ...input, owner: dm, sessionId: 'private-dm' }), busy);
  assert.deepEqual(polls, []);
  assert.deepEqual(await turns.status(owner, input.clientId), pending);
  assert.deepEqual(await turns.status(owner, input.clientId), done('stock completed the exact marked turn'));
  await setImmediate();
  assert.equal(redispatch, 0);
  assert.deepEqual(polls, [message, message]);
});

test('lost ACK and closing before dispatch never authorize another send', async t => {
  const { open } = fixture(t);
  const sent = [];
  let evidence = pending;
  const turns = open({ send(message) { sent.push(message); throw new Error('lost ACK'); }, read: () => evidence });
  assert.deepEqual(await turns.submit(input), pending);
  await setImmediate();
  assert.deepEqual(await turns.status(owner, input.clientId), pending);
  assert.deepEqual(await turns.submit(input), pending);
  const stopped = { ...input, clientId: 'stopped' };
  assert.deepEqual(await turns.submit(stopped), busy);
  evidence = failed;
  assert.deepEqual(await turns.status(owner, input.clientId), failed);
  assert.deepEqual(await turns.submit(stopped), pending);
  turns.close();
  await setImmediate();
  const reopened = open({ send(message) { sent.push(message); } });
  assert.deepEqual(await reopened.submit(input), failed);
  assert.deepEqual(await reopened.submit(stopped), pending);
  await setImmediate();
  assert.equal(sent.length, 1);
});

test('owner and one linked DM have distinct lookup, dedupe and oldest-first history scopes', async t => {
  const { open } = fixture(t);
  const sent = [];
  const turns = open({ send(message) { sent.push(message); }, read: message => done(message.split('\n')[0]) }, { now: () => 42 });
  for (const [principal, sessionId] of [[owner, 'browser'], [dm, 'private-dm']]) {
    for (let n = 0; n < 34; n++) {
      const clientId = `turn${n}`;
      assert.deepEqual(await turns.submit({ owner: principal, clientId, sessionId, text: `${principal} msg ${n}` }), pending);
      await setImmediate();
      assert.deepEqual(await turns.status(principal, clientId), done(`${principal} msg ${n}`));
    }
  }
  assert.equal(new Set(sent).size, 68);
  await turns.submit({ ...input, clientId: 'browser-only' });
  assert.equal(await turns.status(dm, 'browser-only'), undefined);
  assert.equal(await turns.status('telegram:102', 'turn9'), undefined);
  assert.deepEqual(await turns.history('telegram:102'), []);
  await assert.rejects(turns.submit({ ...input, owner: 'telegram:102' }), { status: 403 });
  const browser = await turns.history(owner);
  const telegram = await turns.history(dm);
  assert.equal(browser.length, 30);
  assert.equal(telegram.length, 30);
  assert.deepEqual(browser[0], { id: 'turn5', text: 'alice msg 5', createdAt: '1970-01-01T00:00:00.042Z', status: 'done', reply: 'alice msg 5' });
  assert.deepEqual(browser.at(-1), { id: 'browser-only', text: input.text, createdAt: '1970-01-01T00:00:00.042Z', ...pending });
  assert.deepEqual(telegram.map(turn => turn.id), Array.from({ length: 30 }, (_, n) => `turn${n + 4}`));
  assert.ok(telegram.every(turn => turn.reply.startsWith('telegram:101 msg ')));
});

test('private directory and durable full identity binding fail closed on reopen', t => {
  const { open, identity, state, root } = fixture(t);
  open().close();
  assert.equal(statSync(state).mode & 0o777, 0o700);
  assert.equal(statSync(join(state, 'turns.sqlite')).mode & 0o777, 0o600);
  const newProfile = join(root, 'other-profile');
  mkdirSync(newProfile, { mode: 0o700 });
  for (const changed of [{ agent: 'other' }, { profile: newProfile }, { owner: 'bob' },
    { telegram: { bot: '504', user: '101' } }, { telegram: { bot: '503', user: '102' } }]) {
    assert.throws(() => open({}, { identity: { ...identity, ...changed } }), /binding does not match/);
  }
  const withoutDM = { agent: identity.agent, profile: identity.profile, owner: identity.owner };
  assert.throws(() => open({}, { identity: withoutDM }), /binding does not match/);
  assert.throws(() => open({}, { identity: { ...identity, telegram: { bot: '0503', user: '101' } } }), /Invalid Infinitary binding/);
  assert.throws(() => open({}, { state: join(identity.profile, 'store') }), /separate from the profile/);
  const alias = join(root, 'alias');
  symlinkSync(state, alias);
  assert.throws(() => open({}, { state: alias }), /private canonical directory/);
  const unsafe = join(root, 'unsafe');
  mkdirSync(unsafe, { mode: 0o700 });
  // Exercise an unsafe mode even when the runner has umask 077; the fixture parent remains private.
  chmodSync(unsafe, 0o755);
  assert.throws(() => open({}, { state: unsafe }), /private canonical directory/);
  open({}, { identity: { telegram: { user: '101', bot: '503' }, owner, profile: identity.profile, agent: identity.agent } }).close();
});

test('single-flight status settles only from validated evidence before the persisted deadline', async t => {
  const { open } = fixture(t);
  let time = 10;
  let reads = 0;
  let complete;
  const axi = { read() { reads++; return new Promise(resolve => { complete = resolve; }); } };
  const turns = open(axi, { now: () => time });
  await turns.submit(input);
  await setImmediate();
  const first = turns.status(owner, input.clientId);
  const second = turns.status(owner, input.clientId);
  await setImmediate();
  assert.equal(reads, 1);
  complete(pending);
  assert.deepEqual(await Promise.all([first, second]), [pending, pending]);
  turns.close();
  const reopened = open(axi, { now: () => time });
  time += 299_999;
  const last = reopened.status(owner, input.clientId);
  await setImmediate();
  assert.equal(reads, 2);
  const dmInput = { ...input, owner: dm, sessionId: 'private-dm' };
  assert.deepEqual(await reopened.submit(dmInput), busy);
  time++;
  assert.deepEqual(await reopened.submit(dmInput), pending); // Releases elapsed browser fence without reading it.
  assert.deepEqual(await reopened.status(owner, input.clientId), failed);
  complete(done('too late'));
  assert.deepEqual(await last, failed);
  assert.deepEqual(await reopened.submit(input), failed);
  assert.equal((await reopened.history(owner))[0].reply, undefined);
  assert.equal(reads, 2);
});

test('rejects invalid input and permanently fails malformed or unsafe reply evidence', async t => {
  const { open } = fixture(t);
  let evidence;
  let sends = 0;
  const turns = open({ read: () => evidence, send() { sends++; } });
  for (const text of ['', ' \t\n ', '\ud800', '\udc00', 'nul\u0000in text', ' \n/run', '/command', 'x[manolo:something]',
    '[MANOLO:uppercase]', '\u200b/run', '\u0001control', 'a'.repeat(4001)]) {
    await assert.rejects(turns.submit({ ...input, text }), { status: 400 });
  }
  await assert.rejects(turns.submit({ ...input, sessionId: 'bad/path' }), { status: 400 });
  assert.deepEqual(await turns.history(owner), []);
  await setImmediate();
  assert.equal(sends, 0);
  const bad = [null, {}, { status: 'queued' }, { status: 'pending', text: 'not evidence' }, { status: 'failed' },
    { status: 'done' }, { status: 'done', text: 3 }, { ...done('text'), extra: true }, done(''), done('\ud800'),
    done('x\u0000'), done('x\u0001'), done('x\u202e'), done('a'.repeat(16_001)), done('echo [manolo:not safe]')];
  for (const [n, malformed] of bad.entries()) {
    const clientId = `bad-${n}`;
    evidence = malformed;
    assert.deepEqual(await turns.submit({ ...input, clientId }), pending);
    await setImmediate();
    assert.deepEqual(await turns.status(owner, clientId), failed);
    evidence = done('no replacement');
    assert.deepEqual(await turns.status(owner, clientId), failed);
  }
});

test('full histories of maximum-length multibyte turns fit the relay byte ceiling', async t => {
  const { open } = fixture(t);
  const turns = open({ read: () => done('文'.repeat(16_000)) });
  for (let n = 0; n < 32; n++) {
    const clientId = `large-${n}`;
    await turns.submit({ ...input, clientId, text: '文'.repeat(4000) });
    await setImmediate();
    assert.equal((await turns.status(owner, clientId)).status, 'done');
  }
  const history = await turns.history(owner);
  assert.equal(history.length, 30);
  const bytes = Buffer.byteLength(JSON.stringify({ turns: history }));
  assert.ok(bytes > 1_800_000 && bytes < 2 * 1024 * 1024);
  assert.deepEqual(history.map(turn => turn.id), Array.from({ length: 30 }, (_, i) => `large-${i + 2}`));
});
