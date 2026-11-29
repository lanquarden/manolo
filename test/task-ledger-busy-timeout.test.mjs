import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openTaskStore } from '../src/task-store.mjs';

// Design §11 D6: one busy timeout, set where the ledger is opened. Two connections writing the same file is the normal
// case rather than a corner - the ledger has its own handle and anything else driving the same database opens another -
// and without a timeout the loser of a write race sees `SQLITE_BUSY` ("database is locked") from a transaction that
// has nothing to do with what it asked for. That surfaced intermittently in `task-flow`, which is why this is a test
// about the *interleaving* and not only about the pragma.
const BUSY_TIMEOUT_MS = 5_000;
// How long the other process holds its write lock. Long enough that the waiting handle has to actually wait, short
// enough that the wait fits comfortably inside the timeout and inside the suite's own per-test budget.
const HOLD_MS = 600;

// The lock holder runs in another process on purpose: `node:sqlite` is synchronous, so a second handle in this process
// could never observe a lock that this process is holding - it would block the only thread that could release it.
const holder = `
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.env.LEDGER_PATH);
db.exec('BEGIN IMMEDIATE');
process.stdout.write('locked\\n');
await new Promise(done => setTimeout(done, ${HOLD_MS}));
db.exec('COMMIT');
db.close();
`;

test('every handle the ledger is opened with carries the same bounded busy timeout', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-ledger-busy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openTaskStore(new DatabaseSync(join(dir, 'tasks.sqlite')));
  t.after(() => store.db.close());
  const memory = openTaskStore(new DatabaseSync(':memory:'));
  t.after(() => memory.db.close());
  // The store owns the setting: both shapes carry it, and nothing outside had to be told about it.
  assert.equal(store.db.prepare('PRAGMA busy_timeout').get().timeout, BUSY_TIMEOUT_MS);
  assert.equal(memory.db.prepare('PRAGMA busy_timeout').get().timeout, BUSY_TIMEOUT_MS);
});

test('two handles writing the same file serialise instead of throwing', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-ledger-busy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'tasks.sqlite');
  const store = openTaskStore(new DatabaseSync(path));
  t.after(() => store.db.close());
  // A row the writer below can update without touching a Task's state machine.
  store.create({ owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title: 'busy', input: 'busy', key: 'create-busy' });

  const child = spawn(process.execPath, ['--input-type=module', '-e', holder], {
    env: { ...process.env, LEDGER_PATH: path }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const exited = once(child, 'exit');
  const locked = await new Promise((resolve, reject) => {
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      output += chunk;
      if (output.includes('locked')) resolve();
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => reject(new Error(`lock holder failed: ${chunk}`)));
    child.on('error', reject);
  });

  // While the other process holds the write lock, a handle without the ledger's timeout gives up at once. This is the
  // failure D6 removes, reproduced in the same window as the pass below so the two are about one interleaving.
  const raw = new DatabaseSync(path);
  try {
    assert.throws(() => raw.exec('BEGIN IMMEDIATE'), /locked|busy/i);
  } finally { raw.close(); }

  // The ledger's own handle waits for the lock instead, and commits once the other process releases it.
  const task = store.create({ owner: 'owner', agent: 'agent', scope: 'scope', originTurnId: 'turn', title: 'waited', input: 'waited', key: 'create-waited' });
  assert.equal(store.status(task.id), 'queued');
  await exited;
  assert.equal(child.exitCode, 0);
});
