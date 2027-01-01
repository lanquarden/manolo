import { isDeepStrictEqual, types } from 'node:util';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const check = ok => assert.ok(ok, 'invalid synthetic report');
export function validateReport(value) {
  check(value && !types.isProxy(value) && Object.getPrototypeOf(value) === Object.prototype);
  check(Reflect.ownKeys(value).length === 7);
  check(Object.values(Object.getOwnPropertyDescriptors(value)).every(d => 'value' in d));
  check(Object.keys(value).sort().join() === 'evidence,failures,gaps,nextAction,reportId,scanned,status');
  const { reportId, status, scanned, failures, gaps, evidence, nextAction } = value;
  check(typeof reportId === 'string' && uuid.test(reportId));
  check([scanned, failures].every(n => Number.isSafeInteger(n) && n >= 0) && failures <= scanned);
  check(typeof gaps === 'boolean' && status === (gaps ? 'incomplete' : 'observed'));
  check(nextAction === (gaps ? 'review-coverage' : failures ? 'review-evidence' : 'no-action'));
  check(!types.isProxy(evidence) && Array.isArray(evidence) && Object.getPrototypeOf(evidence) === Array.prototype);
  check(evidence.length === failures && failures <= 32 && Reflect.ownKeys(evidence).length === failures + 1);
  const ids = [];
  for (let i = 0; i < failures; i++) {
    const d = Object.getOwnPropertyDescriptor(evidence, i);
    check(d?.enumerable && typeof d.value === 'string' && uuid.test(d.value));
    ids.push(d.value);
  }
  check(new Set(ids).size === failures);
  return Object.freeze({ reportId, status, scanned, failures, gaps, evidence: Object.freeze(ids), nextAction });
}

const digest = task => createHash('sha256').update(task).digest('hex');
function inputOf(entries, row) {
  const matches = entries.filter(e => {
    if (e.kind !== 'pi.harness.input' || !isDeepStrictEqual(e.data?.author,
      { kind: 'conversation', conversation: '1', name: 'main', main: true })) return false;
    const [message] = e.model;
    if (e.model.length !== 1 || message.role !== 'user' || message.content.length !== 2) return false;
    const [sender, body] = message.content;
    return sender.type === 'text' && sender.text === '<sender kind="conversation" conversation="1" name="main"/>' &&
      body.type === 'text' && typeof body.text === 'string' && body.text.isWellFormed() && digest(body.text) === row.digest;
  });
  check(matches.length === 1 && (row.input === null || matches[0].id === row.input));
  return matches[0].id;
}

// Private synthetic index. authorize is supplied by the fixture, never by a request.
export function openReports(path, authorize) {
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE IF NOT EXISTS reports(
    ref TEXT PRIMARY KEY, session TEXT, topic TEXT, digest TEXT, conversation TEXT, input INTEGER,
    entry INTEGER, reportId TEXT UNIQUE, report TEXT,
    UNIQUE(session,topic), UNIQUE(session,conversation,input), UNIQUE(session,conversation,entry)) STRICT`);
  function allowed(actor, session) {
    try {
      const proof = authorize(actor, session);
      if (types.isPromise(proof)) Promise.prototype.then.call(proof, undefined, () => {});
      return proof === true;
    } catch { return false; }
  }
  function lookup(actor, ref) {
    const row = db.prepare('SELECT * FROM reports WHERE ref=?').get(ref);
    if (!row || !allowed(actor, row.session)) throw Error('unavailable');
    return row;
  }
  return {
    pending(actor, session) {
      if (!allowed(actor, session)) throw Error('unavailable');
      return db.prepare('SELECT ref FROM reports WHERE session=? AND report IS NULL').all(session).map(r => r.ref);
    },
    verify(actor, copy) {
      try {
        const candidate = validateReport(copy);
        const row = db.prepare('SELECT * FROM reports WHERE reportId=?').get(candidate.reportId);
        if (!row || !allowed(actor, row.session)) return null;
        const canonical = validateReport(JSON.parse(row.report));
        return isDeepStrictEqual(candidate, canonical) ? canonical : null;
      } catch { return null; }
    },
    reserve(actor, session, topic, task) {
      if (!allowed(actor, session)) throw Error('unavailable');
      check(typeof task === 'string' && task.isWellFormed() && typeof topic === 'string' && topic.length > 0);
      const lines = task.split('\n');
      check(lines.filter(line => line === topic).length === 1);
      const markers = task.match(/TOPIC_\w+_END/g) ?? [];
      if (markers.length) check(markers.length === 1 && markers[0] === topic);
      const ref = randomUUID();
      db.prepare('INSERT INTO reports(ref,session,topic,digest) VALUES(?,?,?,?)').run(ref, session, topic, digest(task));
      return ref;
    },
    async bind(actor, ref, conversation, harness) {
      const row = lookup(actor, ref);
      check(row.session === harness.session && row.conversation === null);
      check(typeof conversation === 'string' || typeof conversation === 'number');
      check(Number.isSafeInteger(Number(conversation)) && Number(conversation) > 1 && String(Number(conversation)) === String(conversation));
      const input = inputOf(await history(harness, conversation), row);
      lookup(actor, ref);
      check(db.prepare('UPDATE reports SET conversation=?,input=? WHERE ref=? AND conversation IS NULL')
        .run(String(conversation), input, ref).changes === 1);
    },
    // Read back native entries from the trusted harness, not a worker-supplied payload.
    async reconcile(actor, ref, harness) {
      const row = lookup(actor, ref);
      check(row.session === harness.session && row.conversation);
      const entries = await history(harness, row.conversation);
      const input = inputOf(entries, row);
      const later = entries.filter(e => e.id > input);
      const result = later.find(e => e.kind === 'pi.assistant' || e.kind === 'pi.harness.input');
      check(result?.kind === 'pi.assistant' && result.model.length === 1 &&
        result.model[0].role === 'assistant' && result.model[0].stopReason === 'stop');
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
      return [inputOf(entries, row)];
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
  check(page.items.every(e => Number.isSafeInteger(e.id) && e.id > 0));
  check(new Set(page.items.map(e => e.id)).size === page.items.length);
  check(page.items.length < 100 && page.items.every(e => e.conversationId === Number(conversation)));
  return page.items.sort((a, b) => a.id - b.id);
}
