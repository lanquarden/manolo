import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { attemptEvidence } from './usage-proof/usage-attempts.ts';

const entries = '"pi.harness.durable:entries"';
const tasks = '"pi.harness.durable:tasks"';
function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE ${entries}(id INTEGER PRIMARY KEY, conversation_id INTEGER, record TEXT, "record$v" INTEGER);
    CREATE TABLE ${tasks}(id INTEGER PRIMARY KEY, conversation_id INTEGER, kind TEXT, record TEXT, "record$v" INTEGER)`);
  function task(id, conversationId = 1, kind = 'pi.generation', overrides = {}) {
    db.prepare(`INSERT INTO ${tasks} VALUES(?,?,?,?,1)`).run(id, conversationId, kind,
      JSON.stringify({ id, conversationId, kind, ...overrides }));
  }
  function entry(id, byTaskId, message = {}, overrides = {}) {
    db.prepare(`INSERT INTO ${entries} VALUES(?,?,?,1)`).run(id, 1, JSON.stringify({ id, conversationId: 1,
      kind: 'pi.assistant', byTaskId, model: [{ role: 'assistant', timestamp: 100, stopReason: 'stop',
        provider: 'synthetic', content: ['not returned'], ...message }], ...overrides }));
  }
  return { db, task, entry };
}

test('first recorded attempt can precede the window; response replays do not create attempts', t => {
  const { db, task, entry } = fixture(t);
  task(2);
  task(3);
  entry(4, 2, { timestamp: 99, stopReason: 'error', responseId: 'old' });
  entry(5, 2, { responseId: 'old' });
  entry(6, 2, { stopReason: 'aborted' });
  entry(7, 2, { timestamp: 110, responseId: 'answer' });
  entry(8, 2, { timestamp: 110, responseId: 'answer' });
  entry(9, 3, { provider: 'other', responseId: 'answer', stopReason: 'toolUse' });
  entry(10, 3, { timestamp: 111 });
  db.exec('PRAGMA query_only=ON');
  assert.deepEqual(attemptEvidence(db, 100, 110), { attempts: 3, generations: 2, repeatedAttempts: 2, unlinkedAttempts: 0 });
});

test('only matching generation records link; never infer repeats from unlinked entries', t => {
  const { db, task, entry } = fixture(t);
  task(2, 9);
  task(3, 1, 'pi.tool');
  task(4, 1, 'pi.generation', { conversationId: 2 });
  task(5, 1, 'pi.generation', { id: 2 });
  task(6);
  [2, 3, 4, 5, '6', undefined, 77].forEach((key, i) => entry(10 + i, key));
  entry(20, 6, {}, { conversationId: 2 });
  entry(21, 6, {}, { id: 8 });
  entry(22, 6, {}, { kind: 'pi.compaction' });
  entry(23, 6, {}, { kind: 'pi.tool' });
  entry(24, 6, { role: 'toolResult' });
  entry(25, 6, { stopReason: undefined });
  entry(26, 6, {}, { kind: 'pi.snapshot' });
  assert.deepEqual(attemptEvidence(db, 100, 100), { attempts: 7, generations: 0, repeatedAttempts: 0, unlinkedAttempts: 7 });
});

test('unsupported, corrupt or over-budget evidence is unavailable, not zero', t => {
  const { db, task } = fixture(t);
  task(2);
  db.exec(`UPDATE ${tasks} SET "record$v"=2`);
  assert.equal(attemptEvidence(db, 1, 100), undefined);
  db.exec(`UPDATE ${tasks} SET "record$v"=1;
    INSERT INTO ${entries} WITH RECURSIVE n(i) AS (VALUES(3) UNION ALL SELECT i+1 FROM n WHERE i<50003)
    SELECT i,1,'{}',1 FROM n`);
  assert.equal(attemptEvidence(db, 1, 100), undefined);
  db.exec(`DELETE FROM ${entries}; UPDATE ${tasks} SET record='{'`);
  assert.equal(attemptEvidence(db, 1, 100), undefined);
  db.exec(`DROP TABLE ${tasks}`);
  assert.equal(attemptEvidence(db, 1, 100), undefined);
});
