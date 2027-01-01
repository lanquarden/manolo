import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { syntheticInspection } from './shared-inspection.mjs';

const operator = Object.freeze({ id: 'synthetic' });
const proof = (who, agent) => who === operator && agent === 'Family';
const list = { operation: 'list', agent: 'Family' };
const group = { channel: 'room', conversation: 1, session: 7 };
const detail = { ...group, operation: 'detail', agent: 'Family' };

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'shared-inspection-'));
  const file = join(dir, 'fixture.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const writer = new DatabaseSync(file);
  try {
    writer.exec(`CREATE TABLE fixture_events (
      sequence INTEGER PRIMARY KEY, agent TEXT NOT NULL, channel TEXT NOT NULL,
      conversation INTEGER NOT NULL, session INTEGER NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL
    ) STRICT`);
    const put = writer.prepare('INSERT INTO fixture_events VALUES (?, ?, ?, ?, ?, ?, ?)');
    const payload = JSON.stringify({ text: 'synthetic-private', nested: { credentials: 'synthetic-private' },
      tool: 'synthetic-private', result: 'synthetic-private', authority: true });
    for (const [sequence, kind] of ['message', 'admission', 'tool_call', 'tool_result', 'task', 'reply'].entries())
      put.run(sequence, 'Family', 'room', 1, 7, kind, payload);
    put.run(6, 'Voice', 'room', 1, 7, 'reply', payload);
    put.run(7, 'Family', 'call', 1, 7, 'tool_call', payload);
    put.run(8, 'Family', 'room', 2, 8, 'message', payload);
    put.run(9, 'Voice', 'call', 3, 9, 'synthetic-private', payload);
  } finally { writer.close(); }
  const db = new DatabaseSync(file, { readOnly: true });
  t.after(() => db.close());
  return db;
}

test('closed projection from reopened durable rows isolates repeated IDs and omits every payload', t => {
  const read = syntheticInspection(fixture(t), proof);
  assert.deepEqual(read(operator, list), [ { ...group, channel: 'call' }, group, { ...group, conversation: 2, session: 8 } ]);
  assert.deepEqual(read(operator, detail), ['Message received', 'Admission recorded', 'Tool requested',
    'Tool returned', 'Task event recorded', 'Reply sent']);
  assert.deepEqual(read(operator, { ...detail, channel: 'call' }), ['Tool requested']);
  for (const change of [{ conversation: 2 }, { session: 8 }, { channel: 'call', conversation: 2, session: 8 },
    { channel: 'room OR 1' }, { session: '7' }, { conversation: 0 }, { agent: 'Voice' }])
    assert.equal(read(operator, { ...detail, ...change }), null);
  const voice = syntheticInspection(fixture(t), (who, agent) => who === operator && agent === 'Voice');
  assert.deepEqual(voice(operator, { ...detail, agent: 'Voice' }), ['Reply sent']);
  assert.equal(voice(operator, { ...detail, agent: 'Voice', channel: 'call', conversation: 3, session: 9 }), null);
});

test('no default, ambient or caller-supplied inspection authority; failures disclose nothing', t => {
  const db = fixture(t);
  for (const request of [list, detail]) {
    for (const decision of [undefined, () => 'yes', async () => true, () => { throw Error('synthetic-private'); }])
      assert.equal(syntheticInspection(db, decision)(operator, request), null);
    const read = syntheticInspection(db, proof);
    for (const who of [null, { ...operator }, { owner: true, board: true, admin: true }])
      assert.equal(read(who, request), null);
    for (const change of [{ principal: operator }, { grant: true }, { agent: 'Voice' }, { agent: 'personal' }])
      assert.equal(read(operator, { ...request, ...change }), null);
  }
});

test('revocation after discovery, after detail and before disclosure defeats stale reads', t => {
  const db = fixture(t);
  for (const request of [list, detail]) {
    let active = true;
    const read = syntheticInspection(db, (who, agent) => active && proof(who, agent));
    assert.ok(read(operator, request));
    active = false;
    assert.equal(read(operator, list), null);
    assert.equal(read(operator, detail), null);
    let checks = 0;
    assert.equal(syntheticInspection(db, () => ++checks === 1)(operator, request), null);
    assert.equal(checks, 2);
  }
});

test('only list and detail; neither mutable results nor attempted actions affect durable rows', t => {
  const db = fixture(t);
  const read = syntheticInspection(db, proof);
  for (const operation of ['submit', 'inbox', 'desktop', 'configure', 'approve', 'grant', 'delete', 'execute'])
    assert.equal(read(operator, { ...list, operation }), null);
  assert.equal(read(operator, { ...detail, submit: 'anything' }), null);
  read(operator, list)[0].session = 999;
  read(operator, detail).pop();
  assert.equal(read(operator, list)[0].session, 7);
  assert.equal(read(operator, detail).length, 6);
  assert.throws(() => db.exec('DELETE FROM fixture_events'), /readonly/);
});

test('async proofs deny immediately and never leave unhandled rejections at either check', async t => {
  const db = fixture(t);
  for (const request of [list, detail]) {
    for (const failAt of [1, 2]) {
      let checks = 0;
      const read = syntheticInspection(db, () => ++checks === failAt
        ? Promise.reject(new Error('synthetic failure')) : true);
      assert.equal(read(operator, request), null);
      assert.equal(checks, failAt);
    }
  }
  // Give Node a turn to surface any unhandled rejection to the test runner.
  await new Promise(resolve => setImmediate(resolve));
});
