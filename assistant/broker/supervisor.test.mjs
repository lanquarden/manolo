import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fork, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  unlinkSync,
  renameSync,
  symlinkSync,
  lstatSync,
  copyFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture, provision } from './fixture.mjs';
import { lock } from './external/retained.mjs';
import { closeSync } from 'node:fs';
import { probe } from './external/ready.mjs';

// Linux process / flock semantics. Disposable loopback mocks only. Never log
// even synthetic config, request data, executable output or policy paths.
async function trial(t) {
  const f = await fixture();
  const scratch = mkdtempSync('/tmp/status-test-');
  const run = join(scratch, 'run');
  const supervisors = new Set();
  t.after(async () => {
    for (const p of supervisors) {
      p.child.kill('SIGKILL');
      await p.exit;
    }
    rmSync(scratch, { recursive: true, force: true });
    await f.close();
    assert.deepEqual(f.calls, { connect: 0, target: 0, correct: true });
  });
  function launch(dir = f.secure, file = f.ledger, runtime = run) {
    const child = fork(new URL('./fixture-child.mjs', import.meta.url), ['supervise', dir, file, runtime], {
      env: {},
      execArgv: [],
      silent: true,
    });
    let output = false;
    for (const pipe of [child.stdout, child.stderr])
      pipe.on('data', () => {
        output = true;
      });
    const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
    const exit = once(child, 'exit').then(([code, signal]) => {
      clearTimeout(timer);
      supervisors.delete(p);
      assert.ok(!output);
      return signal ?? code;
    });
    const first = Promise.race([exit, once(child, 'message').then(([msg]) => msg)]);
    const p = { child, exit, first };
    supervisors.add(p);
    return p;
  }
  async function start() {
    const p = launch();
    assert.equal(await p.first, 'ready');
    await probe(run);
    return p;
  }
  function db(sql) {
    const db = new DatabaseSync(f.ledger);
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
  }
  return { f, launch, start, run, db };
}
function childOf(parent) {
  const children = readFileSync(`/proc/${parent.pid}/task/${parent.pid}/children`, 'utf8').trim().split(/\s+/);
  assert.equal(children.length, 1);
  const pid = Number(children[0]);
  assert.ok(pid > 1);
  return pid;
}

test('closed policy, missing or incomplete retained ledger and drift never bootstrap', async (t) => {
  const { f, launch, run, db } = await trial(t);
  const empty = join(f.dir, 'empty');
  mkdirSync(empty);
  const missing = join(f.dir, 'missing');
  assert.equal(await launch().first, 1);
  assert.equal(existsSync(f.ledger), false);
  writeFileSync(f.ledger, '');
  assert.equal(await launch().first, 1);
  assert.equal(lstatSync(f.ledger).size, 0);
  unlinkSync(f.ledger);
  provision(f.secure, f.ledger);
  const intact = readFileSync(f.ledger);
  for (const dir of [empty, missing]) assert.equal(await launch(dir).first, 1);
  f.write('policy.json', '');
  assert.equal(await launch().first, 1);
  f.write('policy.json', f.policy);
  const link = join(f.dir, 'link');
  symlinkSync(f.ledger, link);
  assert.equal(await launch(f.secure, link).first, 1);
  assert.deepEqual(readFileSync(f.ledger), intact);
  for (const sql of [
    'DROP TABLE audit',
    'DELETE FROM site',
    'DELETE FROM audit',
    "UPDATE site SET digest='bad'",
    "INSERT INTO audit VALUES(3,1,'broker','started',NULL)",
  ]) {
    db(sql);
    const broken = readFileSync(f.ledger);
    assert.equal(await launch().first, 1);
    assert.deepEqual(readFileSync(f.ledger), broken);
    writeFileSync(f.ledger, intact);
  }
  await assert.rejects(probe(run));
});

test('both listeners or neither, no token read, single writer, signal and restart', async (t) => {
  const { f, launch, start, run } = await trial(t);
  provision(f.secure, f.ledger);
  const blocker = createServer().listen(Number(new URL(f.scope.approval).port), '127.0.0.1');
  await once(blocker, 'listening');
  try {
    assert.equal(await launch().first, 1);
    await assert.rejects(probe(run));
    await assert.rejects(f.post('workload', { type: 'request' }));
  } finally {
    blocker.close();
  }
  unlinkSync(join(f.secure, 'connect.token'));
  const p = await start();
  assert.equal(await launch().first, 1);
  assert.equal(await launch(f.secure, f.ledger, run + '2').first, 1);
  assert.equal((await f.post('workload', { type: 'request' })).status, 'pending');
  await probe(run);
  p.child.kill('SIGTERM');
  assert.equal(await p.exit, 0);
  await assert.rejects(probe(run));
  const again = await start();
  f.write('policy.json', { ...f.policy, enabled: false });
  await assert.rejects(probe(run));
  assert.equal(await again.exit, 1);
});

for (const fault of [
  'unlink',
  'replace',
  'boot',
  'audit',
  'unknown',
  'child-stop',
  'child-death',
  'parent-stop',
  'parent-death',
])
  test(`IPC readiness withdrawn on ${fault}`, async (t) => {
    const { f, run, start, db } = await trial(t);
    provision(f.secure, f.ledger);
    const p = await start();
    const pid = childOf(p.child);
    switch (fault) {
      case 'unlink':
        unlinkSync(f.ledger);
        break;
      case 'replace':
        renameSync(f.ledger, f.ledger + '.old');
        copyFileSync(f.ledger + '.old', f.ledger);
        break;
      case 'boot':
        db("UPDATE site SET boot='wrong'");
        break;
      case 'audit':
        db('DELETE FROM audit WHERE seq=1');
        break;
      case 'unknown':
        await f.post('workload', { type: 'request' });
        db("UPDATE requests SET state='unknown'");
        break;
      case 'child-stop':
        process.kill(pid, 'SIGSTOP');
        break;
      case 'child-death':
        process.kill(pid, 'SIGKILL');
        break;
      case 'parent-stop':
        p.child.kill('SIGSTOP');
        await delay(3500);
        p.child.kill('SIGCONT');
        break;
      case 'parent-death':
        p.child.kill('SIGKILL');
        break;
    }
    await assert.rejects(probe(run));
    assert.equal(await p.exit, fault === 'parent-death' ? 'SIGKILL' : 1);
    if (fault === 'unlink') assert.equal(existsSync(f.ledger), false);
    if (fault === 'parent-death') {
      await delay(400);
      await assert.rejects(f.post('workload', { type: 'request' }));
      const next = await start();
      next.child.kill('SIGTERM');
      assert.equal(await next.exit, 0);
    }
  });

test('private runtime refuses active peers and stale probe replies', async (t) => {
  const { f, launch, run } = await trial(t);
  provision(f.secure, f.ledger);
  mkdirSync(run, { mode: 0o700 });
  const path = join(run, 'ready.sock');
  const peer = createServer((s) => {
    s.on('error', () => {});
    s.end(Buffer.alloc(16));
  });
  const old = process.umask(0o077);
  peer.listen(path);
  process.umask(old);
  await once(peer, 'listening');
  try {
    await assert.rejects(probe(run));
    assert.equal(await launch().first, 1);
    assert.ok(lstatSync(path).isSocket());
  } finally {
    peer.close();
  }
});

test('blocked startup expires, unlinks no ledger and never respawns', async (t) => {
  const { f, launch, run } = await trial(t);
  provision(f.secure, f.ledger);
  const original = readFileSync(f.ledger);
  const file = join(f.secure, 'policy.json');
  unlinkSync(file);
  execFileSync('mkfifo', [file]);
  const p = launch();
  await delay(400);
  await assert.rejects(probe(run));
  assert.equal(await p.first, 1);
  assert.deepEqual(readFileSync(f.ledger), original);
});

test('parent withholding initial ACK cannot enable either real mTLS listener; late ACK expires', async (t) => {
  const { f } = await trial(t);
  provision(f.secure, f.ledger);
  const fd = lock(f.ledger);
  const child = fork(new URL('./external/server.mjs', import.meta.url), [f.secure, f.ledger], {
    env: {},
    execArgv: [],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc', fd],
  });
  const exit = once(child, 'exit');
  t.after(() => {
    child.kill('SIGKILL');
    closeSync(fd);
  });
  const next=()=>Promise.race([once(child,'message'),exit]);
  assert.equal((await next())[0], 'bound');
  const id = 'a'.repeat(32);
  child.send({ id, deadline: Number(process.hrtime.bigint() / 1000000n) + 500 });
  assert.equal((await next())[0], id);
  for (const role of ['workload', 'owner']) await assert.rejects(f.post(role, { type: 'request' }));
  await delay(550);
  child.send('activate:' + id);
  assert.equal((await exit)[0], 1);
});

test('restart rejects old format, lost tails, duplicate fences and terminal contradictions before any boot write', async (t) => {
  const { f, launch, start, db } = await trial(t);
  provision(f.secure, f.ledger);
  const first = await start();
  const work = (message) => f.post('workload', message);
  const { id } = await work({ type: 'request' });
  const { review } = await work({ type: 'review' });
  await work({ type: 'intent', review });
  const { challenge } = await f.post('owner', { type: 'challenge', id });
  assert.deepEqual(await f.post('owner', { type: 'approve', review, assertion: f.signChallenge(challenge) }), {
    status: 'approved',
  });
  await work({ type: 'review' });
  await work({ type: 'inspect' });
  assert.deepEqual(await work({ type: 'invalid' }), { status: 'denied' });
  first.child.kill('SIGTERM');
  assert.equal(await first.exit, 0);
  const good = readFileSync(f.ledger);
  const consumed = `INSERT INTO audit SELECT NULL,1,'workload','consumed',trace FROM requests;`;
  const dispatch = consumed + `INSERT INTO audit SELECT NULL,1,'broker','dispatched',trace FROM requests;`;
  const unknown = dispatch + `INSERT INTO audit SELECT NULL,1,'broker','unknown',trace FROM requests;`;
  const head = 'UPDATE site SET audit_head=(SELECT max(seq) FROM audit);';
  for (const sql of [
    `PRAGMA user_version=0;ALTER TABLE site DROP COLUMN audit_head;ALTER TABLE requests RENAME TO old;
    CREATE TABLE requests (key TEXT PRIMARY KEY, expires INTEGER NOT NULL, state TEXT NOT NULL, trace TEXT NOT NULL);
    INSERT INTO requests SELECT * FROM old;DROP TABLE old;`,
    `UPDATE site SET audit_head='invalid'`,
    `DELETE FROM audit WHERE seq=(SELECT max(seq) FROM audit)`,
    `INSERT INTO audit SELECT NULL,at,actor,event,trace FROM audit WHERE event='requested';` + head,
    consumed + consumed + head + `UPDATE requests SET state='consumed'`,
    dispatch + head,
    dispatch + head + `UPDATE requests SET state='finished'`,
    unknown + head + `UPDATE requests SET state='finished'`,
    unknown + head + `UPDATE requests SET state='unknown';DELETE FROM audit WHERE event='unknown'`,
    unknown + head + `UPDATE requests SET state='approved'`,
    `UPDATE requests SET state='finished'`,
    `UPDATE audit SET actor='today' WHERE event='approved'`,
  ]) {
    db(sql);
    const broken = readFileSync(f.ledger);
    assert.equal(await launch().first, 1);
    assert.deepEqual(readFileSync(f.ledger), broken);
    writeFileSync(f.ledger, good);
  }
  const valid = await start();
  assert.equal((await work({ type: 'execute', id })).status, 'denied');
  valid.child.kill('SIGTERM');
  assert.equal(await valid.exit, 0);
});
