import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { usageAttribution } from './usage-proof/usage-attribution.ts';

// Scalar subset of the managed v1 tasks and Durable worker records. No board
// table: mutable agent names, current sector and settings cannot be evidence.
const tasks = '"manolo.kurowire.store:manolo.kurowire.tasks"';
const places = '"pi.things.store:pi.things.workspaces"';
const entries = '"pi.harness.durable:entries"';
const submissions = '"pi.harness.durable:submissions"';
const scope = { grids: new Map([['g', 'p']]), sessions: new Set(['lead', 'builder']) };
const assignment = 'inputs:agent:lead:kurowire:abc12345';
const returned = 'inputs:agent:builder:kurowire:back:abc12345';
const pluginReturn = 'inputs:plugin:manolo.kurowire:kurowire:back:abc12345';
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'attribution-'));
  mkdirSync(join(dir, 'server'));
  const server = new DatabaseSync(join(dir, 'server', 'store.sqlite'));
  const db = new DatabaseSync(':memory:');
  t.after(() => {
    db.close();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  server.exec(`CREATE TABLE ${tasks}(id TEXT PRIMARY KEY, grid TEXT, live INTEGER, delivered INTEGER, task TEXT, "task$v" INTEGER);
    CREATE TABLE ${places}(workspace TEXT PRIMARY KEY, kind TEXT, parent TEXT, private INTEGER, archived INTEGER);
    INSERT INTO ${places} VALUES ('lead','pi.sessions.session','p',1,0), ('builder','pi.sessions.session','p',1,0)`);
  server.prepare(`INSERT INTO ${tasks} VALUES ('abc12345','g',0,1,?,1)`).run(
    JSON.stringify({
      id: 'abc12345',
      from: 'lead',
      to: 'builder',
      state: 'done',
      batch: null,
      title: 'PRIVATE',
      result: 'SECRET',
    }),
  );
  db.exec(`CREATE TABLE ${entries}(id INTEGER PRIMARY KEY,conversation_id INTEGER,record TEXT,"record$v" INTEGER);
    CREATE TABLE ${submissions}(id INTEGER PRIMARY KEY,conversation_id INTEGER,request_id TEXT,status TEXT,record TEXT,"record$v" INTEGER)`);
  function receipt(requestId, author) {
    const put = (id, kind, role, data) =>
      db.prepare(`INSERT INTO ${entries} VALUES (?,1,?,1)`).run(
        id,
        JSON.stringify({
          id,
          conversationId: 1,
          kind,
          data,
          model: [{ role, content: 'PRIVATE', stopReason: 'stop' }],
        }),
      );
    put(7, 'pi.harness.input', 'user', { author: { ...author, name: 'PRIVATE' } });
    put(10, 'pi.assistant', 'assistant');
    put(11, 'pi.assistant', 'assistant');
    db.prepare(`INSERT INTO ${submissions} VALUES (8,1,?,'done',?,1)`).run(
      requestId,
      JSON.stringify({
        id: 8,
        conversationId: 1,
        requestId,
        type: 'input',
        status: 'done',
        entry: 7,
        answer: 11,
      }),
    );
  }
  return {
    dir,
    server,
    db,
    receipt,
    read: (session = 'builder') => usageAttribution(dir, scope)(db, session, 'p', 11),
  };
}

test('retained native task: terminal assignment answer only, no current membership or realized outcome', (t) => {
  const { dir, db, receipt } = fixture(t);
  receipt(assignment, { kind: 'agent', session: 'lead' });
  const scan = usageAttribution(dir, scope);
  const rows = [...db.prepare(`SELECT id FROM ${entries} ORDER BY id`).iterate()].map(({ id }) =>
    scan(db, 'builder', 'p', id),
  );
  assert.deepEqual(rows, [
    {},
    {},
    {
      grid: 'Kurowire:grid:g',
      agent: 'Kurowire:agent:builder',
      task: 'Kurowire:task:abc12345',
      trigger: 'Kurowire assignment',
      activity: 'Task answer',
      deliverable: 'Task receipt',
    },
  ]);
  assert.deepEqual(scan(db, 'lead', 'p', 11), {});
  assert.deepEqual(scan(db, 'builder', 'other', 11), {});
});

for (const [request, author] of [
  [returned, { kind: 'agent', session: 'builder' }],
  [pluginReturn, { kind: 'plugin', plugin: 'manolo.kurowire' }],
]) {
  test(`exact ${author.kind} return needs an unbatched delivered task and matching author`, (t) => {
    const { server, receipt, read } = fixture(t);
    receipt(request, author);
    assert.deepEqual(read('lead'), {
      grid: 'Kurowire:grid:g',
      agent: 'Kurowire:agent:lead',
      task: 'Kurowire:task:abc12345',
      trigger: 'Kurowire return',
      activity: 'Return received',
      deliverable: 'Task receipt',
    });
    server.exec(`UPDATE ${tasks} SET delivered=0`);
    assert.deepEqual(read('lead'), {});
    server.exec(`UPDATE ${tasks} SET delivered=1, task=json_set(task,'$.batch','batch-1')`);
    assert.deepEqual(read('lead'), {});
  });
}

test('authorization requires a scoped grid and both live private sessions in its project', (t) => {
  const { dir, db, server, receipt, read } = fixture(t);
  receipt(assignment, { kind: 'agent', session: 'lead' });
  for (const grant of [
    undefined,
    { ...scope, grids: new Map() },
    { ...scope, grids: new Map([['other', 'p']]) },
    { ...scope, sessions: new Set(['builder']) },
    { ...scope, sessions: new Set(['lead']) },
  ]) {
    assert.deepEqual(usageAttribution(dir, grant)(db, 'builder', 'p', 11), {});
  }
  for (const who of ['builder', 'lead'])
    for (const change of ["parent='elsewhere'", 'private=0', 'archived=1', "kind='pi.coding.project'"]) {
      server.exec(`UPDATE ${places} SET ${change} WHERE workspace='${who}'`);
      assert.deepEqual(read(), {});
      server.exec(`UPDATE ${places} SET parent='p',private=1,archived=0,kind='pi.sessions.session'`);
    }
  for (const change of [
    "task=json_set(task,'$.state','failed')",
    "task=json_set(task,'$.id','other')",
    '"task$v"=2',
    "grid='other'",
  ]) {
    const saved = server.prepare(`SELECT * FROM ${tasks}`).get();
    server.exec(`UPDATE ${tasks} SET ${change}`);
    assert.deepEqual(read(), {});
    server.prepare(`UPDATE ${tasks} SET task=?, grid='g', "task$v"=1`).run(saved.task);
  }
  server.exec(`DELETE FROM ${tasks}`);
  assert.deepEqual(read(), {});
});

test('no joins on shared answers, repeated requests across forks, steering, impostors, or stale evidence', (t) => {
  const { db, receipt, read } = fixture(t);
  receipt(assignment, { kind: 'agent', session: 'lead' });
  for (const change of [
    `INSERT INTO ${submissions} VALUES(9,1,'other','done','{"answer":11,"type":"continue"}',1)`,
    `INSERT INTO ${submissions} VALUES(9,1,'other','done','{"entry":7,"answer":21}',1)`,
    `INSERT INTO ${submissions} VALUES(9,2,'${assignment}','done','{"answer":21}',1)`,
    `UPDATE ${entries} SET record=json_set(record,'$.model[0].role','user') WHERE id=10`,
    `UPDATE ${entries} SET record=json_set(record,'$.data.author.session','someone') WHERE id=7`,
    `UPDATE ${entries} SET record=json_set(record,'$.model[0].stopReason','error') WHERE id=11`,
    `UPDATE ${entries} SET conversation_id=2 WHERE id=7`,
    `UPDATE ${submissions} SET request_id='other'`,
    `UPDATE ${submissions} SET status='unanswered'`,
    `UPDATE ${submissions} SET record='malformed'`,
    `DROP TABLE ${submissions}`,
  ]) {
    db.exec(`SAVEPOINT s; ${change}`);
    assert.deepEqual(read(), {}, change);
    db.exec('ROLLBACK TO s; RELEASE s');
  }
});

test('bounded scans withhold the entire dimension instead of silently selecting the first match', (t) => {
  const { db, server, receipt, read } = fixture(t);
  receipt(assignment, { kind: 'agent', session: 'lead' });
  db.exec(`SAVEPOINT s; WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<20000)
    INSERT INTO ${submissions} SELECT 20+i,1,'','done','{}',1 FROM n`);
  assert.deepEqual(read(), {});
  db.exec('ROLLBACK TO s; RELEASE s');
  server.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<10000)
    INSERT INTO ${tasks} SELECT 'key'||i,'g',0,1,json_set(task,'$.id','key'||i),1 FROM n CROSS JOIN ${tasks} WHERE id='abc12345'`);
  assert.deepEqual(read(), {});
});

test('no fallback to missing or symlinked server store', (t) => {
  const { dir, db, receipt } = fixture(t);
  receipt(assignment, { kind: 'agent', session: 'lead' });
  const other = join(dir, 'other');
  mkdirSync(other);
  assert.deepEqual(usageAttribution(other, scope)(db, 'builder', 'p', 11), {});
  symlinkSync(join(dir, 'server'), join(other, 'server'));
  assert.deepEqual(usageAttribution(other, scope)(db, 'builder', 'p', 11), {});
});

test('agent and fallback returns for one task are ambiguous, not two deliverables', (t) => {
  const { dir, db, receipt } = fixture(t);
  receipt(returned, { kind: 'agent', session: 'builder' });
  db.exec(`INSERT INTO ${entries} SELECT id+10,1,json_set(record,'$.id',id+10,
    '$.data.author',json('{"kind":"plugin","plugin":"manolo.kurowire"}')),1 FROM ${entries};
    INSERT INTO ${submissions} SELECT 18,1,'${pluginReturn}','done',
    json_set(record,'$.requestId','${pluginReturn}','$.id',18,'$.entry',17,'$.answer',21),1 FROM ${submissions}`);
  const scan = usageAttribution(dir, scope);
  for (const id of [11, 21]) assert.deepEqual(scan(db, 'lead', 'p', id), {});
});
