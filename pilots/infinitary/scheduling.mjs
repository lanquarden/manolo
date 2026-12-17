// One signed turn in a disposable pilot root. Notes are evidence for this
// fixed sequence, not a work queue. No stock home receives another home's mask.
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { key } from '../../src/relay-config.mjs';
import { openPreference } from './preference.mjs';

const dates = ['2030-01-05', '2030-01-12', '2030-01-19', '2030-01-26'];
const choicesFor = mask => dates.filter((_, i) => mask & (8 >> i));
const validId = id => typeof id === 'string' && id.length === 64 && !/[^0-9a-f]/.test(id);
const failed = () => ({ status: 'failed' });
const pending = () => ({ status: 'pending' });
const refusal = () => new Error('Pilot scheduling could not be completed');
function requireEvidence(ok) {
  if (!ok) throw refusal();
}

// The deadline bounds both polling and individual calls. This only stops the
// operator sequence; a call already issued to a home cannot be rolled back.
async function bounded(signal, call) {
  signal.throwIfAborted();
  let stop;
  const interrupted = new Promise((_, reject) => {
    stop = () => reject(refusal());
    signal.addEventListener('abort', stop, { once: true });
  });
  try {
    // Defer invocation so even a synchronous throw/abort is handled by the race.
    const result = await Promise.race([interrupted, Promise.resolve().then(() => {
      signal.throwIfAborted();
      return call();
    })]);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

export function createScheduling({ root, bridges, revoked, post, notes, authenticate, signal }) {
  const stop = new AbortController();
  const lifecycle = AbortSignal.any([signal, stop.signal]);
  const pref = openPreference({ root, revoked, authenticate, signal: lifecycle });
  let db, read, claim, settle;
  try {
    db = new DatabaseSync(join(root, 'scheduling.sqlite'));
    db.exec(`PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS schedule (
        slot INTEGER PRIMARY KEY CHECK (slot = 1),
        id TEXT NOT NULL CHECK (length(id) = 64 AND id NOT GLOB '*[^0-9a-f]*'),
        phase TEXT NOT NULL CHECK (phase IN ('pending', 'failed', 'done')),
        common INTEGER,
        CHECK ((phase = 'done' AND common IS NOT NULL AND common BETWEEN 0 AND 15)
          OR (phase != 'done' AND common IS NULL))
      ) STRICT`);
    read = db.prepare('SELECT id, phase, common FROM schedule WHERE slot = 1');
    claim = db.prepare("INSERT INTO schedule VALUES (1, ?, 'pending', NULL) ON CONFLICT(slot) DO NOTHING");
    settle = db.prepare("UPDATE schedule SET phase = ?, common = ? WHERE slot = 1 AND id = ? AND phase = 'pending'");
  } catch {
    // An unreadable fence is not a fresh root. Keep the fixture fail-closed.
    read = claim = settle = undefined;
  }
  let active, work, closing;

  function saved() {
    const row = read.get();
    if (row) requireEvidence(validId(row.id) && (row.phase === 'done'
      ? Number.isInteger(row.common) && row.common >= 0 && row.common <= 15
      : ['pending', 'failed'].includes(row.phase) && row.common === null));
    return row;
  }

  function status(id) {
    if (!validId(id)) return undefined;
    try {
      const row = saved();
      if (row?.id !== id) return undefined;
      if (revoked || lifecycle.aborted) return failed();
      if (row.phase === 'done') return { status: 'done', text: `PILOT207 common weekends: ${choicesFor(row.common).join(', ') || 'none'}` };
      // A pending row in another instance may be live or abandoned. This
      // instance cannot tell, and must neither advance it nor replace it.
      if (row.phase === 'pending' && active === id) return pending();
    } catch { /* Unusable evidence. */ }
    return failed();
  }

  async function stock(call, id, home, prompt) {
    const bridge = bridges[home];
    // In particular a regular family turn with this ID cannot be repurposed.
    requireEvidence(await call(() => bridge.matchesMessage(id)) === undefined);
    const sent = await call(() => bridge.send(id, prompt));
    requireEvidence(sent?.id === id && ['acknowledged', 'uncertain'].includes(sent.status));
    requireEvidence(await call(() => bridge.matchesMessage(id, prompt)) === true);
    for (;;) {
      const result = await call(() => bridge.status(id));
      requireEvidence(result?.id === id);
      if (['not-observed', 'awaiting-reply', 'queued'].includes(result.status)) {
        await call(() => delay(50));
        continue;
      }
      const { round } = result;
      requireEvidence(result.status === 'reply-observed' && typeof round?.id === 'string' && round.id &&
        round.reply?.eligibility === 'completed' && !round.reply.withdrawn && !round.reply.problem &&
        typeof round.reply.text === 'string');
      return round.reply.text;
    }
  }

  async function receipt(call, from, to, text, idem) {
    const id = key('inbox', from, idem);
    requireEvidence((await call(() => post(from, to, text, idem)))?.id === id);
    // The launcher authenticates the recipient, not the sender, for read-back.
    const rows = await call(() => notes(to));
    requireEvidence(Array.isArray(rows));
    const matches = rows.filter(row => row?.id === id);
    requireEvidence(matches.length === 1 && matches[0].from === from && matches[0].text === text &&
      typeof matches[0].createdAt === 'string' && Number.isFinite(Date.parse(matches[0].createdAt)));
    return matches[0].text;
  }

  async function run(id) {
    const timeout = new AbortController();
    const deadline = setTimeout(() => timeout.abort(), 10_000);
    const running = AbortSignal.any([lifecycle, timeout.signal]);
    const call = fn => bounded(running, fn);
    try {
      requireEvidence(await stock(call, id, 'family', 'PILOT207 weekends') === 'PILOT207 request availability');
      const masks = [];
      for (const home of ['dm-a', 'dm-b']) {
        await receipt(call, 'family', home, `PILOT207 ask ${id} ${home}`, `ask-${id}-${home}`);
        const reply = await stock(call, id, home, `PILOT207 availability ${home}`);
        const prefix = `PILOT207 free ${home} `;
        const mask = reply.slice(prefix.length);
        requireEvidence(reply.startsWith(prefix) && mask.length === 4 && !/[^01]/.test(mask));
        const answer = `PILOT207 free ${id} ${home} ${mask}`;
        const confirmed = await receipt(call, home, 'family', answer, `free-${id}-${home}`);
        masks.push(Number.parseInt(confirmed.slice(-4), 2));
      }
      const common = masks[0] & masks[1];
      running.throwIfAborted();
      // Hide any preference orphaned by a crash between these two writes.
      // Do not redo either write when reopening a pending schedule.
      if (common !== 0) pref.publish(id, choicesFor(common));
      requireEvidence(settle.run('done', common, id).changes === 1);
    } catch {
      try { settle.run('failed', null, id); } catch { /* Pending remains fenced. */ }
    } finally {
      clearTimeout(deadline);
      active = undefined;
    }
  }

  function submit(id) {
    if (!validId(id) || revoked || lifecycle.aborted) return failed();
    try {
      if (claim.run(id).changes !== 1) return status(id) ?? failed();
      active = id;
      work = run(id);
      return pending();
    } catch { return failed(); }
  }

  function canDecide() {
    if (revoked || lifecycle.aborted) return false;
    try {
      const row = saved();
      return row?.phase === 'done' && row.common !== 0;
    } catch { return false; }
  }

  function close() {
    stop.abort();
    return closing ??= (async () => {
      await work;
      read = claim = settle = undefined;
      try { await pref.close(); } finally { db?.close(); }
    })();
  }

  return {
    submit, status, close,
    async offer(owner) { return canDecide() ? pref.offer(owner) : undefined; },
    async answer(owner, body) { return canDecide() ? pref.answer(owner, body) : undefined; },
  };
}
