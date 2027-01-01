// Fixture-only, single writer. Opening an existing file cannot establish an issuer.
import { closeSync, lstatSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { validateReport } from '../fresh-topic/reports.mjs';

const MAX = 16;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const check = ok => { if (!ok) throw Error('Report unavailable'); };
export function openLedger(path, home, { create = false } = {}) {
  if (create) closeSync(openSync(path, 'wx', 0o600));
  try { check(lstatSync(path).isFile()); } catch { check(false); }
  const db = new DatabaseSync(path);
  try {
    if (create) db.exec(`BEGIN;
      CREATE TABLE issuer(home TEXT PRIMARY KEY) STRICT;
      CREATE TABLE requests(ref TEXT PRIMARY KEY, actor TEXT NOT NULL, signIn TEXT NOT NULL,
        topic TEXT NOT NULL, expected TEXT NOT NULL, candidate TEXT, state TEXT NOT NULL,
        UNIQUE(actor,signIn,topic)) STRICT;
      COMMIT`);
    if (create) db.prepare('INSERT INTO issuer VALUES(?)').run(home);
    check(db.prepare('SELECT home FROM issuer').get()?.home === home);
  } catch (error) { db.close(); throw error; }
  const get = db.prepare('SELECT * FROM requests WHERE ref=?');
  const scope = actor => check(actor?.home === home && actor.person && actor.signIn);
  function owned(actor, ref) {
    scope(actor);
    check(typeof ref === 'string' && uuid.test(ref));
    const row = get.get(ref);
    check(row?.actor === actor.person && row.signIn === actor.signIn && row.state !== 'revoked');
    return row;
  }
  function verify(row) {
    const canonical = validateReport(JSON.parse(row.expected));
    const candidate = validateReport(JSON.parse(row.candidate));
    check(isDeepStrictEqual(canonical, candidate));
    return canonical;
  }
  return {
    close: () => db.close(),
    reserve(actor, topic) {
      scope(actor);
      check(['coverage', 'failures'].includes(topic));
      const existing = db.prepare('SELECT ref FROM requests WHERE actor=? AND signIn=? AND topic=?')
        .get(actor.person, actor.signIn, topic);
      // An uncertain or revoked request is deliberately never dispatched again.
      if (existing) return null;
      check(db.prepare('SELECT count(*) AS n FROM requests').get().n < MAX);
      const ref = randomUUID(), gaps = topic === 'coverage';
      const report = validateReport({ reportId: randomUUID(), scanned: 8, failures: gaps ? 0 : 1,
        gaps, status: gaps ? 'incomplete' : 'observed', evidence: gaps ? [] : [randomUUID()],
        nextAction: gaps ? 'review-coverage' : 'review-evidence' });
      db.prepare(`INSERT INTO requests VALUES(?,?,?,?,?,NULL,'pending')`)
        .run(ref, actor.person, actor.signIn, topic, JSON.stringify(report));
      return { ref, report };
    },
    acknowledge(actor, ref, copy) {
      const row = owned(actor, ref);
      const candidate = JSON.stringify(validateReport(copy));
      verify({ ...row, candidate });
      check(db.prepare(`UPDATE requests SET candidate=?,state='acknowledged' WHERE ref=? AND state='pending'`)
        .run(candidate, ref).changes === 1);
    },
    list(actor) {
      scope(actor);
      return db.prepare('SELECT ref,topic,state FROM requests WHERE actor=? AND signIn=? ORDER BY rowid')
        .all(actor.person, actor.signIn);
    },
    retrieve(actor, ref) {
      const row = owned(actor, ref);
      check(row.state === 'acknowledged' || row.state === 'retrieved');
      const report = verify(row);
      db.prepare(`UPDATE requests SET state='retrieved' WHERE ref=? AND state='acknowledged'`).run(ref);
      return report;
    },
    evidence(actor, ref, key) {
      const row = owned(actor, ref);
      check(row.state === 'retrieved' && verify(row).evidence.includes(key));
      return { kind: 'failure', label: 'Synthetic worker failure' };
    },
    revoke(actor, ref) {
      owned(actor, ref);
      db.prepare(`UPDATE requests SET state='revoked' WHERE ref=?`).run(ref);
    },
  };
}
