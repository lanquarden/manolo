import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createTaskLedgerHarness } from '../fixtures/task-ledger-harness.mjs';

const script = fileURLToPath(new URL('../scripts/legacy-drain.mjs', import.meta.url));

function probe(h, change, expected) {
  const path = join(h.dir, 'private-' + readdirSync(h.dir).length);
  h.store.db.prepare('VACUUM INTO ?').run(path);
  const db = new DatabaseSync(path);
  try { if (change) db.exec(change); } finally { db.close(); }
  const bytes = readFileSync(path);
  const { status, stdout, stderr } = spawnSync(process.execPath, [script, '--plan-cutover', path], { encoding: 'utf8' });
  assert.equal(stderr, '');
  assert.equal(status, expected, stdout);
  assert.deepEqual(JSON.parse(stdout), {
    scope: 'plan-cutover', status: ['no-plan-history', 'blocked', 'unavailable'][expected], authorizesDeletion: false,
  });
  assert.deepEqual(readFileSync(path), bytes);
}

test('plan cutover checks only absence of plan history, not general legacy drainage', async t => {
  const h = await createTaskLedgerHarness(t);
  probe(h, '', 0);
  h.createTask({ key: 'private' });
  probe(h, '', 1);
  // No plan grant or work has ever been filed, but the worker has terminal history.
  const row = h.store.db.prepare('SELECT id,scope FROM task_ledger').get();
  h.store.cancel(row.scope, row.id, h.clock.now);
  probe(h, '', 0);
  for (const sql of [
    "INSERT INTO task_plans VALUES('p','s','o','a','t','b','c','i','h','n','n')",
    "INSERT INTO task_plan_offers(offer_id,scope,owner,agent,authority_owner,authority_agent,parent_session_id,origin_turn_id,declaration_json,digest,created_at) VALUES('o','s','o','a','o','a','c','t','{}','d','n')",
    "INSERT INTO shared_plan_links VALUES('i','42','orphan')",
    "INSERT INTO task_plan_steps(plan_id,step_key,step_order,task_id,blueprint,needs_json,inputs_json,requires_json,gate_state) VALUES('p','step',1,'task','b','[]','{}','{}','terminal')",
    "UPDATE task_ledger SET abort_pending=1",
    "INSERT INTO task_notice_claims(seq,turn,created_at,before_admission) VALUES(1,'private','now',1)",
  ]) probe(h, sql, 1);
  for (const sql of [
    'DROP TABLE task_plan_decisions',
    'DROP TABLE task_plan_steps; CREATE VIEW task_plan_steps AS SELECT * FROM task_ledger WHERE 0',
    'DROP TABLE shared_plan_filings',
    'DROP INDEX task_plans_origin; ALTER TABLE task_plans DROP COLUMN origin_turn_id',
  ]) probe(h, sql, 2);
});
