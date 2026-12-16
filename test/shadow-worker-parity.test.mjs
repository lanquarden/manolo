import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { RELAY_ENV, workerEnv } from '../fixtures/admission.mjs';
import { observe } from '../pilots/shadow/observer.mjs';

const password = 'p'.repeat(32);
const token = 'w'.repeat(32);
const authorization = `Basic ${Buffer.from('owner:' + password).toString('base64')}`;
const key = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

async function until(check, label) {
  const deadline = Date.now() + 30_000;
  do {
    const value = await check();
    if (value) return value;
    await sleep(25);
  } while (Date.now() < deadline);
  assert.fail(`Timed out: ${label}`);
}

async function start(stack, role, env, pattern) {
  const child = spawn(process.execPath, [`src/${role}.mjs`], {
    cwd: new URL('../', import.meta.url), env: { PORT: '0', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  stack.defer(async () => {
    child.kill('SIGKILL');
    await closed;
  });
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += chunk; });
  const port = await until(() => {
    assert.equal(child.exitCode, null, log);
    return pattern.exec(log)?.[1];
  }, role);
  return `http://127.0.0.1:${port}`;
}

async function fixture(stack) {
  const dir = await mkdtemp(join(tmpdir(), 'shadow-worker-'));
  stack.defer(() => rm(dir, { recursive: true, force: true }));
  const data = join(dir, 'worker');
  const url = await start(stack, 'worker', {
    ...workerEnv(['owner']), MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: 'primary', MANOLO_AGENT_TOKEN: token,
    MANOLO_DATA_DIR: data, MANOLO_CODING_TOOLS: '0', MANOLO_FIXTURE_TOOLS: '1',
    MANOLO_TASK_SLOTS: '1', MANOLO_TASK_TICK_MS: '100', MANOLO_RELAY_URL: 'http://127.0.0.1:1',
  }, /worker listening on (\d+)/);
  const config = join(dir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { primary: { url, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } }, routes: [], inbox: [],
  }));
  const web = await start(stack, 'relay', {
    ...RELAY_ENV, MANOLO_INTERNAL_PORT: '0', MANOLO_DATA_DIR: join(dir, 'relay'),
    MANOLO_RELAY_CONFIG: config, PRIMARY_TOKEN: token, OWNER_PASSWORD: password,
    MANOLO_WORK_SESSION_AGENT: 'primary',
  }, /web listening on .*:(\d+)/);
  const db = new DatabaseSync(join(data, 'harness.sqlite'), { readOnly: true });
  stack.defer(() => db.close());
  async function create(id, args) {
    const text = `fixture-tool:${JSON.stringify({ name: 'create_task', args })}`;
    const res = await fetch(web + '/api/turns', {
      method: 'POST', headers: { authorization, 'content-type': 'application/json', 'x-manolo-request': '1' },
      body: JSON.stringify({ id, text }), signal: AbortSignal.timeout(10_000),
    });
    assert.equal(res.status, 200);
    const ack = await res.json();
    assert.deepEqual(ack, { status: 'pending', activity: 'queued' });
    await until(async () => {
      const result = await fetch(web + '/api/turns/' + id, { headers: { authorization }, signal: AbortSignal.timeout(10_000) });
      assert.equal(result.status, 200);
      const turn = await result.json();
      if (turn.status === 'pending') return false;
      assert.equal(turn.status, 'done');
      assert.equal(turn.tools.find(tool => tool.name === 'create_task')?.status, 'ok');
      return true;
    }, id);
    const origin = key('web', 'owner', 'primary', id);
    const rows = db.prepare('SELECT * FROM task_ledger WHERE origin_turn_id = ?').all(origin);
    assert.equal(rows.length, 1);
    const parent = db.prepare(`SELECT status FROM submissions WHERE conversation_id = ?
      AND json_extract(record, '$.requestId') = ?`).all(rows[0].parent_session_id, origin);
    assert.deepEqual(parent.map(row => row.status), ['done']);
    return rows[0];
  }
  return { dir, db, create };
}

// Only compare stable facts. Bind run-specific IDs to the exact Pi start request before dropping them.
async function terminal(db, queued) {
  const row = await until(() => {
    const current = db.prepare('SELECT * FROM task_ledger WHERE id = ?').get(queued.id);
    if (['queued', 'running'].includes(current.status)) return;
    assert.equal(current.status, 'done');
    return current;
  }, 'Task finish');
  assert.ok(row.execution_id && row.admitted_submission_id && row.task_session_id);
  assert.notEqual(row.task_session_id, row.parent_session_id);
  assert.ok(row.finish_accepted_at);
  const submissions = db.prepare(`SELECT id, status, json_extract(record, '$.requestId') AS request
    FROM submissions WHERE conversation_id = ?`).all(row.task_session_id);
  assert.equal(submissions.length, 1);
  const [pi] = submissions;
  assert.equal(String(pi.id), row.admitted_submission_id);
  assert.equal(pi.request, `task-${row.id}-${row.execution_id}`);
  assert.equal(pi.status, 'done');
  const { id, execution_id, admitted_submission_id, parent_session_id, task_session_id,
    created_at, updated_at, finish_accepted_at, ...facts } = row;
  assert.equal(facts.origin_turn_id, queued.origin_turn_id);
  assert.equal(facts.input, queued.input);
  assert.equal(facts.execution_kind, 'start');
  assert.equal(facts.admission_pending, 0);
  assert.equal(facts.admission_withdrawn, 0);
  assert.equal(facts.slot_held, 0);
  assert.equal(facts.finish_required, 1);
  assert.equal(facts.finish_summary, 'selected:fixture:none');
  assert.equal(facts.outcome, facts.finish_summary);
  for (const field of ['blueprint_id', 'blueprint_revision', 'blueprint_snapshot', 'profile_snapshot', 'resolved_profile']) {
    assert.equal(facts[field], null, field);
  }
  return facts;
}

const cases = [
  ['provider', () => { throw new Error('scripted failure'); }],
  ['schema', () => ({ choice: 'document' })],
  ['out-of-set', () => 'implement'],
  ['choice', () => 'document'],
  ['timeout', () => new Promise(() => {})],
];

async function run(t, scenario, model) {
  const stack = new AsyncDisposableStack();
  try {
    const { dir, db, create } = await fixture(stack);
    // Keep the only slot occupied so the real Task acknowledgement cannot race the scheduler.
    const gate = join(dir, 'release');
    const blocker = await create('hold-slot', { title: 'Hold slot', task: `Wait.\nfixture:gate:${gate}\nfixture:finish` });
    await until(() => db.prepare(`SELECT id FROM task_ledger WHERE id = ? AND status = 'running'
      AND slot_held = 1 AND admitted_submission_id IS NOT NULL`).get(blocker.id), 'occupied slot');

    const args = { title: 'Document change', task: 'Document the change.\nfixture:finish' };
    const queued = await create('document-change', args);
    assert.equal(queued.status, 'queued');
    assert.equal(queued.execution_id, null);
    assert.equal(queued.owner, 'owner');
    assert.equal(queued.agent, 'primary');
    assert.equal(queued.input, args.task);

    // The browser acknowledged a turn, not a Task. Only its committed queued Task qualifies for observe.
    // Freeze just the test process's timeout for the non-answer; the worker and relay use real clocks.
    const held = model && scenario === 'timeout';
    if (held) t.mock.timers.enable({ apis: ['setTimeout'] });
    let started = false, settled = false;
    const verdict = model && observe({ id: queued.id, status: queued.status }, { caller: 'reader', input: queued.input }, {
      model: () => { started = true; return model(); },
    }).finally(() => { settled = true; });

    await writeFile(gate, 'release');
    const facts = await terminal(db, queued);
    if (model) {
      assert.ok(started);
      if (held) {
        assert.equal(settled, false, 'Pi finished while the observer was still waiting');
        t.mock.timers.tick(100);
        t.mock.timers.reset();
      }
      const result = await verdict;
      assert.equal(result.reason, scenario);
      assert.equal(result.outcome, scenario === 'choice' ? 'answered' : 'failed');
      assert.equal(result.value, scenario === 'choice' ? 'document' : 'abstain');
    }
    return facts;
  } finally {
    await stack.disposeAsync();
  }
}

for (const [scenario, model] of cases) {
  test(`shadow ${scenario} leaves acknowledged default worker execution unchanged`, { timeout: 90_000 }, async t => {
    const baseline = await run(t, scenario);
    assert.deepEqual(await run(t, scenario, model), baseline);
  });
}
