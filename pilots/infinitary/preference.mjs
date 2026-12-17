// One private, non-effectful date preference in a disposable #207 root.
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const dates = ['2030-01-05', '2030-01-12', '2030-01-19', '2030-01-26'];
const hex = /^[0-9a-f]{64}$/;
const fields = ['id', 'revision', 'choice'];
const rules = { schema: 'pilot207-preference-v1', transport: 'telegram', room: '-1001', home: 'family',
  scope: 'browser-date-preference-only', user: 'alice', agent: 'dm-a', question: 'PILOT207 weekends',
  dates, decision: 'first-valid-exact-choice; identical-replay-only; no-external-effects' };
const revisionFor = (id, choices) => createHash('sha256').update(JSON.stringify([rules, id, choices])).digest('hex');
const validChoices = choices => Array.isArray(choices) && choices.length > 0 && choices.length <= dates.length &&
  choices.every((date, i) => dates.includes(date) && (!i || dates.indexOf(choices[i - 1]) < dates.indexOf(date)));

function parse(body) {
  if (!body || ![Object.prototype, null].includes(Object.getPrototypeOf(body)) ||
      Reflect.ownKeys(body).length !== fields.length) return;
  const values = fields.map(field => Object.getOwnPropertyDescriptor(body, field)?.value);
  if (values.every(value => typeof value === 'string')) return Object.fromEntries(fields.map((field, i) => [field, values[i]]));
}

// The launcher supplies a private root, a real session verifier, and an abort signal for grant removal/teardown.
export function openPreference({ root, revoked = false, authenticate, signal }) {
  const stop = new AbortController();
  const lifecycle = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  const active = () => !revoked && !lifecycle.aborted;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(root, 'pilot207-preference.sqlite'));
  db.exec(`PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS pilot207_preference (
      slot INTEGER PRIMARY KEY CHECK (slot = 1), id TEXT NOT NULL, revision TEXT NOT NULL,
      choices TEXT NOT NULL, choice TEXT, actor TEXT, agent TEXT
    ) STRICT;`);
  const read = db.prepare('SELECT * FROM pilot207_preference WHERE slot = 1');
  const insert = db.prepare('INSERT INTO pilot207_preference (slot,id,revision,choices) VALUES (1,?,?,?) ON CONFLICT(slot) DO NOTHING');
  const record = db.prepare(`UPDATE pilot207_preference SET choice = ?, actor = ?, agent = ?
    WHERE slot = 1 AND id = ? AND revision = ? AND choices = ? AND choice IS NULL AND actor IS NULL AND agent IS NULL`);

  function snapshot() {
    const row = read.get();
    if (!row) return;
    const choices = JSON.parse(row.choices);
    if (!hex.test(row.id) || !validChoices(choices) || row.choices !== JSON.stringify(choices) ||
        row.revision !== revisionFor(row.id, choices) || (row.choice === null
          ? row.actor !== null || row.agent !== null
          : !choices.includes(row.choice) || row.actor !== rules.user || row.agent !== rules.agent)) return;
    return { ...row, choices };
  }

  function publish(id, choices) {
    const copy = Array.isArray(choices) ? [...choices] : undefined;
    if (!active() || typeof id !== 'string' || !hex.test(id) || !validChoices(copy)) throw new Error('Invalid preference offer');
    const revision = revisionFor(id, copy);
    insert.run(id, revision, JSON.stringify(copy));
    if (snapshot()?.revision !== revision) throw new Error('Conflicting preference offer');
    return revision;
  }

  async function session(browserOwner) {
    let abort;
    const stopped = new Promise(resolve => { abort = () => resolve(); });
    lifecycle.addEventListener('abort', abort, { once: true });
    try { return await Promise.race([stopped, authenticate(browserOwner)]); }
    finally { lifecycle.removeEventListener('abort', abort); }
  }

  async function decide(browserOwner, answering, body) {
    if (!active() || !['alice', 'bob'].includes(browserOwner)) return;
    try {
      const request = answering ? parse(body) : undefined;
      const before = snapshot();
      if (!before || !active() || (answering && (!request || request.id !== before.id ||
          request.revision !== before.revision || !before.choices.includes(request.choice)))) return;
      const identity = await session(browserOwner);
      const actor = identity?.user, agent = identity?.agent;
      const parsed = answering ? parse(body) : undefined;
      if (!active() || actor !== browserOwner || actor !== rules.user || agent !== rules.agent ||
          (answering && (!parsed || fields.some(field => parsed[field] !== request[field])))) return;
      const current = snapshot();
      if (!current || current.id !== before.id || current.revision !== before.revision) return;
      if (!answering) return { id: current.id, revision: current.revision, choices: current.choices };
      // Compare and set in SQLite so separate handles cannot replace the first receipt.
      if (record.run(request.choice, actor, agent, request.id, request.revision, JSON.stringify(current.choices)).changes === 1) return request;
      const existing = snapshot();
      if (fields.every(field => existing?.[field] === request[field])) return request;
    } catch { /* Missing or unusable evidence grants nothing. */ }
  }

  return {
    publish,
    offer: owner => decide(owner, false),
    answer: (owner, body) => decide(owner, true, body),
    close() { if (!stop.signal.aborted) { stop.abort(); db.close(); } },
  };
}
