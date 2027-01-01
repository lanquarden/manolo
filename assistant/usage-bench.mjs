// Run before/after with the same disposable Durable-shaped history.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { usage } from './usage-proof/usage-server.ts';

const reader = new URL('./usage-proof/usage-scan.ts', import.meta.url);
const rows = [{ kind: 'pi.sessions.session', row: 's', parent: 'p' }];
function history(dir, n, now) {
  mkdirSync(join(dir, 'workers/s'), { recursive: true });
  const db = new DatabaseSync(join(dir, 'workers/s/store.sqlite'));
  try {
    db.exec(`CREATE TABLE "pi.harness.durable:entries" (id INTEGER PRIMARY KEY, conversation_id INTEGER, record TEXT, "record$v" INTEGER);
      CREATE TABLE "pi.harness.durable:tasks" (id INTEGER PRIMARY KEY, conversation_id INTEGER, kind TEXT, record TEXT, "record$v" INTEGER);
      BEGIN`);
    const task = db.prepare('INSERT INTO "pi.harness.durable:tasks" VALUES (?,1,?,?,1)');
    const entry = db.prepare('INSERT INTO "pi.harness.durable:entries" VALUES (?,1,?,1)');
    for (let i = 1; i <= n; i++) {
      const id = 2 * i;
      task.run(id - 1, 'pi.generation', JSON.stringify({ id: id - 1, kind: 'pi.generation', conversationId: 1 }));
      entry.run(id, JSON.stringify({ id, conversationId: 1, byTaskId: id - 1, kind: 'pi.assistant', model: [{
        role: 'assistant', timestamp: now, provider: 'local', model: 'small', responseId: String(i),
        stopReason: 'stop', usage: { input: 7, output: 2 }, content: ['x'.repeat(512)],
      }] }));
    }
    db.exec('COMMIT');
  } finally { db.close(); }
}

for (const n of [1000, 10000]) {
  const dir = mkdtempSync(join(tmpdir(), 'usage-bench-'));
  try {
    const now = Date.now(), elapsedMs = [], maxGapMs = [];
    history(dir, n, now);
    for (let i = 0; i < 8; i++) {
      const start = performance.now();
      let prev = start, max = 0;
      const beat = setInterval(() => {
        const t = performance.now();
        max = Math.max(max, t - prev);
        prev = t;
      }, 2);
      try {
        const snapshot = await usage(dir, 'owner', rows, now, undefined, undefined, reader);
        const elapsed = performance.now() - start;
        assert.equal(snapshot.rows[0].requests, n);
        assert.equal(snapshot.attemptCoverage.generations, n);
        await delay(5);
        if (i) {
          elapsedMs.push(Math.round(elapsed));
          maxGapMs.push(Math.round(max));
        }
      } finally { clearInterval(beat); }
    }
    console.log({ n, elapsedMs, maxGapMs });
  } finally { rmSync(dir, { recursive: true }); }
}
