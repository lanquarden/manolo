import { isDeepStrictEqual } from 'node:util';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const check = ok => assert.ok(ok, 'invalid synthetic report');
export function validateReport(value) {
  check(value && Object.getPrototypeOf(value) === Object.prototype);
  check(Reflect.ownKeys(value).length === 7);
  check(Object.values(Object.getOwnPropertyDescriptors(value)).every(d => 'value' in d));
  check(Object.keys(value).sort().join() === 'evidence,failures,gaps,nextAction,reportId,scanned,status');
  const { reportId, status, scanned, failures, gaps, evidence, nextAction } = value;
  check(typeof reportId === 'string' && uuid.test(reportId));
  check([scanned, failures].every(n => Number.isSafeInteger(n) && n >= 0) && failures <= scanned);
  check(typeof gaps === 'boolean' && ['observed', 'incomplete'].includes(status));
  check(!gaps || status === 'incomplete');
  check(['review-evidence', 'review-coverage', 'no-action'].includes(nextAction));
  check(Array.isArray(evidence) && evidence.length <= 32);
  check(Reflect.ownKeys(evidence).length === evidence.length + 1);
  for (const id of evidence) check(typeof id === 'string' && uuid.test(id));
  return Object.freeze({ reportId, status, scanned, failures, gaps, evidence: Object.freeze([...evidence]), nextAction });
}

// Private synthetic index. authorize is supplied by the fixture, never by a request.
export function openReports(path, authorize) {
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE IF NOT EXISTS reports(ref TEXT PRIMARY KEY, session TEXT, topic TEXT, conversation TEXT, entry INTEGER, reportId TEXT UNIQUE, report TEXT, UNIQUE(session,topic), UNIQUE(session,conversation,entry)) STRICT');
  function lookup(actor, ref) {
    const row = db.prepare('SELECT * FROM reports WHERE ref=?').get(ref);
    if (!row || !authorize(actor, row.session)) throw Error('unavailable');
    return row;
  }
  return {
    pending(actor, session) {
      if (!authorize(actor, session)) throw Error('unavailable');
      return db.prepare('SELECT ref FROM reports WHERE session=? AND report IS NULL').all(session).map(r => r.ref);
    },
    verify(actor, copy) {
      try {
        const candidate = validateReport(copy);
        const row = db.prepare('SELECT * FROM reports WHERE reportId=?').get(candidate.reportId);
        if (!row || !authorize(actor, row.session)) return null;
        const canonical = validateReport(JSON.parse(row.report));
        return isDeepStrictEqual(candidate, canonical) ? canonical : null;
      } catch { return null; }
    },
    reserve(actor, session, topic) {
      if (!authorize(actor, session)) throw Error('unavailable');
      const ref = randomUUID();
      db.prepare('INSERT INTO reports(ref,session,topic) VALUES(?,?,?)').run(ref, session, topic);
      return ref;
    },
    bind(actor, ref, conversation) {
      lookup(actor, ref);
      check(Number.isSafeInteger(Number(conversation)) && Number(conversation) > 1);
      check(db.prepare('UPDATE reports SET conversation=? WHERE ref=? AND conversation IS NULL').run(String(conversation), ref).changes === 1);
    },
    // Read back native entries from the trusted harness, not a worker-supplied payload.
    async reconcile(actor, ref, harness) {
      const row = lookup(actor, ref);
      check(row.session === harness.session && row.conversation);
      const entries = await history(harness, row.conversation);
      const inputs = entries.filter(e => e.kind === 'pi.harness.input' && e.data?.author?.conversation === '1' &&
        e.model[0].content.some(part => part.text?.split('\n').includes(row.topic)));
      check(inputs.length === 1);
      const later = entries.filter(e => e.id > inputs[0].id);
      const result = later.find(e => e.kind === 'pi.assistant' || e.kind === 'pi.harness.input');
      check(result?.kind === 'pi.assistant' && result.model[0].stopReason === 'stop');
      const content = result.model[0].content;
      check(content.length === 1 && content[0].type === 'text');
      const report = validateReport(JSON.parse(content[0].text));
      const json = JSON.stringify(report);
      lookup(actor, ref);
      const changed = db.prepare('UPDATE reports SET reportId=?,report=?,entry=? WHERE ref=? AND entry IS NULL').run(report.reportId, json, result.id, ref);
      if (!changed.changes) {
        const existing = lookup(actor, ref);
        check(existing.entry === result.id && existing.report === json);
      }
    },
    async search(actor, ref, harness) {
      const row = lookup(actor, ref);
      check(row.session === harness.session && row.conversation);
      const entries = await history(harness, row.conversation);
      lookup(actor, ref);
      return entries.filter(e => e.kind === 'pi.harness.input' &&
        e.model[0].content.some(part => part.text?.split('\n').includes(row.topic))).map(e => e.id);
    },
    read(actor, ref) {
      const row = lookup(actor, ref);
      return row.report === null ? null : validateReport(JSON.parse(row.report));
    },
    close() { if (db.isOpen) db.close(); },
  };
}

async function history(h, conversation) {
  const { BACKGROUND_CONTEXT: ctx } = await import('@earendil-works/pi-roam/v1');
  const c = await (await h.harness(ctx)).durable.conversation(Number(conversation), ctx);
  const page = await c.entries({}, 100, undefined, ctx);
  check(page.items.length < 100 && page.items.every(e => e.conversationId === Number(conversation)));
  return page.items.sort((a, b) => a.id - b.id);
}
