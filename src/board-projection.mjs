// The one-way Task-lifecycle projection to a self-hosted Board (off by default). It is a *projection*, not a second
// ledger: the pod-local Task ledger stays authoritative, and this module only reports the lifecycle transitions the
// ledger already committed, to one endpoint, for one explicitly configured owner.
//
// The seam is the ledger itself, not a mutator. Two SQLite triggers on `task_ledger` - an INSERT and an UPDATE OF status -
// copy exactly three facts of a status change into `task_board_outbox`: the Task id, the status, and the timestamp the
// transition was committed with (`updated_at`, written by the same UPDATE). The triggers run inside the committing
// transaction, so a rolled-back transition leaves no row, and they are the only writers of the outbox. Nothing on the
// ledger's write path awaits this module: no scheduler pass, claim, settle or cancel ever talks to the Board.
//
// The outbox is drained by one bounded, non-overlapping loop (one request in flight, a timeout on every request, a
// deadline-free retry with capped backoff). It is advisory in both directions - a Board outage delays the projection and
// changes nothing about whether a Task runs - and every delivery is idempotent, because the receiver accepts a duplicated
// (taskId, status, updatedAt) as success.
//
// What leaves the pod is the whole contract: `{ taskId, status, updatedAt }` with a canonical ISO 8601 UTC timestamp. It
// carries no title, input, progress, owner, scope, Blueprint, repository or pull-request fact, and this module never reads
// those columns. The bearer token is write-only: it is never logged, never returned, and the worker removes it from its
// own environment before any subprocess integration can inherit it.
//
// Two failure modes are documented rather than engineered away, because both are advisory-only:
//
//   * catch-up: on first enable, the newest `seedLimit` Tasks of the configured owner are queued once with their current
//     state, so a Board brought up against an existing ledger is not blank. That is a bounded snapshot, not a replay of
//     history: transitions older than the limit, and transitions of Tasks that already left the ledger's current state,
//     are not reconstructed. From then on the outbox is the record, and it survives a restart.
//   * outage: an undeliverable transition stays in the outbox, in order, and is retried at the capped interval until it
//     succeeds. Ordering is preserved by the head of the queue alone: a pass walks rows in `seq` order and breaks at the
//     first row whose own `next_at` is still in the future, so a backed-off head holds every row behind it and a later
//     transition can never overtake an earlier one. Each Task contributes only one row per transition it actually made (a
//     coalescing queue would risk applying an older state after a newer one).
//
// Two facts about a *durable* pod keep the projection from lying about a Board it no longer points at, or from growing the
// ledger without limit:
//
//   * binding: the outbox rows carry no scope, so `task_board_outbox` and the seed marker are only meaningful for the exact
//     (scope, endpoint) pair that wrote them. That pair is persisted without the token, and a boot that finds a different
//     pair - including a legacy state file that predates the binding - clears the queue and the marker and starts over, so a
//     changed `MANOLO_BOARD_TASK_OWNER` on the same PVC can never ship the previous owner's undelivered rows.
//   * bound: the outbox keeps at most `outboxLimit` rows (newest kept), pruned by the drain loop and never by the ledger's
//     write path. A Board left unreachable long enough drops the oldest transitions instead of filling the pod's volume; the
//     newest rows still describe the recent lifecycle of each Task. The drop is reported once.
//
// Turning the projection off is an action, not just an omission: the worker clears any state it left behind on boot (see
// `clearBoardProjection`), because installed triggers would otherwise keep recording transitions for a Board nobody reads.

import { isPrincipal } from './principal.mjs';
import { withImmediateTransaction } from './sqlite.mjs';

// The receiver's contract, and the endpoint it is served at. The deployment configures the full endpoint, so a later
// receiver route cannot silently change what this pod posts to.
export const BOARD_ENDPOINT_PATH = '/api/manolo/v1/task-events';
// The receiver's status vocabulary. It is the ledger's own closed set (`task_ledger.status` CHECK), so a projection is the
// row's value and never a mapping this module could disagree with the ledger about.
export const BOARD_STATUSES = Object.freeze(['queued', 'running', 'waiting', 'done', 'failed', 'cancelled']);
const STATUSES = new Set(BOARD_STATUSES);
const TASK_ID = /^[A-Za-z0-9_-]{1,128}$/;
// The scope this module files events under is the turn store's derived web-session key, `sha256` hex. It is interpolated
// into the triggers, so its shape is also the reason a scope can never be anything but that derivation.
const SCOPE = /^[0-9a-f]{64}$/;
const TOKEN = /^[!-~]{1,4096}$/;

const INTERVAL_MS = 2_000;
const REQUEST_TIMEOUT_MS = 5_000;
const PASS_LIMIT = 25;
const SEED_LIMIT = 200;
// The most queued transitions one ledger may hold for this projection. It is a disk bound, not a delivery policy: the drain
// keeps the newest rows and drops the oldest, so one broken Board can never fill the pod's volume with an unbounded queue.
const OUTBOX_LIMIT = 5_000;
// A failed delivery is retried behind a local backoff (1s, 2s, 4s, ... and no longer than this). It is a pace, not a
// budget: the projection never gives up on a transition, because dropping one would leave the Board quietly wrong.
const MAX_BACKOFF_MS = 60_000;

// A host this pod can reach over plain HTTP: loopback, a cluster-local DNS name, or a private address range. Anything
// else must be HTTPS, so the bearer token never crosses a public network in the clear.
const CLUSTER_SUFFIXES = ['.localhost', '.svc', '.svc.cluster.local', '.cluster.local', '.internal'];
function clusterHost(hostname) {
  const host = hostname.toLowerCase();
  const bare = host.startsWith('[') ? host.slice(1, -1) : host;
  if (bare === 'localhost' || bare === '::1' || bare === '0:0:0:0:0:0:0:1') return true;
  if (/^f[cd][0-9a-f]*:/.test(bare)) return true; // IPv6 unique local (fc00::/7)
  if (CLUSTER_SUFFIXES.some(suffix => host === suffix.slice(1) || host.endsWith(suffix))) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  if (!v4) return false;
  const [a, b] = [Number(v4[1]), Number(v4[2])];
  if (v4.slice(1).some(part => Number(part) > 255)) return false;
  return a === 10 || a === 127 || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function endpoint(raw) {
  let url;
  try { url = new URL(raw); } catch { throw new Error('MANOLO_BOARD_TASK_URL must be an absolute http(s) URL.'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('MANOLO_BOARD_TASK_URL must be an http(s) URL.');
  }
  if (url.username !== '' || url.password !== '') throw new Error('MANOLO_BOARD_TASK_URL must not carry credentials.');
  if (url.search !== '' || url.hash !== '') throw new Error('MANOLO_BOARD_TASK_URL must be the endpoint alone, without a query or fragment.');
  if (url.pathname !== BOARD_ENDPOINT_PATH) {
    throw new Error(`MANOLO_BOARD_TASK_URL must end at ${BOARD_ENDPOINT_PATH}.`);
  }
  if (url.protocol === 'http:' && !clusterHost(url.hostname)) {
    throw new Error('MANOLO_BOARD_TASK_URL must use HTTPS unless it names a cluster-local host.');
  }
  // The canonical href: the URL the request will actually use, so nothing downstream can reinterpret it.
  return url.href;
}

// The Board is off unless an operator turns it on, and then it is exactly one owner. All three values are read as one:
// two of three is a half-configured mirror, which would either post somewhere unintended or file under a scope nobody
// asked for. The owner is a principal, never a list - the deployment chooses one exact scope, which is what makes the
// projection incapable of exporting another owner's Tasks.
export function readBoardConfig(env = {}) {
  const raw = [env.MANOLO_BOARD_TASK_URL, env.MANOLO_BOARD_TASK_TOKEN, env.MANOLO_BOARD_TASK_OWNER];
  const present = raw.filter(value => typeof value === 'string' && value !== '');
  if (present.length === 0) return undefined;
  if (present.length !== raw.length) {
    throw new Error('MANOLO_BOARD_TASK_URL, MANOLO_BOARD_TASK_TOKEN and MANOLO_BOARD_TASK_OWNER must be set together.');
  }
  const [url, token, owner] = raw;
  if (!TOKEN.test(token)) throw new Error('MANOLO_BOARD_TASK_TOKEN must be printable ASCII without spaces (at most 4096).');
  if (!isPrincipal(owner)) throw new Error('MANOLO_BOARD_TASK_OWNER must name one owner principal, not a list.');
  return Object.freeze({ url: endpoint(url), token, owner });
}

const iso = ms => new Date(ms).toISOString();
const canonicalTime = value => {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? iso(ms) : undefined;
};
const backoff = attempts => Math.min(2 ** Math.min(attempts - 1, 6) * 1_000, MAX_BACKOFF_MS);
const discard = async response => { try { await response?.body?.cancel?.(); } catch { /* nothing to release */ } };

// Open the projection for one derived scope and return its loop. Opening writes the outbox, the seed marker and the two
// triggers; a second open on the same ledger (a restart) keeps the undelivered rows it finds and re-creates the triggers,
// which is idempotent. Nothing here contacts the network: `start()` is what schedules the first pass, and no caller awaits
// it.
export function openBoardProjection({
  db, scope, config, fetch: fetchImpl = globalThis.fetch, now = Date.now,
  intervalMs = INTERVAL_MS, timeoutMs = REQUEST_TIMEOUT_MS, limit = PASS_LIMIT, seedLimit = SEED_LIMIT,
  outboxLimit = OUTBOX_LIMIT, onError = () => {},
} = {}) {
  if (typeof db?.exec !== 'function' || typeof db?.prepare !== 'function') {
    throw new TypeError('A Board projection needs the open ledger database');
  }
  if (typeof scope !== 'string' || !SCOPE.test(scope)) throw new TypeError('A Board projection needs one derived owner scope');
  if (typeof config?.url !== 'string' || typeof config?.token !== 'string') throw new TypeError('A Board projection needs its endpoint and token');
  if (typeof fetchImpl !== 'function') throw new TypeError('A Board projection needs fetch');

  db.exec(`
    CREATE TABLE IF NOT EXISTS task_board_outbox (
      seq INTEGER PRIMARY KEY,
      task_id TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS task_board_outbox_due ON task_board_outbox(next_at, seq);
    CREATE TABLE IF NOT EXISTS task_board_state (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL
    );
    DROP TRIGGER IF EXISTS task_board_status_insert;
    DROP TRIGGER IF EXISTS task_board_status_update;
    CREATE TRIGGER task_board_status_insert AFTER INSERT ON task_ledger
    WHEN NEW.scope = '${scope}'
    BEGIN
      INSERT INTO task_board_outbox(task_id, status, created_at) VALUES (NEW.id, NEW.status, NEW.updated_at);
    END;
    CREATE TRIGGER task_board_status_update AFTER UPDATE OF status ON task_ledger
    WHEN OLD.status IS NOT NEW.status AND NEW.scope = '${scope}'
    BEGIN
      INSERT INTO task_board_outbox(task_id, status, created_at) VALUES (NEW.id, NEW.status, NEW.updated_at);
    END;
  `);

  // Statements are prepared after the schema exists: one open creates the tables a second open reads.
  const seeded = db.prepare("SELECT 1 AS yes FROM task_board_state WHERE key='seeded'");
  const bindingRow = db.prepare("SELECT value FROM task_board_state WHERE key='binding'");
  const setState = db.prepare('INSERT INTO task_board_state(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  const clearOutbox = db.prepare('DELETE FROM task_board_outbox');
  const clearState = db.prepare('DELETE FROM task_board_state');
  const seedRun = db.prepare(`INSERT INTO task_board_outbox(task_id, status, created_at)
    SELECT id, status, updated_at FROM (
      SELECT id, status, updated_at FROM task_ledger WHERE scope=? ORDER BY updated_at DESC LIMIT ?
    ) ORDER BY updated_at`);
  // The queue is read in `seq` order without a due filter, and the pass stops at the first row that is not due: the head's
  // own schedule is what holds the rows behind it. `next_at = 0` is "due now", so a fresh row never blocks anything.
  const rowsHead = db.prepare(`SELECT seq, task_id, status, created_at, attempts, next_at FROM task_board_outbox
    ORDER BY seq LIMIT ?`);
  const rowAttempts = db.prepare('SELECT attempts FROM task_board_outbox WHERE seq=?');
  const dropRow = db.prepare('DELETE FROM task_board_outbox WHERE seq=?');
  const retryRow = db.prepare('UPDATE task_board_outbox SET attempts=attempts+1, next_at=? WHERE seq=?');
  // Keep the newest `outboxLimit` rows. `NULL` (fewer rows than the bound) deletes nothing, because `seq <= NULL` is not true.
  const pruneOutbox = db.prepare(`DELETE FROM task_board_outbox
    WHERE seq <= (SELECT seq FROM task_board_outbox ORDER BY seq DESC LIMIT 1 OFFSET ?)`);

  // The binding, and the one-time snapshot. The queue has no scope column, so it only means anything for the exact pair of
  // owner scope and endpoint that filled it: a boot that finds a different pair - or state from before the binding existed -
  // is a different projection on the same volume, and the previous owner's undelivered rows are not this one's to send.
  // Both decisions and the marker commit together, so a crash in between cannot leave half a queue behind.
  const desiredBinding = JSON.stringify({ scope, url: config.url });
  withImmediateTransaction(db, () => {
    if (bindingRow.get()?.value !== desiredBinding) {
      clearOutbox.run();
      clearState.run();
      setState.run('binding', desiredBinding);
    }
    // The snapshot is the difference between "enabled on a pod that already has a history" and "blank until the next Task
    // moves": the newest `seedLimit` Tasks of this owner are queued with the state they are in now, oldest first so the
    // outbox's sequence reads chronologically. The marker commits with it, so a restart re-sends nothing.
    if (seeded.get() === undefined) {
      seedRun.run(scope, seedLimit);
      setState.run('seeded', iso(now()));
    }
  });

  const shutdown = new AbortController();
  let timer;
  let started = false;
  let running;
  let stopped = false;
  // The consecutive-failure count is what keeps an outage to one log line per process: the first failed pass reports, the
  // passes behind it stay quiet, and the first successful delivery re-arms the report.
  let failing = 0;
  // The bound reports itself once per process: a queue that has outgrown `outboxLimit` is a fact an operator should see,
  // not one repeated on every pass for as long as the Board stays unreachable.
  let bounded = false;

  const report = error => { try { onError(error); } catch { /* a reporter cannot break the loop */ } };

  // Redirects are not followed, so the bearer only reaches the configured endpoint. Payload errors are permanent;
  // authentication failures, server errors and timeouts hold the queue until an operator or the server fixes them.
  async function deliver(payload) {
    const response = await fetchImpl(config.url, {
      method: 'POST',
      headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'manual',
      signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(timeoutMs)]),
    });
    await discard(response);
    if (response?.ok === true) return 'accepted';
    return [400, 413, 415, 422].includes(response?.status) ? 'invalid' : 'retry';
  }

  // One bounded pass: at most `limit` rows, one request at a time, and no request without a timeout. A row this build cannot
  // express - a Task id or status outside the receiver's grammar, or a timestamp it cannot canonicalise - is dropped rather
  // than retried forever, because no amount of retrying would make it valid. A failed delivery ends the pass, so the next
  // row cannot overtake it.
  async function pass() {
    if (running) return running;
    const current = (async () => {
      const result = { sent: 0, failed: 0, dropped: 0 };
      try {
        if (stopped) return result;
        // The disk bound, enforced by the drain and never by the ledger's write path: a stuck queue sheds its oldest rows
        // so the volume cannot fill, and the newest rows still describe where each Task recently was.
        if (outboxLimit > 0 && pruneOutbox.run(outboxLimit).changes > 0 && !bounded) {
          bounded = true;
          report(new Error(`The Board outbox exceeded ${outboxLimit} rows; the oldest transitions were dropped.`));
        }
        for (const row of rowsHead.all(limit)) {
          if (stopped) return result;
          // A row behind its backoff holds every row after it, so a pass before the head is due sends nothing at all: the
          // queue is FIFO and one transition can never overtake an earlier one.
          if (row.next_at > now()) break;
          const updatedAt = canonicalTime(row.created_at);
          if (!TASK_ID.test(row.task_id) || !STATUSES.has(row.status) || updatedAt === undefined) {
            dropRow.run(row.seq);
            result.dropped += 1;
            continue;
          }
          let outcome = 'retry';
          try { outcome = await deliver({ taskId: row.task_id, status: row.status, updatedAt }); } catch { /* retry */ }
          // A stop closes the ledger under us; the answer is not this pass's to record.
          if (stopped) return result;
          if (outcome === 'invalid') {
            dropRow.run(row.seq);
            result.dropped += 1;
            report(new Error('The Board permanently rejected a Task event; it was dropped.'));
            continue;
          }
          if (outcome === 'accepted') {
            dropRow.run(row.seq);
            result.sent += 1;
            failing = 0;
            continue;
          }
          const attempts = Number(rowAttempts.get(row.seq)?.attempts ?? row.attempts) + 1;
          retryRow.run(now() + backoff(attempts), row.seq);
          result.failed += 1;
          if (failing === 0) report(new Error('The Board endpoint did not accept a Task event.'));
          failing += 1;
          break;
        }
      } catch {
        // A ledger that is closed or locked is not the Board's answer; the rows stay queued and the next pass reads them.
      }
      return result;
    })();
    running = current;
    try { return await current; } finally { running = undefined; }
  }

  return {
    // Exposed for the tests and for an operator-triggered flush: the loop is the only caller in a worker.
    pass,
    start() {
      if (stopped || started) return;
      started = true;
      const beat = () => { void pass().catch(() => {}); };
      if (intervalMs > 0) {
        timer = setInterval(beat, Math.max(intervalMs, 20));
        timer.unref?.();
      }
      beat();
    },
    stop() {
      stopped = true;
      shutdown.abort();
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}

// Turning the projection off is an action, not the absence of one. Its triggers live in the ledger, so a worker that simply
// stops opening the projection would keep recording every transition of that scope into a queue nobody drains - the ledger
// would grow for a Board no longer configured. Clearing here removes the triggers, the queue and the binding marker
// together, so a later enable is a fresh start against the state the ledger is in now rather than a stale backlog.
// It writes nothing at all on a ledger that never enabled the projection, and it returns whether there was anything to
// clear: "off" stays free for a pod that never used the feature.
export function clearBoardProjection(db) {
  if (typeof db?.exec !== 'function' || typeof db?.prepare !== 'function') {
    throw new TypeError('Clearing a Board projection needs the open ledger database');
  }
  const present = db.prepare("SELECT 1 AS yes FROM sqlite_master WHERE name LIKE 'task_board%' LIMIT 1").get() !== undefined;
  if (!present) return false;
  withImmediateTransaction(db, () => {
    db.exec(`
      DROP TRIGGER IF EXISTS task_board_status_insert;
      DROP TRIGGER IF EXISTS task_board_status_update;
      DROP TABLE IF EXISTS task_board_outbox;
      DROP TABLE IF EXISTS task_board_state;
    `);
  });
  return true;
}
