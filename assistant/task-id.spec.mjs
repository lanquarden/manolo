import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Ledger } from './plugin/ledger.ts';
import { Queue } from './plugin/queue.ts';

const input = {
  op: 'prepare',
  title: 'Review',
  workspace: 'local',
  brief: 'Check',
  original: 'Check',
  provider: '',
  model: '',
  proposal: '',
  requestId: 'save',
};
const pick = { provider: 'fixture', providerName: 'Test', model: 'test', reasoning: true };
const route = {
  version: 1,
  head: 'abc',
  dirty: false,
  worktree: true,
  evidence: ['local'],
  reason: 'Small change',
  steps: ['Inspect fixture'],
  risk: 'Local only',
  checks: ['test'],
};
const prepare = (q, owner, changes = {}, evidence = route) =>
  q.prepare(owner, { ...input, ...changes }, pick, 'policy', { machine: 'local', folder: '/fixture' }, false, evidence);
const key = ({ id, digest, revision }) => ({ id, digest, revision });

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'manolo-task-id-'));
  const path = join(dir, 'queue.sqlite');
  const q = new Queue(path),
    other = new Queue(path),
    ledger = new Ledger(path),
    sql = new DatabaseSync(path);
  t.after(() => {
    for (const handle of [q, other, ledger, sql]) handle.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { q, other, ledger, sql };
}

test('task numbers are owner-local, transactional and stable through review, dispatch and ledger reads', (t) => {
  const { q, other, ledger, sql } = fixture(t);
  prepare(q, 'a', { taskId: 'MAN-999' });
  prepare(other, 'a');
  const [first] = q.plans('a');
  assert.equal(first.taskId, 'MAN-1');
  assert.deepEqual(first.route, route);
  assert.deepEqual(first.steps, route.steps);
  assert.equal(first.risk, route.risk);
  assert.throws(() => prepare(other, 'a', {}, { ...route, dirty: true }), /Conflicting/);
  prepare(other, 'b');
  assert.equal(other.plans('b')[0].taskId, 'MAN-1');
  prepare(other, 'a', { requestId: 'edit', base: key(first), brief: 'Revised' });
  const [edited] = q.plans('a');
  assert.equal(edited.taskId, first.taskId);
  const approve = { ...key(edited), requestId: 'approve' };
  const { run } = q.approve('a', approve, 'policy');
  assert.equal(run.id, edited.id);
  assert.equal(run.taskId, first.taskId);
  q.bind('a', run.id, 'session');
  q.mark('a', run.id, 'sent');
  assert.equal(ledger.find('a', 'session').taskId, first.taskId);
  assert.equal(other.approve('a', approve, 'policy').fresh, false);
  sql.exec(`CREATE TRIGGER reject_plan BEFORE INSERT ON build_plans BEGIN SELECT RAISE(ABORT,'rollback'); END`);
  assert.throws(() => prepare(q, 'a', { requestId: 'next' }), /rollback/);
  sql.exec('DROP TRIGGER reject_plan');
  prepare(other, 'a', { requestId: 'next' });
  const [second] = q.plans('a');
  assert.equal(second.taskId, 'MAN-2');
  q.abandon('a', second);
  prepare(other, 'a', { requestId: 'last' });
  assert.equal(q.plans('a')[0].taskId, 'MAN-3');
});

test('route evidence is covered by approval even when steps and risk stay unchanged', (t) => {
  const { q, sql } = fixture(t);
  prepare(q, 'a');
  const [plan] = q.plans('a');
  sql
    .prepare('UPDATE build_plans SET body=? WHERE owner=?')
    .run(JSON.stringify({ ...plan, route: { ...route, head: 'changed' } }), 'a');
  assert.throws(() => q.approve('a', { ...key(plan), requestId: 'approve' }, 'policy'), /policy changed/);
  assert.deepEqual(q.read('a').runs, []);
});

test('legacy review without label or route retains its original digest and can still be approved', (t) => {
  const { q, other, sql } = fixture(t);
  q.prepare('a', input, pick, 'policy', { machine: 'local', folder: '/fixture' });
  const [{ digest, taskId, ...body }] = q.plans('a');
  assert.equal(body.route, undefined);
  assert.ok(body.steps.length);
  const legacy = {
    ...body,
    digest: createHash('sha256')
      .update(JSON.stringify(['a', 'policy', body]))
      .digest('hex'),
  };
  sql.prepare('UPDATE build_plans SET body=? WHERE owner=?').run(JSON.stringify(legacy), 'a');
  const claim = other.approve('a', { ...key(legacy), requestId: 'approve' }, 'policy');
  assert.equal(claim.run.taskId, undefined);
  assert.equal(claim.run.id, body.id);
});

test('completed routing retry across reopen returns the same card without reclassifying', (t) => {
  const { q, other, sql } = fixture(t);
  const origin = { ...input, workspace: '@auto', routing: 1 };
  q.prepare('a', input, pick, 'policy', { machine: 'local', folder: '/fixture' }, false, route, origin);
  const reopened = new Queue(sql.location());
  try {
    assert.ok(reopened.prepared('a', origin));
    assert.throws(() => other.prepared('a', { ...origin, brief: 'different' }));
    assert.equal(reopened.plans('a')[0].taskId, 'MAN-1');
  } finally {
    reopened.close();
  }
});

test('concurrent processes allocate distinct labels and collapse duplicate requests', async (t) => {
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const { sql, q } = fixture(t);
  const worker = `import {Queue} from ${JSON.stringify(new URL('./plugin/queue.ts', import.meta.url).href)};
    const db = new Queue(process.argv[1]);
    for (const requestId of ['same',process.argv[2]])
      db.prepare('owner',{...${JSON.stringify(input)},requestId},${JSON.stringify(pick)},'policy',{machine:'local',folder:'/fixture'});
    db.close();`;
  await Promise.all(
    ['a', 'b', 'c', 'd'].map(async (key) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', worker, sql.location(), key], {
        stdio: 'inherit',
      });
      assert.equal((await once(child, 'exit'))[0], 0);
    }),
  );
  assert.deepEqual(
    q.plans('owner').map((p) => p.taskId),
    ['MAN-1', 'MAN-2', 'MAN-3', 'MAN-4', 'MAN-5'],
  );
});
