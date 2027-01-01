// Server-only initiative receipts and owner projection for the #299/#300 slice.
//
// This is intentionally a small durable index, not a transcript. Native Roam
// sessions, conversations and Durable submissions remain authoritative; this
// module stores only opaque correlation references, state transitions and
// typed codes. Every proof callback is trusted server code, every input is
// snapshotted and frozen before the first await, and every irreversible write
// rechecks authorization after async proof collection.
//
// Assurance boundary: opening missing storage creates the schema; rollback
// detection, durable continuity across lost storage and operational recovery
// are outside this fixture. Native-channel sealing, Kurowire delegation and
// fixed observation-tool proof remain integration responsibilities.
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const OPAQUE = /^[a-zA-Z0-9_-]{1,128}$/;
const ID = /^[\x21-\x7e]{1,256}$/;
const TASK_REQUEST = /^manolo:grid:([^:]+):([a-f0-9]{64})$/;
const OUTCOMES = new Set(['vpn.ok', 'vpn.down', 'vpn.unknown']);
const PHASES = new Set(['ack', 'result']);
const STATES = new Set(['sent', 'uncertain']);
const WORK = 'vpn.read';
const MAX_LIST = 64;

// Canonical key order for frozen snapshots and returned internal copies.
const REF_FIELDS = ['home', 'binding', 'generation', 'audience', 'thread', 'event', 'initiative'];
const ORIGIN_FIELDS = ['home', 'binding', 'generation', 'audience', 'thread', 'event'];
const NATIVE_FIELDS = ['session', 'conversation', 'requestId', 'entry', 'answer'];
const TASK_FIELDS = ['grid', 'request', 'session', 'conversation', 'generation'];
const EVIDENCE_FIELDS = NATIVE_FIELDS;
const sorted = fields => [...fields].sort().join(',');

const plain = value =>
  value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
export const opaque = value => typeof value === 'string' && OPAQUE.test(value);
const id = value => typeof value === 'string' && ID.test(value);
const safeEntry = value => Number.isSafeInteger(value) && value >= 0;
const safeAnswer = value => Number.isSafeInteger(value) && value >= 0;

// Validate and copy one exact plain object into a frozen canonical snapshot.
// Property values are read once; callers can mutate their originals during an
// await without changing what is authorized, verified or persisted.
function snapshot(value, fields, check) {
  if (!plain(value) || Object.keys(value).sort().join(',') !== sorted(fields)) return null;
  const copy = {};
  for (const field of fields) {
    const read = value[field];
    if (!check[field](read)) return null;
    copy[field] = read;
  }
  return Object.freeze(copy);
}
const allOpaque = fields => Object.fromEntries(fields.map(field => [field, opaque]));
const snapshotRefs = value =>
  snapshot(value, REF_FIELDS, allOpaque(REF_FIELDS));
const snapshotOrigin = value =>
  snapshot(value, ORIGIN_FIELDS, allOpaque(ORIGIN_FIELDS));
const snapshotEntryAnswer = value => {
  const record = snapshot(value, NATIVE_FIELDS, {
    session: id,
    conversation: id,
    requestId: id,
    entry: safeEntry,
    answer: safeAnswer,
  });
  return record && record.answer > record.entry ? record : null;
};
const snapshotNative = snapshotEntryAnswer;
const snapshotEvidence = snapshotEntryAnswer;
const snapshotTask = value => {
  const task = snapshot(value, TASK_FIELDS, {
    grid: id,
    request: id,
    session: id,
    conversation: id,
    generation: id,
  });
  if (!task) return null;
  const match = TASK_REQUEST.exec(task.request);
  return match && match[1] === task.generation ? task : null;
};
const sameValues = (a, b) => !!a && !!b && Object.keys(a).every(key => a[key] === b[key]);
const slugForRefs = refs =>
  createHash('sha256').update(JSON.stringify({
    home: refs.home,
    binding: refs.binding,
    generation: refs.generation,
    audience: refs.audience,
    thread: refs.thread,
    event: refs.event,
    initiative: refs.initiative,
  })).digest('hex');
const taskMatchesRefs = (refs, task) =>
  task.request === `manolo:grid:${task.generation}:${slugForRefs(refs)}`;

const refsOfRow = row => ({
  home: row.home,
  binding: row.binding,
  generation: row.generation,
  audience: row.audience,
  thread: row.thread,
  event: row.event,
  initiative: row.initiative,
});
const nativeOfRow = row => ({
  session: row.session,
  conversation: row.conversation,
  requestId: row.request_id,
  entry: row.entry,
  answer: row.answer,
});
const taskOfRow = row => ({
  grid: row.grid,
  request: row.request,
  session: row.session,
  conversation: row.conversation,
  generation: row.generation,
});
const evidenceOfRow = row => ({
  session: row.evidence_session,
  conversation: row.evidence_conversation,
  requestId: row.evidence_request_id,
  entry: row.evidence_entry,
  answer: row.evidence_answer,
});
const evidenceMatchesTask = (task, evidence) =>
  task.session === evidence.session &&
  task.conversation === evidence.conversation &&
  task.request === evidence.requestId;

function failure(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export function initiativeHome({
  home,
  db: source,
  authorize,
  authorizeOwner,
  verifyNative,
  verifyTask,
  verifyOutcome,
  verifySettlement,
  resolveAction,
  limits = {},
  now = Date.now,
} = {}) {
  if (!opaque(home)) throw new TypeError('initiativeHome requires an opaque home');
  if (typeof authorize !== 'function') throw new TypeError('initiativeHome requires authorize');
  if (typeof authorizeOwner !== 'function') throw new TypeError('initiativeHome requires authorizeOwner');
  if (typeof verifyNative !== 'function') throw new TypeError('initiativeHome requires verifyNative');
  if (typeof verifyTask !== 'function') throw new TypeError('initiativeHome requires verifyTask');
  if (typeof verifyOutcome !== 'function') throw new TypeError('initiativeHome requires verifyOutcome');
  if (typeof verifySettlement !== 'function') throw new TypeError('initiativeHome requires verifySettlement');
  if (resolveAction !== undefined && typeof resolveAction !== 'function') throw new TypeError('Invalid action resolver');
  if (typeof now !== 'function') throw new TypeError('initiativeHome requires a clock');
  const maxOrigins = limits.maxOrigins ?? 4096;
  const maxPerThread = limits.maxPerThread ?? 256;
  for (const [name, value] of Object.entries({ maxOrigins, maxPerThread })) {
    if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`Invalid ${name} limit`);
  }
  const ownsDb = typeof source === 'string';
  const db = ownsDb ? new DatabaseSync(source) : source;
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function' || typeof db.close !== 'function')
    throw new TypeError('initiativeHome requires a SQLite database path or DatabaseSync');
  let closed = false;
  const write = fn => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  };
  const getOrigin = refs =>
    db.prepare(
      `SELECT * FROM origins
       WHERE home=? AND binding=? AND generation=? AND audience=? AND thread=? AND event=? AND initiative=?`,
    ).get(refs.home, refs.binding, refs.generation, refs.audience, refs.thread, refs.event, refs.initiative);
  const getByEvent = event =>
    db.prepare('SELECT * FROM origins WHERE home=? AND event=?').get(home, event);
  const getByInitiative = initiative =>
    db.prepare('SELECT * FROM origins WHERE home=? AND initiative=?').get(home, initiative);
  const nativeOfOrigin = originId =>
    db.prepare('SELECT * FROM native_links WHERE origin_id=?').get(originId);
  const deliveryOf = (originId, phase) =>
    db.prepare('SELECT * FROM deliveries WHERE origin_id=? AND phase=?').get(originId, phase);
  const workOf = originId => db.prepare('SELECT * FROM work WHERE origin_id=?').get(originId);
  const taskOfOrigin = originId => db.prepare('SELECT * FROM tasks WHERE origin_id=?').get(originId);
  const outcomeOf = originId => db.prepare('SELECT * FROM outcomes WHERE origin_id=?').get(originId);

  const storedRefs = row => snapshotRefs(refsOfRow(row));
  const storedNative = row => (row ? snapshotNative(nativeOfRow(row)) : null);
  const storedTask = (row, refs) => {
    const task = row ? snapshotTask(taskOfRow(row)) : null;
    return task && taskMatchesRefs(refs, task) ? task : null;
  };
  const storedEvidence = row => (row ? snapshotEvidence(evidenceOfRow(row)) : null);

  /** Callback context carries the immutable home binding for every check. */
  const context = (kind, extra = {}) => Object.freeze({ ...extra, kind, home });
  async function allowed(refs, kind, extra) {
    return (await authorize(refs, context(kind, extra))) === true;
  }
  async function ownerAllowed(viewer, initiative) {
    return (await authorizeOwner(viewer, initiative, home)) === true;
  }
  async function verified(fn, ...args) {
    try {
      return (await fn(...args)) === true;
    } catch {
      return false;
    }
  }

  // Build the schema once and refuse any unknown stored version.
  db.exec(`PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;`);
  write(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS store_meta (
        id INTEGER PRIMARY KEY CHECK(id=1),
        version INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS origins (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        v INTEGER NOT NULL CHECK(v=1),
        home TEXT NOT NULL,
        binding TEXT NOT NULL,
        generation TEXT NOT NULL,
        audience TEXT NOT NULL,
        thread TEXT NOT NULL,
        event TEXT NOT NULL,
        initiative TEXT NOT NULL UNIQUE,
        seq INTEGER NOT NULL,
        created INTEGER NOT NULL,
        UNIQUE(home, event),
        UNIQUE(home, binding, generation, audience, thread, seq)
      );
      CREATE INDEX IF NOT EXISTS origins_thread
        ON origins(home, binding, generation, audience, thread);
      CREATE INDEX IF NOT EXISTS origins_home
        ON origins(home, id);
      CREATE TABLE IF NOT EXISTS native_links (
        origin_id INTEGER PRIMARY KEY REFERENCES origins(id),
        home TEXT NOT NULL,
        session TEXT NOT NULL,
        conversation TEXT NOT NULL,
        request_id TEXT NOT NULL,
        entry INTEGER NOT NULL CHECK(entry >= 0),
        answer INTEGER NOT NULL CHECK(answer > entry),
        created INTEGER NOT NULL,
        UNIQUE(home, session, conversation, request_id),
        UNIQUE(home, session, conversation, entry, answer)
      );
      CREATE TABLE IF NOT EXISTS deliveries (
        origin_id INTEGER NOT NULL REFERENCES origins(id),
        phase TEXT NOT NULL CHECK(phase IN ('ack','result')),
        status TEXT NOT NULL CHECK(status IN ('claimed','sent','uncertain')),
        code TEXT,
        claimed INTEGER NOT NULL,
        settled INTEGER,
        PRIMARY KEY(origin_id, phase),
        CHECK ((phase='result') = (code IS NOT NULL)),
        CHECK (phase='ack' OR code IN ('vpn.ok','vpn.down','vpn.unknown'))
      );
      CREATE TABLE IF NOT EXISTS work (
        origin_id INTEGER PRIMARY KEY REFERENCES origins(id),
        operation TEXT NOT NULL CHECK(operation='vpn.read'),
        created INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS action_homes (
        home TEXT PRIMARY KEY NOT NULL
      );
      CREATE TABLE IF NOT EXISTS action_attempts (
        origin_id INTEGER PRIMARY KEY REFERENCES origins(id),
        action_key TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS action_claims (
        home TEXT NOT NULL,
        action_key TEXT NOT NULL,
        target TEXT NOT NULL,
        revision TEXT NOT NULL,
        origin_id INTEGER NOT NULL UNIQUE REFERENCES action_attempts(origin_id),
        PRIMARY KEY(home, action_key)
      );
      CREATE TABLE IF NOT EXISTS tasks (
        origin_id INTEGER PRIMARY KEY REFERENCES origins(id),
        home TEXT NOT NULL,
        grid TEXT NOT NULL,
        request TEXT NOT NULL,
        session TEXT NOT NULL,
        conversation TEXT NOT NULL,
        generation TEXT NOT NULL,
        created INTEGER NOT NULL,
        UNIQUE(home, grid, request)
      );
      CREATE TABLE IF NOT EXISTS outcomes (
        origin_id INTEGER PRIMARY KEY REFERENCES origins(id),
        home TEXT NOT NULL,
        code TEXT NOT NULL CHECK(code IN ('vpn.ok','vpn.down','vpn.unknown')),
        evidence_session TEXT NOT NULL,
        evidence_conversation TEXT NOT NULL,
        evidence_request_id TEXT NOT NULL,
        evidence_entry INTEGER NOT NULL CHECK(evidence_entry >= 0),
        evidence_answer INTEGER NOT NULL CHECK(evidence_answer > evidence_entry),
        created INTEGER NOT NULL,
        UNIQUE(home, evidence_session, evidence_conversation, evidence_request_id)
      );
    `);
    const meta = db.prepare('SELECT * FROM store_meta WHERE id=1').get();
    if (!meta) db.prepare('INSERT INTO store_meta(id, version) VALUES(1, 1)').run();
    else if (meta.version !== 1) throw failure('Unsupported initiative store version', 'ERR_INITIATIVE_VERSION');
    // A home cannot silently fall back to per-origin reservations on restart.
    // Never retrofit keys onto work which already passed that older boundary.
    if (resolveAction && !actionHome()) {
      if (db.prepare('SELECT 1 FROM work JOIN origins ON origins.id=work.origin_id WHERE home=?').get(home))
        throw failure('Existing unkeyed work', 'ERR_INITIATIVE_ACTION_MODE');
      db.prepare('INSERT INTO action_homes(home) VALUES(?)').run(home);
    }
  });

  function actionHome() {
    return !!db.prepare('SELECT 1 FROM action_homes WHERE home=?').get(home);
  }

  async function permitted(input) {
    const refs = snapshotRefs(input);
    if (!refs || refs.home !== home) return false;
    const origin = getOrigin(refs);
    if (!origin) return false;
    return allowed(refs, 'permitted');
  }

  async function confirmExisting(row, observation) {
    const refs = storedRefs(row);
    if (!refs || refs.home !== home) throw failure('Invalid stored origin', 'ERR_INITIATIVE_STATE');
    const same =
      refs.home === observation.home &&
      refs.binding === observation.binding &&
      refs.generation === observation.generation &&
      refs.audience === observation.audience &&
      refs.thread === observation.thread &&
      refs.event === observation.event;
    if (!same) throw failure('Conflicting event reuse', 'ERR_INITIATIVE_CONFLICT');
    if (!(await allowed(refs, 'origin'))) throw failure('Origin unauthorized', 'ERR_INITIATIVE_UNAUTHORIZED');
    return { initiative: refs.initiative };
  }

  async function claimOrigin(input) {
    const observation = snapshotOrigin(input);
    if (!observation) throw failure('Invalid origin', 'ERR_INITIATIVE_ORIGIN');
    if (observation.home !== home) throw failure('Origin unauthorized', 'ERR_INITIATIVE_UNAUTHORIZED');
    const first = getByEvent(observation.event);
    if (first) return confirmExisting(first, observation);
    if (!(await allowed(observation, 'origin')))
      throw failure('Origin unauthorized', 'ERR_INITIATIVE_UNAUTHORIZED');
    const candidate = randomUUID();
    let result;
    try {
      result = write(() => {
        const raced = getByEvent(observation.event);
        if (raced) return { existing: raced };
        const total = db.prepare('SELECT COUNT(*) AS n FROM origins WHERE home=?').get(home).n;
        if (total >= maxOrigins) throw failure('Initiative capacity exceeded', 'ERR_INITIATIVE_PRESSURE');
        const thread = db.prepare(
          `SELECT COUNT(*) AS n FROM origins
           WHERE home=? AND binding=? AND generation=? AND audience=? AND thread=?`,
        ).get(home, observation.binding, observation.generation, observation.audience, observation.thread).n;
        if (thread >= maxPerThread) throw failure('Initiative thread capacity exceeded', 'ERR_INITIATIVE_PRESSURE');
        const seq = db.prepare(
          `SELECT COALESCE(MAX(seq),0)+1 AS seq FROM origins
           WHERE home=? AND binding=? AND generation=? AND audience=? AND thread=?`,
        ).get(home, observation.binding, observation.generation, observation.audience, observation.thread).seq;
        db.prepare(
          `INSERT INTO origins(v, home, binding, generation, audience, thread, event, initiative, seq, created)
           VALUES(1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          home,
          observation.binding,
          observation.generation,
          observation.audience,
          observation.thread,
          observation.event,
          candidate,
          seq,
          now(),
        );
        return { created: candidate };
      });
    } catch (error) {
      if (error?.code === 'ERR_INITIATIVE_CONFLICT' || error?.code === 'ERR_INITIATIVE_PRESSURE') throw error;
      const raced = getByEvent(observation.event);
      if (raced) return confirmExisting(raced, observation);
      throw error;
    }
    if (result.existing) return confirmExisting(result.existing, observation);
    return { initiative: result.created };
  }

  async function linkNative(inputRefs, inputNative) {
    const refs = snapshotRefs(inputRefs);
    const native = snapshotNative(inputNative);
    if (!refs || refs.home !== home || !native) return false;
    const origin = getOrigin(refs);
    if (!origin) return false;
    if (nativeOfOrigin(origin.id)) return false;
    if (!(await allowed(refs, 'native'))) return false;
    if (!(await verified(verifyNative, refs, native))) return false;
    if (!(await allowed(refs, 'native'))) return false;
    try {
      return write(() => {
        const current = getOrigin(refs);
        if (!current || nativeOfOrigin(current.id)) return false;
        const used = db.prepare(
          `SELECT origin_id FROM native_links
           WHERE home=? AND ((session=? AND conversation=? AND request_id=?)
              OR (session=? AND conversation=? AND entry=? AND answer=?))`,
        ).get(
          home,
          native.session, native.conversation, native.requestId,
          native.session, native.conversation, native.entry, native.answer,
        );
        if (used) return false;
        db.prepare(
          `INSERT INTO native_links(origin_id, home, session, conversation, request_id, entry, answer, created)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          current.id, home, native.session, native.conversation, native.requestId,
          native.entry, native.answer, now(),
        );
        return true;
      });
    } catch {
      return false;
    }
  }

  // Trusted deferred return: derive the code here, never from a browser,
  // model or retained completion callback. claimDelivery rechecks all proofs
  // and atomically matches the same outcome before granting one attempt.
  async function claimDeferredResult(inputRefs) {
    const refs = snapshotRefs(inputRefs);
    if (!refs || refs.home !== home) return null;
    const origin = getOrigin(refs);
    if (!origin) return null;
    const code = outcomeOf(origin.id)?.code;
    return await claimDelivery(refs, 'result', code) ? code : null;
  }

  async function claimDelivery(inputRefs, phase, code) {
    const refs = snapshotRefs(inputRefs);
    if (!refs || refs.home !== home || !PHASES.has(phase)) return false;
    if (phase === 'ack' && code !== undefined) return false;
    if (phase === 'result' && !OUTCOMES.has(code)) return false;
    const origin = getOrigin(refs);
    if (!origin) return false;
    const nativeRow = nativeOfOrigin(origin.id);
    const native = storedNative(nativeRow);
    if (phase === 'ack') {
      if (!native || deliveryOf(origin.id, 'ack') || deliveryOf(origin.id, 'result')) return false;
      if (!(await allowed(refs, 'delivery', { phase }))) return false;
      if (!(await verified(verifyNative, refs, native))) return false;
      if (!(await allowed(refs, 'delivery', { phase }))) return false;
      try {
        return write(() => {
          const current = getOrigin(refs);
          if (!current || !nativeOfOrigin(current.id) || deliveryOf(current.id, 'ack')) return false;
          if (deliveryOf(current.id, 'result')) return false;
          db.prepare(
            `INSERT INTO deliveries(origin_id, phase, status, code, claimed, settled)
             VALUES(?, 'ack', 'claimed', NULL, ?, NULL)`,
          ).run(current.id, now());
          return true;
        });
      } catch {
        return false;
      }
    }
    const ack = deliveryOf(origin.id, 'ack');
    const outcome = outcomeOf(origin.id);
    const taskRow = taskOfOrigin(origin.id);
    if (deliveryOf(origin.id, 'result') || !ack || ack.status !== 'sent') return false;
    if (!workOf(origin.id) || !outcome || outcome.code !== code || !taskRow || !native) return false;
    const task = storedTask(taskRow, refs);
    const evidence = storedEvidence(outcome);
    if (!task || !evidence || !evidenceMatchesTask(task, evidence)) return false;
    if (!(await allowed(refs, 'delivery', { phase, code }))) return false;
    if (!(await verified(verifyNative, refs, native))) return false;
    if (!(await allowed(refs, 'delivery', { phase, code }))) return false;
    if (!(await verified(verifyTask, refs, task))) return false;
    if (!(await allowed(refs, 'delivery', { phase, code }))) return false;
    if (!(await verified(verifyOutcome, refs, task, outcome.code, evidence))) return false;
    if (!(await allowed(refs, 'delivery', { phase, code }))) return false;
    if (!stillAssigned(origin.id, refs, native)) return false;
    try {
      return write(() => {
        const current = getOrigin(refs);
        if (!current) return false;
        const ackNow = deliveryOf(current.id, 'ack');
        const outcomeNow = outcomeOf(current.id);
        const taskNow = taskOfOrigin(current.id);
        const nativeNow = nativeOfOrigin(current.id);
        if (!ackNow || ackNow.status !== 'sent') return false;
        if (!workOf(current.id) || deliveryOf(current.id, 'result')) return false;
        if (!outcomeNow || outcomeNow.code !== code || !taskNow || !nativeNow) return false;
        if (!sameValues(storedNative(nativeNow), native)) return false;
        if (!sameValues(storedTask(taskNow, refs), task)) return false;
        if (!sameValues(storedEvidence(outcomeNow), evidence)) return false;
        db.prepare(
          `INSERT INTO deliveries(origin_id, phase, status, code, claimed, settled)
           VALUES(?, 'result', 'claimed', ?, ?, NULL)`,
        ).run(current.id, code, now());
        return true;
      });
    } catch {
      return false;
    }
  }

  async function settleDelivery(inputRefs, phase, state, claimCode) {
    const refs = snapshotRefs(inputRefs);
    if (!refs || refs.home !== home || !PHASES.has(phase) || !STATES.has(state)) return false;
    const origin = getOrigin(refs);
    if (!origin) return false;
    const row = deliveryOf(origin.id, phase);
    if (!row || row.status !== 'claimed') return false;
    if (phase === 'result') {
      if (claimCode !== row.code) return false;
      const ack = deliveryOf(origin.id, 'ack');
      const outcome = outcomeOf(origin.id);
      if (!ack || ack.status !== 'sent' || !outcome || outcome.code !== row.code) return false;
    } else if (claimCode !== undefined) return false;
    if (state === 'uncertain') {
      // Recording uncertainty stays possible after revocation and never
      // authorizes progression, even when the durable write succeeds. No
      // witness or authorization is needed; the durable claim is enough.
      try {
        write(() => {
          const current = getOrigin(refs);
          if (!current) return false;
          const rowNow = deliveryOf(current.id, phase);
          if (!rowNow || rowNow.status !== 'claimed') return false;
          if (phase === 'result') {
            const ack = deliveryOf(current.id, 'ack');
            const outcome = outcomeOf(current.id);
            if (!ack || ack.status !== 'sent' || !outcome || outcome.code !== row.code) return false;
          }
          return db.prepare(
            `UPDATE deliveries SET status='uncertain', settled=?
             WHERE origin_id=? AND phase=? AND status='claimed'`,
          ).run(now(), current.id, phase).changes === 1;
        });
      } catch {}
      return false;
    }
    // One-shot witness: strictly synchronous true before any await. A promise
    // or any other truthy value is not accepted.
    let proved;
    try {
      proved = phase === 'result'
        ? verifySettlement(refs, phase, state, row.code)
        : verifySettlement(refs, phase, state);
    } catch {
      return false;
    }
    if (proved !== true) return false;
    if (!(await allowed(refs, 'settlement', {
      phase, state, ...(phase === 'result' ? { code: row.code } : {}),
    }))) return false;
    if (phase === 'result' && !stillAssigned(origin.id, refs, storedNative(nativeOfOrigin(origin.id)))) return false;
    try {
      return write(() => {
        const current = getOrigin(refs);
        if (!current) return false;
        const rowNow = deliveryOf(current.id, phase);
        if (!rowNow || rowNow.status !== 'claimed') return false;
        if (phase === 'result') {
          const ack = deliveryOf(current.id, 'ack');
          const outcome = outcomeOf(current.id);
          if (!ack || ack.status !== 'sent' || !outcome || outcome.code !== row.code) return false;
        }
        return db.prepare(
          `UPDATE deliveries SET status='sent', settled=?
           WHERE origin_id=? AND phase=? AND status='claimed'`,
        ).run(now(), current.id, phase).changes === 1;
      });
    } catch {
      return false;
    }
  }

  // Trusted, synchronous lookup against the authenticated server assignment.
  // No caller-chosen operation key and no comparison of message bodies.
  function actionFor(refs, native) {
    const fields = ['key', 'target', 'revision'];
    try {
      const action = resolveAction(refs, native, WORK);
      if (typeof action?.then === 'function') {
        // Observe failures without logging private details or accepting async authority.
        void Promise.resolve(action).catch(() => {});
        return null;
      }
      return snapshot(action, fields, allOpaque(fields));
    } catch { return null; }
  }

  // Recheck the winning assignment after async proofs, not just at admission.
  function stillAssigned(originId, refs, native) {
    if (!actionHome()) return true;
    if (!resolveAction) return false;
    const stored = db.prepare(`SELECT action_key AS key, target, revision FROM action_claims
                               WHERE home=? AND origin_id=?`).get(home, originId);
    return sameValues(stored, actionFor(refs, native));
  }

  async function reserveWork(inputRefs, intent) {
    const refs = snapshotRefs(inputRefs);
    if (arguments.length !== 2 || !refs || refs.home !== home || intent !== WORK) return false;
    if (actionHome() !== !!resolveAction) return false;
    const origin = getOrigin(refs);
    if (!origin) return false;
    const ack = deliveryOf(origin.id, 'ack');
    const native = storedNative(nativeOfOrigin(origin.id));
    if (!ack || ack.status !== 'sent' || !native || workOf(origin.id)) return false;
    if (!(await allowed(refs, 'work', { intent }))) return false;
    const action = resolveAction && actionFor(refs, native);
    if (resolveAction && !action) return false;
    if (!(await verified(verifyNative, refs, native))) return false;
    if (!(await allowed(refs, 'work', { intent }))) return false;
    if (action && !sameValues(action, actionFor(refs, native))) return false;
    try {
      return write(() => {
        const current = getOrigin(refs);
        if (!current || actionHome() !== !!action) return false;
        const ackNow = deliveryOf(current.id, 'ack');
        if (!ackNow || ackNow.status !== 'sent') return false;
        if (!sameValues(storedNative(nativeOfOrigin(current.id)), native) || workOf(current.id)) return false;
        if (action) {
          // Even a losing or conflicting origin cannot retry under a new key.
          const attempt = db.prepare('INSERT OR IGNORE INTO action_attempts(origin_id, action_key) VALUES(?, ?)')
            .run(current.id, action.key);
          if (!attempt.changes) return false;
          const existing = db.prepare('SELECT 1 FROM action_claims WHERE home=? AND action_key=?')
            .get(home, action.key);
          // Conflict and duplicate are equally opaque. Never attach a second
          // origin to the winner's work, task, evidence or result audience.
          if (existing) return false;
          db.prepare(`INSERT INTO action_claims(home, action_key, target, revision, origin_id)
                      VALUES(?, ?, ?, ?, ?)`).run(home, action.key, action.target, action.revision, current.id);
        }
        db.prepare('INSERT INTO work(origin_id, operation, created) VALUES(?, ?, ?)')
          .run(current.id, intent, now());
        return true;
      });
    } catch {
      return false;
    }
  }

  async function linkTask(inputRefs, inputTask) {
    const refs = snapshotRefs(inputRefs);
    const task = snapshotTask(inputTask);
    if (!refs || refs.home !== home || !task || !taskMatchesRefs(refs, task)) return false;
    const origin = getOrigin(refs);
    if (!origin) return false;
    const ack = deliveryOf(origin.id, 'ack');
    const native = storedNative(nativeOfOrigin(origin.id));
    if (!ack || ack.status !== 'sent' || !native || !workOf(origin.id)) return false;
    if (taskOfOrigin(origin.id)) return false;
    if (db.prepare('SELECT origin_id FROM tasks WHERE home=? AND grid=? AND request=?')
      .get(home, task.grid, task.request)) return false;
    if (!(await allowed(refs, 'task'))) return false;
    if (!(await verified(verifyNative, refs, native))) return false;
    if (!(await allowed(refs, 'task'))) return false;
    if (!(await verified(verifyTask, refs, task))) return false;
    if (!(await allowed(refs, 'task'))) return false;
    if (!stillAssigned(origin.id, refs, native)) return false;
    try {
      return write(() => {
        const current = getOrigin(refs);
        if (!current) return false;
        const ackNow = deliveryOf(current.id, 'ack');
        if (!ackNow || ackNow.status !== 'sent') return false;
        if (!nativeOfOrigin(current.id) || !workOf(current.id) || taskOfOrigin(current.id)) return false;
        if (db.prepare('SELECT origin_id FROM tasks WHERE home=? AND grid=? AND request=?')
          .get(home, task.grid, task.request)) return false;
        db.prepare(
          `INSERT INTO tasks(origin_id, home, grid, request, session, conversation, generation, created)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          current.id, home, task.grid, task.request, task.session, task.conversation, task.generation, now(),
        );
        return true;
      });
    } catch {
      return false;
    }
  }

  async function recordOutcome(inputRefs, code, inputEvidence) {
    const refs = snapshotRefs(inputRefs);
    const evidence = snapshotEvidence(inputEvidence);
    if (!refs || refs.home !== home || !OUTCOMES.has(code) || !evidence) return false;
    const origin = getOrigin(refs);
    if (!origin) return false;
    const ack = deliveryOf(origin.id, 'ack');
    const native = storedNative(nativeOfOrigin(origin.id));
    const taskRow = taskOfOrigin(origin.id);
    const task = storedTask(taskRow, refs);
    if (!ack || ack.status !== 'sent' || !native || !workOf(origin.id)) return false;
    if (!task || !evidenceMatchesTask(task, evidence) || outcomeOf(origin.id)) return false;
    const used = db.prepare(
      `SELECT origin_id FROM outcomes
       WHERE home=? AND evidence_session=? AND evidence_conversation=? AND evidence_request_id=?`,
    ).get(home, evidence.session, evidence.conversation, evidence.requestId);
    if (used) return false;
    if (!(await allowed(refs, 'outcome', { code }))) return false;
    if (!(await verified(verifyNative, refs, native))) return false;
    if (!(await allowed(refs, 'outcome', { code }))) return false;
    if (!(await verified(verifyTask, refs, task))) return false;
    if (!(await allowed(refs, 'outcome', { code }))) return false;
    if (!(await verified(verifyOutcome, refs, task, code, evidence))) return false;
    if (!(await allowed(refs, 'outcome', { code }))) return false;
    if (!stillAssigned(origin.id, refs, native)) return false;
    try {
      return write(() => {
        const current = getOrigin(refs);
        if (!current) return false;
        const ackNow = deliveryOf(current.id, 'ack');
        if (!ackNow || ackNow.status !== 'sent') return false;
        if (!nativeOfOrigin(current.id) || !workOf(current.id)) return false;
        const taskNow = taskOfOrigin(current.id);
        if (!sameValues(storedTask(taskNow, refs), task) || outcomeOf(current.id)) return false;
        if (db.prepare(
          `SELECT origin_id FROM outcomes
           WHERE home=? AND evidence_session=? AND evidence_conversation=? AND evidence_request_id=?`,
        ).get(home, evidence.session, evidence.conversation, evidence.requestId)) return false;
        db.prepare(
          `INSERT INTO outcomes(origin_id, home, code, evidence_session, evidence_conversation,
             evidence_request_id, evidence_entry, evidence_answer, created)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          current.id, home, code, evidence.session, evidence.conversation, evidence.requestId,
          evidence.entry, evidence.answer, now(),
        );
        return true;
      });
    } catch {
      return false;
    }
  }

  async function readWork(input) {
    const refs = snapshotRefs(input);
    if (!refs || refs.home !== home) return null;
    const origin = getOrigin(refs);
    if (!origin) return null;
    if (!(await allowed(refs, 'read', { intent: WORK }))) return null;
    const ack = deliveryOf(origin.id, 'ack');
    const work = workOf(origin.id);
    const native = storedNative(nativeOfOrigin(origin.id));
    if (!ack || ack.status !== 'sent' || !work || !native) return null;
    if (!(await verified(verifyNative, refs, native))) return null;
    if (!(await allowed(refs, 'read', { intent: WORK }))) return null;
    const taskRow = taskOfOrigin(origin.id);
    if (!stillAssigned(origin.id, refs, native)) return null;
    if (!taskRow) return { operation: work.operation };
    const task = storedTask(taskRow, refs);
    if (!task || !(await verified(verifyTask, refs, task))) return null;
    if (!(await allowed(refs, 'read', { intent: WORK }))) return null;
    if (!stillAssigned(origin.id, refs, native)) return null;
    return { operation: work.operation, task };
  }

  // Internal proof only. Never return private evidence or infer permission
  // to retry from this read; delivery still requires a fresh atomic claim.
  async function readVerifiedOutcome(input) {
    const refs = snapshotRefs(input);
    if (!refs || refs.home !== home) return null;
    const work = await readWork(refs);
    if (!work?.task) return null;
    const origin = getOrigin(refs);
    const outcome = origin && outcomeOf(origin.id);
    if (!outcome || !OUTCOMES.has(outcome.code)) return null;
    const evidence = storedEvidence(outcome);
    if (!evidence || !evidenceMatchesTask(work.task, evidence)) return null;
    if (!(await verified(verifyOutcome, refs, work.task, outcome.code, evidence))) return null;
    if (!(await allowed(refs, 'delivery', { phase: 'result', code: outcome.code }))) return null;
    if (!stillAssigned(origin.id, refs, storedNative(nativeOfOrigin(origin.id)))) return null;
    return outcome.code;
  }

  async function projectWork(viewer, initiative) {
    if (!opaque(initiative)) return null;
    if (!(await ownerAllowed(viewer, initiative))) return null;
    const origin = getByInitiative(initiative);
    if (!origin) return null;
    const refs = storedRefs(origin);
    if (!refs) return null;
    const ack = deliveryOf(origin.id, 'ack');
    const work = workOf(origin.id);
    const outcome = outcomeOf(origin.id);
    const nativeRow = nativeOfOrigin(origin.id);
    const native = storedNative(nativeRow);
    const taskRow = taskOfOrigin(origin.id);
    if (nativeRow && !native) return null;
    if ((ack || work || outcome || taskRow) && !native) return null;
    if (native) {
      if (!(await verified(verifyNative, refs, native))) return null;
      if (!(await ownerAllowed(viewer, initiative))) return null;
    }
    const task = taskRow ? storedTask(taskRow, refs) : null;
    if (taskRow && !task) return null;
    if (task) {
      if (!(await verified(verifyTask, refs, task))) return null;
      if (!(await ownerAllowed(viewer, initiative))) return null;
    }
    if (outcome) {
      if (!task) return null;
      const evidence = storedEvidence(outcome);
      if (!evidence || !evidenceMatchesTask(task, evidence)) return null;
      if (!(await verified(verifyOutcome, refs, task, outcome.code, evidence))) return null;
      if (!(await ownerAllowed(viewer, initiative))) return null;
    }
    if (!(await ownerAllowed(viewer, initiative))) return null;
    const status = outcome
      ? 'complete'
      : work
        ? 'working'
        : ack?.status === 'sent'
          ? 'acknowledged'
          : ack?.status === 'uncertain'
            ? 'uncertain'
            : 'received';
    return {
      initiative,
      operation: WORK,
      status,
      ...(outcome ? { outcome: outcome.code } : {}),
    };
  }

  async function listWork(viewer, options = {}) {
    if (!plain(options)) return [];
    const keys = Object.keys(options);
    if (keys.some(key => key !== 'limit')) return [];
    const limit = Object.hasOwn(options, 'limit') ? options.limit : MAX_LIST;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST) return [];
    const candidates = db.prepare(
      'SELECT initiative FROM origins WHERE home=? ORDER BY id DESC LIMIT ?',
    ).all(home, limit);
    const rows = [];
    for (const { initiative } of candidates) {
      const row = await projectWork(viewer, initiative);
      if (row) rows.push(row);
    }
    if (!rows.length) return [];
    // Final viewer-wide fence after all per-row awaits. A revocation that
    // arrives while a later row's proof is in flight must not release rows
    // already assembled. Resource-specific checks remain per row.
    if (!(await ownerAllowed(viewer, rows[0].initiative))) return [];
    return rows;
  }

  function close() {
    if (closed) return;
    closed = true;
    // Injected connections belong to their caller; only connections this
    // module opened from a path are closed here.
    if (ownsDb) db.close();
  }

  return {
    permitted,
    claimOrigin,
    linkNative,
    claimDelivery,
    claimDeferredResult,
    settleDelivery,
    reserveWork,
    linkTask,
    recordOutcome,
    readWork,
    readVerifiedOutcome,
    projectWork,
    listWork,
    close,
  };
}
