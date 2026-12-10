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
//     succeeds. Ordering is preserved by stopping a pass at its first failure, so a later transition can never overtake an
//     earlier one; the backlog is bounded by the transitions a ledger can produce while the endpoint is unreachable, and
//     each Task contributes only one row per transition it actually made (a coalescing queue would risk applying an older
//     state after a newer one).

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
  intervalMs = INTERVAL_MS, timeoutMs = REQUEST_TIMEOUT_MS, limit = PASS_LIMIT, seedLimit = SEED_LIMIT, onError = () => {},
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
  const rowsDue = db.prepare(`SELECT seq, task_id, status, created_at, attempts FROM task_board_outbox
    WHERE next_at <= ? ORDER BY seq LIMIT ?`);
  const rowAttempts = db.prepare('SELECT attempts FROM task_board_outbox WHERE seq=?');
  const dropRow = db.prepare('DELETE FROM task_board_outbox WHERE seq=?');
  const retryRow = db.prepare('UPDATE task_board_outbox SET attempts=attempts+1, next_at=? WHERE seq=?');

  // The one-time snapshot. It is the difference between "enabled on a pod that already has a history" and "blank until the
  // next Task moves": the newest `seedLimit` Tasks of this owner are queued with the state they are in now, oldest first so
  // the outbox's sequence reads chronologically. The marker commits with it, so a restart re-sends nothing.
  if (seeded.get() === undefined) {
    withImmediateTransaction(db, () => {
      if (seeded.get() !== undefined) return;
      db.prepare(`INSERT INTO task_board_outbox(task_id, status, created_at)
        SELECT id, status, updated_at FROM (
          SELECT id, status, updated_at FROM task_ledger WHERE scope=? ORDER BY updated_at DESC LIMIT ?
        ) ORDER BY updated_at`)
        .run(scope, seedLimit);
      db.prepare("INSERT INTO task_board_state(key, value) VALUES('seeded', ?)").run(iso(now()));
    });
  }

  let timer;
  let started = false;
  let running;
  let stopped = false;
  // The consecutive-failure count is what keeps an outage to one log line per process: the first failed pass reports, the
  // passes behind it stay quiet, and the first successful delivery re-arms the report.
  let failing = 0;

  const report = error => { try { onError(error); } catch { /* a reporter cannot break the loop */ } };

  // One delivery. Any non-2xx answer is a failure for the same reason a network error is: the row stays queued, so a
  // receiver that is briefly unhealthy is not silently told a transition that never landed. Redirects are not followed
  // at all (`redirect: 'manual'`), so a bearer token can only ever reach the configured endpoint.
  async function deliver(payload) {
    const response = await fetchImpl(config.url, {
      method: 'POST',
      headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    await discard(response);
    return response?.ok === true;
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
        for (const row of rowsDue.all(now(), limit)) {
          if (stopped) return result;
          const updatedAt = canonicalTime(row.created_at);
          if (!TASK_ID.test(row.task_id) || !STATUSES.has(row.status) || updatedAt === undefined) {
            dropRow.run(row.seq);
            result.dropped += 1;
            continue;
          }
          let delivered = false;
          try { delivered = await deliver({ taskId: row.task_id, status: row.status, updatedAt }); } catch { delivered = false; }
          // A stop closes the ledger under us; the answer is not this pass's to record.
          if (stopped) return result;
          if (delivered) {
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
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}
