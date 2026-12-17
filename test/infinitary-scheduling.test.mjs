import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createScheduling } from '../pilots/infinitary/scheduling.mjs';
import { key } from '../src/relay-config.mjs';

const turn = 'a'.repeat(64);
const other = 'b'.repeat(64);
const failed = { status: 'failed' };
const pending = { status: 'pending' };
const t0 = '2030-01-01T00:00:00.000Z';
const done = days => ({ status: 'done', text: `PILOT207 common weekends: ${days}` });

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'scheduling207-'));
  const schedules = [];
  t.after(async () => {
    await Promise.all(schedules.map(schedule => schedule.close()));
    await rm(root, { force: true, recursive: true });
  });
  const calls = [];
  const inbox = { family: [], 'dm-a': [], 'dm-b': [] };
  const intents = { ...options.intents };
  const text = {
    family: 'PILOT207 request availability', 'dm-a': 'PILOT207 free dm-a 1101', 'dm-b': 'PILOT207 free dm-b 0111',
    ...options.text,
  };
  const bridges = Object.fromEntries(Object.keys(inbox).map(home => [home, {
    async matchesMessage(id, prompt) {
      assert.equal(id, turn);
      if (intents[home] === undefined) return undefined;
      return prompt === undefined || intents[home] === prompt;
    },
    async send(id, prompt) {
      assert.equal(id, turn);
      calls.push(['send', home, prompt]);
      assert.equal(intents[home], undefined);
      intents[home] = prompt;
      return { id, status: 'acknowledged' };
    },
    async status(id) {
      if (options.stockStatus) {
        const result = await options.stockStatus(home, id);
        if (result !== undefined) return result;
      }
      return { id, status: 'reply-observed', round: { id: 'round', reply: { eligibility: 'completed', text: text[home] } } };
    },
  }]));
  function open(revoked = false, signal = new AbortController().signal) {
    const schedule = createScheduling({ root, bridges, revoked, signal,
      authenticate: async name => name === 'alice' ? { user: name, agent: 'dm-a' } : undefined,
      async post(from, to, text, idem) {
        calls.push(['post', from, to, text]);
        const id = key('inbox', from, idem);
        const note = { id, from, text, createdAt: t0 };
        if (options.deliver) return options.deliver(inbox, to, note);
        inbox[to].push(note);
        return { id };
      },
      async notes(to) {
        calls.push(['read', to]);
        return inbox[to].slice();
      },
    });
    schedules.push(schedule);
    return schedule;
  }
  return { root, open, calls, inbox };
}

async function settled(schedule) {
  for (let i = 0; i < 200; i++) {
    const status = schedule.status(turn);
    if (status?.status !== 'pending') return status;
    await delay(5);
  }
  assert.fail('Scheduling did not settle');
}

const familySend = ['send', 'family', 'PILOT207 weekends'];
const personalSend = ['send', 'dm-a', 'PILOT207 availability dm-a'];
const askA = ['post', 'family', 'dm-a', `PILOT207 ask ${turn} dm-a`];
const askB = ['post', 'family', 'dm-b', `PILOT207 ask ${turn} dm-b`];
const responseA = ['post', 'dm-a', 'family', `PILOT207 free ${turn} dm-a 1101`];
const responseB = ['post', 'dm-b', 'family', `PILOT207 free ${turn} dm-b 0111`];

test('one admitted schedule joins retries, checks each recipient, and retains only a common-date result', async t => {
  const { open, calls, inbox } = await fixture(t);
  const schedule = open();
  // Even an exact-looking note without an admitted turn does not start work.
  inbox['dm-a'].push({ id: other, from: 'family', text: askA[3], createdAt: t0 });
  assert.equal(schedule.status(turn), undefined);
  assert.equal(await schedule.offer('alice'), undefined);
  for (const id of [null, 1, turn + '\n', 'A'.repeat(64)]) assert.deepEqual(schedule.submit(id), failed);
  assert.deepEqual(calls, []);
  assert.deepEqual(schedule.submit(turn), pending);
  assert.deepEqual(schedule.submit(turn), pending);
  assert.deepEqual(schedule.submit(other), failed);
  assert.deepEqual(await settled(schedule), done('2030-01-12, 2030-01-26'));
  const expected = [familySend, askA, ['read', 'dm-a'], personalSend, responseA, ['read', 'family'],
    askB, ['read', 'dm-b'], ['send', 'dm-b', 'PILOT207 availability dm-b'], responseB, ['read', 'family']];
  assert.deepEqual(calls, expected);
  await schedule.close();
  const reopened = open();
  assert.deepEqual(reopened.status(turn), done('2030-01-12, 2030-01-26'));
  assert.deepEqual(reopened.submit(turn), reopened.status(turn));
  assert.deepEqual(reopened.submit(other), failed);
  assert.equal(reopened.status(other), undefined);
  assert.deepEqual(calls, expected);
});

for (const [maskA, maskB, expected] of [['1010', '1011', '2030-01-05, 2030-01-19'], ['0100', '1011', 'none']]) {
  test(`compute intersection from independently read-back masks ${maskA}/${maskB}`, async t => {
    const { open } = await fixture(t, { text: { 'dm-a': `PILOT207 free dm-a ${maskA}`, 'dm-b': `PILOT207 free dm-b ${maskB}` } });
    const schedule = open();
    assert.deepEqual(schedule.submit(turn), pending);
    assert.deepEqual(await settled(schedule), done(expected));
    if (expected === 'none') assert.equal(await schedule.offer('alice'), undefined);
    else assert.deepEqual((await schedule.offer('alice')).choices, expected.split(', '));
  });
}

for (const [home, text] of [
  ['family', 'PILOT207 request availability; book it'],
  ['dm-a', 'PILOT207 free dm-b 1101'],
  ['dm-a', 'PILOT207 free dm-a 1101\n'],
  ['dm-a', 'PILOT207 free dm-a 1101 private-reason'],
  ['dm-a', 'Any Saturday works.'],
  ['dm-a', 'PILOT207 free dm-a 1102'],
]) {
  test(`refuse unrecognized ${home} stock reply ${JSON.stringify(text)}`, async t => {
    const { open, calls } = await fixture(t, { text: { [home]: text } });
    const schedule = open();
    schedule.submit(turn);
    assert.deepEqual(await settled(schedule), failed);
    assert.equal(await schedule.offer('alice'), undefined);
    assert.deepEqual(calls, home === 'family' ? [familySend] : [familySend, askA, ['read', 'dm-a'], personalSend]);
  });
}

for (const [name, corrupt] of [
  ['missing', () => {}],
  ['wrong recipient', (boxes, _to, note) => boxes['dm-b'].push(note)],
  ['wrong sender', (boxes, to, note) => boxes[to].push({ ...note, from: 'dm-b' })],
  ['wrong id', (boxes, to, note) => boxes[to].push({ ...note, id: other })],
  ['corrupt text', (boxes, to, note) => boxes[to].push({ ...note, text: `${note.text} extra` })],
  ['duplicate', (boxes, to, note) => boxes[to].push(note, note)],
]) {
  test(`POST success does not confirm a ${name} ask receipt`, async t => {
    const { open, calls } = await fixture(t, { deliver(boxes, to, note) {
      corrupt(boxes, to, note);
      return { id: note.id };
    } });
    const schedule = open();
    schedule.submit(turn);
    assert.deepEqual(await settled(schedule), failed);
    assert.deepEqual(calls, [familySend, askA, ['read', 'dm-a']]);
  });
}

test('an uncorroborated second mask cannot publish a result or offer', async t => {
  const { open, calls } = await fixture(t, { deliver(boxes, to, note) {
    boxes[to].push(note.from === 'dm-b' ? { ...note, text: `PILOT207 free ${turn} dm-b 1111` } : note);
    return { id: note.id };
  } });
  const schedule = open();
  schedule.submit(turn);
  assert.deepEqual(await settled(schedule), failed);
  assert.deepEqual(calls.at(-1), ['read', 'family']);
  assert.equal(await schedule.offer('alice'), undefined);
});

test('a wrong POST id fails before reading or advancing to the personal home', async t => {
  const { open, calls } = await fixture(t, { deliver(boxes, to, note) {
    boxes[to].push(note);
    return { id: other };
  } });
  const schedule = open();
  schedule.submit(turn);
  assert.deepEqual(await settled(schedule), failed);
  assert.deepEqual(calls, [familySend, askA]);
});

test('ordinary family turn already journaled at the same id is not a scheduling request', async t => {
  const { open, calls } = await fixture(t, { intents: { family: 'PILOT207 quick question' } });
  const schedule = open();
  assert.deepEqual(schedule.submit(turn), pending);
  assert.deepEqual(await settled(schedule), failed);
  assert.deepEqual(calls, []);
});

test('wrong bridge status id does not count as a stock response', async t => {
  const { open, calls } = await fixture(t, { stockStatus: async () => ({ id: other, status: 'queued' }) });
  const schedule = open();
  schedule.submit(turn);
  assert.deepEqual(await settled(schedule), failed);
  assert.deepEqual(calls, [familySend]);
});

test('poll pending stock status with the exact id until a completed reply is observed', async t => {
  const checked = [];
  const { open } = await fixture(t, { stockStatus: async (home, id) => {
    assert.equal(id, turn);
    if (home !== 'family') return;
    checked.push(id);
    if (checked.length === 1) return { id, status: 'not-observed' };
    if (checked.length === 2) return { id, status: 'queued' };
  } });
  const schedule = open();
  schedule.submit(turn);
  assert.deepEqual(await settled(schedule), done('2030-01-12, 2030-01-26'));
  assert.equal(checked.length, 3);
});

test('deadline fails a stock read that never settles', async t => {
  const entered = Promise.withResolvers();
  const { open, calls } = await fixture(t, { stockStatus: async () => {
    entered.resolve();
    return new Promise(() => {});
  } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const schedule = open();
  schedule.submit(turn);
  await entered.promise;
  t.mock.timers.tick(10_000);
  // Flush promise reactions without a clock that depends on the mock.
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.deepEqual(schedule.status(turn), failed);
  assert.deepEqual(calls, [familySend]);
});

test('competing instances cannot recover an unconfirmed turn; abort durably fails it', async t => {
  const entered = Promise.withResolvers();
  const hold = Promise.withResolvers();
  const { open, calls } = await fixture(t, { stockStatus: async () => { entered.resolve(); return hold.promise; } });
  const lifecycle = new AbortController();
  const first = open(false, lifecycle.signal);
  const competing = open();
  assert.deepEqual(first.submit(turn), pending);
  assert.deepEqual(competing.submit(other), failed);
  assert.deepEqual(competing.submit(turn), failed);
  assert.deepEqual(competing.status(turn), failed);
  await entered.promise;
  lifecycle.abort();
  await first.close();
  hold.resolve({ id: turn, status: 'reply-observed', round: { id: 'late', reply: { eligibility: 'completed', text: 'PILOT207 request availability' } } });
  await delay(1);
  const reopened = open();
  assert.deepEqual(reopened.status(turn), failed);
  assert.deepEqual(reopened.submit(turn), failed);
  assert.deepEqual(reopened.submit(other), failed);
  assert.deepEqual(calls, [familySend]);
});

test('process exit during the first dispatch leaves a pending fence that cannot replay', async t => {
  const { root, open, calls } = await fixture(t);
  const moduleURL = new URL('../pilots/infinitary/scheduling.mjs', import.meta.url).href;
  const exit = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { createScheduling } from ${JSON.stringify(moduleURL)};
    const family = { matchesMessage: async () => undefined, send: async () => process.exit(73) };
    const schedule = createScheduling({ root: process.argv[1], bridges: { family }, revoked: false,
      signal: new AbortController().signal, authenticate: async () => undefined });
    if (schedule.submit(process.argv[2]).status !== 'pending') process.exit(1);
  `, root, turn], { timeout: 5000, env: Object.fromEntries(['TMPDIR', 'NODE_COMPILE_CACHE']
    .filter(name => process.env[name]).map(name => [name, process.env[name]])) });
  assert.equal(exit.status, 73, 'child did not exit at dispatch');
  const reopened = open();
  assert.deepEqual(reopened.status(turn), failed);
  assert.deepEqual(reopened.submit(turn), failed);
  assert.deepEqual(reopened.submit(other), failed);
  assert.deepEqual(calls, []);
});

test('a corrupt fence is not permission to start fresh', async t => {
  const { root, open, calls } = await fixture(t);
  await writeFile(join(root, 'scheduling.sqlite'), 'not a schedule database');
  const schedule = open();
  assert.deepEqual(schedule.submit(turn), failed);
  assert.deepEqual(schedule.status(turn), failed);
  assert.deepEqual(calls, []);
});

test('revocation admits no partial family exercise and cannot reopen an old result', async t => {
  const { open, calls } = await fixture(t);
  const revoked = open(true);
  assert.deepEqual(revoked.submit(turn), failed);
  assert.equal(await revoked.offer('alice'), undefined);
  assert.deepEqual(calls, []);
  const active = open();
  active.submit(turn);
  assert.deepEqual(await settled(active), done('2030-01-12, 2030-01-26'));
  assert.deepEqual(revoked.status(turn), failed);
  assert.equal(await revoked.offer('alice'), undefined);
});
