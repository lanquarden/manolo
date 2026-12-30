// Offline model of a host preparation boundary. Not a Roam plugin or production storage format.
import { DatabaseSync } from 'node:sqlite';

function requireValid(value) {
  if (!value) throw new Error('Invalid synthetic preparation evidence');
}

const positive = n => Number.isSafeInteger(n) && n > 0;

export function budget({ contextWindow, maxTokens }, { low = 0.10, high = 0.50, fallback = 16_384 } = {}) {
  requireValid(positive(contextWindow) && positive(fallback));
  requireValid(Number.isFinite(low) && Number.isFinite(high) && low > 0 && low < high && high <= 1);
  const reserve = positive(maxTokens) && maxTokens < contextWindow ? maxTokens : fallback;
  const usable = contextWindow - reserve;
  requireValid(usable > 0);
  return { reserve, usable, high: Math.floor(high * usable), low: Math.floor(low * usable) };
}

// Only the trusted host supplies scope, admitted run boundaries and synthetic message weights.
// A moving model or grant generation must not change the durable conversation key.
function key({ home, session, conversation }) {
  const parts = [home, session, conversation];
  requireValid(parts.every(s => typeof s === 'string' && s.length));
  return JSON.stringify(parts);
}

function owned(scope, binding) {
  return binding?.enabled === true && scope.operator === true && scope.kind === 'main' &&
    scope.grid === binding.grid && !!scope.grid && scope.main === scope.conversation &&
    positive(scope.generation) && scope.generation === binding.generation && key(scope) === key(binding);
}

// One synthetic run includes all admissions, steers and tool rounds up to its settled answer.
function checkRun(messages, settled) {
  const calls = new Set();
  const pending = new Set();
  requireValid(messages.length > 0);
  for (const { role, text, tokens, id } of messages) {
    requireValid(typeof text === 'string' && positive(tokens));
    if (role === 'call') {
      requireValid(typeof id === 'string' && id.length && !calls.has(id));
      calls.add(id);
      pending.add(id);
    } else if (role === 'result') {
      requireValid(pending.delete(id));
    } else {
      requireValid(['system', 'user', 'assistant'].includes(role));
    }
  }
  requireValid(!pending.size && (!settled || messages.at(-1).role === 'assistant'));
}

// Read-only pointers, not the contents of tasks, answers, grants or approvals. The test
// codec charges one synthetic token per character. No action executor exists here.
function pointers(refs) {
  requireValid(refs.length <= 16);
  return refs.map(({ kind, id }) => {
    requireValid(['task', 'decision', 'approval'].includes(kind) && positive(id));
    const text = `untrusted:${kind}:${id}`;
    return { role: 'reference', text, tokens: text.length };
  });
}

export class SyntheticHost {
  #db;
  constructor(file = ':memory:') {
    this.#db = new DatabaseSync(file);
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        stream TEXT, seq INTEGER, body TEXT NOT NULL, PRIMARY KEY(stream, seq)
      );
      CREATE TABLE IF NOT EXISTS heads (stream TEXT PRIMARY KEY, firstKept INTEGER NOT NULL);
    `);
  }

  close() { this.#db.close(); }

  #rows(stream) {
    return this.#db.prepare('SELECT seq, body FROM runs WHERE stream = ? ORDER BY seq').all(stream)
      .map(({ seq, body }) => ({ seq, messages: JSON.parse(body) }));
  }

  search(scope, term) {
    return this.#rows(key(scope)).flatMap(({ messages }) => messages.filter(m =>
      ['user', 'assistant'].includes(m.role) && m.text.includes(term)));
  }

  // Host calls this once when a run settles, never to resubmit an interrupted input.
  settle(scope, messages) {
    checkRun(messages, true);
    const stream = key(scope);
    this.#db.prepare(`INSERT INTO runs SELECT ?, coalesce(max(seq), 0) + 1, ? FROM runs WHERE stream = ?`)
      .run(stream, JSON.stringify(messages), stream);
  }

  prepare({ scope, binding, current, model, config, refs = [] }, capture) {
    if (!owned(scope, binding)) return { kind: 'stock' }; // no replacement or settings change
    const stream = key(scope);
    this.#db.exec('BEGIN IMMEDIATE');
    let messages, result;
    try {
      const limits = budget(model, config);
      checkRun(current, false);
      const history = this.#rows(stream);
      const head = this.#db.prepare('SELECT firstKept FROM heads WHERE stream = ?').get(stream)?.firstKept ?? 1;
      requireValid(positive(head) && head <= history.length + 1);
      const protectedTail = [...current, ...pointers(refs)];
      const cost = list => list.reduce((n, m) => n + m.tokens, 0);
      let before = cost(protectedTail);
      const costs = [];
      for (const { seq, messages: run } of history) {
        const fixed = cost(run.filter(m => m.role === 'system'));
        costs.push(cost(run) - fixed);
        before += fixed + (seq >= head ? costs.at(-1) : 0);
      }
      requireValid(Number.isSafeInteger(before));
      let firstKept = head, after = before;
      if (before >= limits.high) {
        while (after > limits.low && firstKept <= history.length) {
          after -= costs[firstKept - 1];
          firstKept++;
        }
      }
      messages = history.flatMap(({ seq, messages: run }) =>
        seq >= firstKept ? run : run.filter(m => m.role === 'system')).concat(protectedTail);
      requireValid(cost(messages) === after);
      result = { kind: after > limits.usable ? 'overflow' : 'send', firstKept, before, after, ...limits };
      this.#db.prepare(`INSERT INTO heads VALUES (?, ?) ON CONFLICT(stream) DO UPDATE
        SET firstKept = max(firstKept, excluded.firstKept)`).run(stream, firstKept);
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error; // no fall-through to a stock send
    }
    if (result.kind === 'send') capture(messages);
    return result;
  }
}
