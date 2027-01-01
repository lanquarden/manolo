import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { provisionPolicy } from './inventory/policy-store.mjs';
import { provisionAsk } from './settings/ask.mjs';

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'policy-'));
  const file = join(dir, 'policy.sqlite');
  const binding = provisionPolicy(file, 'first', 1, ['v'.repeat(26)]);
  const children = new Set();
  async function stop(child) {
    const exited = once(child, 'exit');
    child.disconnect();
    await exited;
    children.delete(child);
  }
  t.after(async () => {
    await Promise.all([...children].map(stop));
    rmSync(dir, { recursive: true, force: true });
  });
  async function start() {
    const child = fork(new URL('./inventory/process-fixture.mjs', import.meta.url), [], { env: {}, execArgv: [] });
    children.add(child);
    async function call(op, args = {}) {
      const reply = once(child, 'message', { signal: AbortSignal.timeout(5000) });
      child.send({ op, ...args });
      const [answer] = await reply;
      if (answer.error) throw Error(answer.error);
      return answer.value;
    }
    const pid = await call('open', { binding });
    return { call, pid, stop: () => stop(child) };
  }
  return { start, file, dir };
}

test('two processes race one CAS, observe the winner and retain revision and handles across restart', async t => {
  const { start, file } = setup(t);
  const [a, b] = await Promise.all([start(), start()]);
  assert.notEqual(a.pid, b.pid);
  const before = await a.call('prepare', { policy: 'Allow' });
  assert.equal(await b.call('prepare', { policy: 'Ask' }), before);
  const results = await Promise.allSettled([a.call('commit'), b.call('commit')]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const current = await a.call('list');
  assert.equal(current.policy, results[0].status === 'fulfilled' ? 'Allow' : 'Ask');
  assert.deepEqual(await b.call('list'), current);
  await a.call('prepare', { policy: 'Allow' });
  await b.call('set', { policy: 'Deny' });
  await b.call('set', { policy: current.policy });
  await assert.rejects(a.call('commit'), /unavailable/);
  await Promise.all([a.stop(), b.stop()]);
  const reopened = await start();
  assert.deepEqual(await reopened.call('list'), current);
  assert.notEqual(await reopened.call('prepare', { policy: 'Deny' }), before);
  const db = new DatabaseSync(file, { readOnly: true });
  try { assert.equal(db.prepare('SELECT revision FROM policy').get().revision, 5); }
  finally { db.close(); }
});

test('another process denies after Ask spend: no simulated dispatch, stale inventory also refused', async t => {
  const { start, dir } = setup(t);
  const [a, b] = await Promise.all([start(), start()]);
  await b.call('set', { policy: 'Ask' });
  const { ref } = await a.call('list');
  const file = join(dir, 'ask.sqlite');
  provisionAsk(file);
  assert.equal(await a.call('begin', { file, ref }), 'spent');
  await b.call('set', { policy: 'Deny' });
  assert.deepEqual(await a.call('resume'), { status: 'unknown', reads: 0 });
  assert.equal((await a.call('list')).policy, 'Deny');
  const updated = await b.call('version', { version: 2, revision: 2 });
  assert.notEqual(updated.ref, ref);
  await assert.rejects(a.call('list'), /unavailable/);
  await assert.rejects(a.call('version', { version: 1, revision: 2 }), /unavailable/);
  assert.deepEqual(await a.call('version', { version: 2, revision: 2 }), updated);
});

test('missing, replaced, locked or damaged authority cannot fall back to Allow', async t => {
  const { start, file } = setup(t);
  const a = await start();
  await a.call('set', { policy: 'Allow' });
  const db = new DatabaseSync(file);
  try {
    db.exec('BEGIN IMMEDIATE');
    await assert.rejects(a.call('list'), /unavailable/);
    db.exec("ROLLBACK; UPDATE policy SET body='{}'");
    await assert.rejects(a.call('list'), /unavailable/);
  } finally { db.close(); }
  renameSync(file, file + '.old');
  await assert.rejects(a.call('list'), /unavailable/);
  provisionPolicy(file, 'first', 1, ['v'.repeat(26)]);
  await assert.rejects(a.call('list'), /unavailable/);
});

test('exact dispatch fence catches policy ABA after asynchronous recheck already returned Ask', async t => {
  const { start, dir } = setup(t);
  const [a, b] = await Promise.all([start(), start()]);
  await b.call('set', { policy: 'Ask' });
  const { ref } = await a.call('list');
  const file = join(dir, 'ask.sqlite');
  provisionAsk(file);
  assert.equal(await a.call('begin', { file, ref, beforeFence: true }), 'spent');
  await b.call('set', { policy: 'Deny' });
  await b.call('set', { policy: 'Ask' });
  assert.deepEqual(await a.call('resume'), { status: 'unknown', reads: 0 });
});
