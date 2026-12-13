// Child-wait state: the durable record that an Orchestrator Task yielded to work it started, and the one place that wakes
// it again. It is a boundary beside the ledger, not a second Task lifecycle: a waiting child-wait row is still a `waiting`
// Task, exactly like an Inbox park, and nothing here introduces a new status. What distinguishes them is the wait row and
// `resume_item_id IS NULL` - an Inbox park always names the item a response resolves.
//
// The two writes are deliberately split. `armChildWait` records the intent while the parent execution is *still* the
// running, admitted subscription; it never releases the claim lease, so the scheduler keeps asking Pi about the run that is
// about to end itself. `completeChildWait` is the watcher's write, made only after Pi reports that exact run settled: it
// either parks the Task (`waiting`, lease released, no resume item) or wakes it immediately when a pending parent event
// already exists. A child that finished before the park is never met by an unconditional park: it is either already a
// pending event, or the arm is refused.
//
// Waking freezes one FIFO event sequence on the parent row (`workflow_wake_seq`). Every retry reads that column and the wait
// row, so a lost acknowledgement can re-drive the same wake instead of selecting the next event. The later runtime slice
// derives its stable Pi request id from the frozen identity:
//
//   task-${taskId}-${executionId}-wake-${workflow_wake_seq}
//
// The outbox acknowledgement binds to an *admission*, not to this table: the runtime records the admission for the wake
// under the same execution, and an ack is only sound once that admission exists. Cancelling between wake and admission is
// safe because `beginAdmission` refuses a cancelled row; the pending event then remains owed rather than being stamped as
// delivered by a wake that never ran. The frozen sequence is overwritten only by a genuinely newer wake, so a replay of the
// same pending event (the same seq) can never produce a second wake for the current wait.
//
// A human Inbox park is the one waiting state this boundary must never move. The item on the row, or an open item under it,
// is a person's turn and not a child event's: `completeChildWait` refuses rather than waking over it, and refuses a row it
// finds already `waiting` unless that waiting is this wait's own park (`execution_kind='start'`, no resume item). Timestamps
// are the ledger's ISO strings, never raw epoch numbers, so a row written here reads like every other row in the store.
//
// The event API is not part of this slice. `pendingEvent` is an injected lookup - it receives `{ taskId, scope, executionId }`
// and returns the FIFO head as `{ seq }`, an array of candidates (the lowest positive `seq` wins), or nothing. Tests supply
// their own; the outbox producer remains the other slice's.
//
// **Announcing a visible change.** Two writes here move a Task the owner can read: the wake returns it to `queued`, and the
// park returns it to `waiting`. Both are announced on the `tasks` topic of the row's own owner, through the ledger's
// publisher, in the same transaction (so a rollback announces nothing and the notification happens after COMMIT). A wait
// that is only armed, a replay that answers the recorded wake, and every read announce nothing.

import { withImmediateTransaction } from './sqlite.mjs';
import { TASKS_TOPIC } from './worker-workspace-topics.mjs';

const TERMINAL = new Set(['done', 'failed', 'cancelled']);
const MAX_SCAN = 32;
const bad = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const identity = value => {
  if (value === undefined || value === null || value === '') return undefined;
  return String(value);
};
const pinnedSnapshot = text => {
  if (!text) return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
};
const asSeq = value => {
  const number = typeof value === 'number' ? value : (typeof value === 'string' && /^[0-9]+$/.test(value) ? Number(value) : NaN);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
};
const eventSeq = event => {
  if (event === undefined || event === null) return undefined;
  const candidates = Array.isArray(event) ? event : [event];
  let chosen;
  for (const candidate of candidates) {
    const seq = asSeq(candidate?.seq ?? candidate);
    if (seq !== undefined && (chosen === undefined || seq < chosen)) chosen = seq;
  }
  return chosen;
};

export function createChildWaits({ db, pendingEvent = () => undefined, publisher }) {
  // The ledger's publisher is the only thing that knows how to commit a bump and announce it after COMMIT. Without one (a
  // direct-store test) the writes still happen and simply record no revision change beyond what the caller does.
  const transaction = publisher ? publisher.transaction : run => withImmediateTransaction(db, run);
  const announce = scope => publisher?.bump(scope, TASKS_TOPIC);
  withImmediateTransaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS task_child_waits (
        task_id TEXT PRIMARY KEY NOT NULL,
        execution_id TEXT NOT NULL,
        submission_id TEXT NOT NULL,
        wait_key TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('armed','waiting','woken')),
        wake_seq INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS task_child_waits_state ON task_child_waits(state);
    `);
  });

  const row = db.prepare('SELECT * FROM task_ledger WHERE id=?');
  const wait = db.prepare('SELECT * FROM task_child_waits WHERE task_id=?');
  // The promotion scan is a rowid keyset, not the head of the table: the caller continues after the last row the previous
  // call looked at, so a run of quiet parks in front of an event delays it by at most one lap instead of forever.
  const scanAfter = db.prepare(`SELECT w.rowid AS rowid, w.*, t.scope AS scope FROM task_child_waits w
    JOIN task_ledger t ON t.id = w.task_id
    WHERE w.state='waiting' AND t.status='waiting' AND t.execution_id = w.execution_id
      AND t.resume_item_id IS NULL AND t.hold_code IS NULL AND t.finish_accepted_at IS NULL
      AND w.rowid > ?
    ORDER BY w.rowid LIMIT ?`);
  const unsavedChildren = db.prepare(`SELECT count(*) AS count FROM task_ledger
    WHERE scope=? AND parent_session_id=? AND status IN ('queued','running','waiting')`);
  const openInbox = db.prepare(`SELECT 1 AS open FROM task_inbox_items WHERE task_id=? AND status='open'`);
  // Process-local by design: a restart starts the lap over, and either way the ticks that follow make progress. It is
  // advanced only after the transaction commits, so a rolled-back lap is not remembered as examined.
  let promotionCursor = 0;

  const view = record => record && ({
    taskId: record.task_id,
    executionId: record.execution_id,
    submissionId: record.submission_id,
    key: record.wait_key,
    state: record.state,
    wakeSeq: record.wake_seq === null || record.wake_seq === undefined ? null : Number(record.wake_seq),
    createdAt: record.created_at,
    updatedAt: record.updated_at,
  });

  // The exact admission fence, read the same way the ledger reads it. An execution that withdrew its submission, or is
  // between authorisations, is not the writer this wait belongs to; silence is never agreement.
  function runningExact(task, executionId, submissionId) {
    if (!task) throw bad(404, 'Task not found');
    if (TERMINAL.has(task.status)) throw bad(409, 'Task is already terminal');
    if (task.status !== 'running') throw bad(409, 'Execution is not running');
    if (task.execution_id !== executionId) throw bad(409, 'Execution is no longer current');
    if ((task.admission_withdrawn ?? 0) === 1) throw bad(409, 'This execution has no admission to wait on');
    if ((task.admission_pending ?? 0) === 1) throw bad(409, 'An admission is in progress for this execution');
    const admitted = identity(task.admitted_submission_id);
    if (admitted === undefined) throw bad(409, 'This execution has not admitted a submission yet');
    if (identity(submissionId) !== admitted) throw bad(409, 'This child wait does not name the admitted submission');
    return admitted;
  }

  function pendingSeq(task, now) {
    return eventSeq(pendingEvent({ taskId: task.id, scope: task.scope, executionId: task.execution_id, now }));
  }

  // The wake itself: status returns to `queued` for a claim that reuses the SAME execution, and the chosen FIFO sequence is
  // frozen on the parent. `execution_kind='start'` and `resume_item_id=NULL` are what keep this out of the Inbox path: the
  // next run is a fresh run of the same child, not the delivery of an answer. The resume predicate is part of the write: a
  // row that has since taken an Inbox item is not this wake's to overwrite, even if a caller forgot to refuse it first.
  // A wake is visible (a waiting Task is queued again), so it announces `tasks` for the row's own owner.
  function wake(task, record, seq, now) {
    const stamp = new Date(now).toISOString();
    const changed = db.prepare(`UPDATE task_ledger SET status='queued', workflow_wake_seq=?, claim_at=NULL, claim_expires=NULL,
      next_at=0, resume_item_id=NULL, execution_kind='start', updated_at=?
      WHERE id=? AND status IN ('running','waiting') AND execution_id=? AND resume_item_id IS NULL AND hold_code IS NULL`)
      .run(seq, stamp, task.id, record.execution_id);
    if (changed.changes !== 1) throw bad(409, 'Task is no longer eligible to wake');
    db.prepare(`UPDATE task_child_waits SET state='woken', wake_seq=?, updated_at=? WHERE task_id=?`)
      .run(seq, stamp, task.id);
    announce(task.owner);
  }

  return {
    // Exact currently running subscription, pinned orchestrator, no accepted finish, and something to wait for: an
    // unfinished child, or an event already pending for the parent. A child that settled without leaving either is refused
    // here rather than parked forever - the caller still has its own run, and should read the child instead of yielding.
    armChildWait({ taskId, executionId, submissionId, key, now = Date.now(), pendingEvent: lookup } = {}) {
      if (typeof key !== 'string' || key.length === 0 || key.length > 128) throw bad(400, 'A child wait key is required');
      const lookupEvent = lookup ?? pendingEvent;
      const seqOf = task => eventSeq(lookupEvent({ taskId: task.id, scope: task.scope, executionId: task.execution_id, now }));
      return transaction(() => {
        const task = row.get(taskId);
        const admitted = runningExact(task, executionId, submissionId);
        if (pinnedSnapshot(task.blueprint_snapshot)?.orchestrator !== true) {
          throw bad(409, 'Only an orchestrator Task can wait on child work');
        }
        if (task.finish_accepted_at) throw bad(409, 'Finish was accepted; this execution cannot arm a child wait');
        const existing = wait.get(taskId);
        if (existing) {
          if (existing.wait_key === key) {
            // A replay answers the recorded wait, and only for the subscription that recorded it.
            if (existing.execution_id !== executionId || existing.submission_id !== admitted) {
              throw bad(409, 'This child wait key belongs to another execution');
            }
            return view(existing);
          }
          if (existing.state !== 'woken') throw bad(409, 'A child wait is already armed for this Task');
        }
        const session = identity(task.task_session_id);
        const children = session === undefined ? 0 : Number(unsavedChildren.get(task.scope, session)?.count ?? 0);
        const seq = seqOf(task);
        if (children === 0 && seq === undefined) {
          throw bad(409, 'This Task has no unfinished child Task and no pending event to wait for');
        }
        const createdAt = new Date(now).toISOString();
        db.prepare(`INSERT INTO task_child_waits(task_id,execution_id,submission_id,wait_key,state,wake_seq,created_at,updated_at)
          VALUES(?,?,?,?, 'armed', NULL, ?, ?)
          ON CONFLICT(task_id) DO UPDATE SET execution_id=excluded.execution_id, submission_id=excluded.submission_id,
            wait_key=excluded.wait_key, state='armed', wake_seq=NULL, created_at=excluded.created_at, updated_at=excluded.updated_at`)
          .run(taskId, executionId, admitted, key, createdAt, createdAt);
        return { ...view(wait.get(taskId)), unfinishedChildren: children };
      });
    },

    // The watcher's write, only after Pi reported this exact run settled. With no pending event the Task parks (`waiting`,
    // lease released, no resume item); with one it queues immediately under the frozen FIFO sequence. The submission is
    // named on every call, replays included, and a Task that holds a person's Inbox turn is refused rather than replaced.
    completeChildWait({ taskId, executionId, submissionId, now = Date.now(), pendingEvent: lookup } = {}) {
      const lookupEvent = lookup ?? pendingEvent;
      return transaction(() => {
        const task = row.get(taskId);
        if (!task) throw bad(404, 'Task not found');
        const record = wait.get(taskId);
        if (!record) throw bad(409, 'No child wait is armed for this Task');
        if (record.execution_id !== executionId) throw bad(409, 'This child wait belongs to another execution');
        const supplied = identity(submissionId);
        if (supplied === undefined) throw bad(409, 'A child wait completion must name its submission');
        if (supplied !== record.submission_id) {
          throw bad(409, 'This child wait belongs to another submission');
        }
        if (TERMINAL.has(task.status)) throw bad(409, 'Task is already terminal');
        // A human park outranks a child event in both directions: the resume slot names the item an answer resolves, and an
        // open item is the same fact before the row was rewritten. Neither is ever converted into a child wake.
        if (task.resume_item_id !== null && task.resume_item_id !== undefined) {
          throw bad(409, 'This Task is waiting on an Inbox item; a child wait cannot wake it');
        }
        if (openInbox.get(taskId)) {
          throw bad(409, 'This Task has an open Inbox item; a child wait cannot wake it');
        }
        if (task.hold_code) {
          throw bad(409, 'This Task is held; a child wait cannot wake it');
        }
        // A `waiting` row that is not this wait's own park belongs to somebody else - a stale armed row, a resume intent -
        // and silence about its origin is never permission to overwrite it.
        if (task.status === 'waiting' && (record.state !== 'waiting' || task.execution_kind !== 'start')) {
          throw bad(409, 'This Task is not waiting on a child wait');
        }
        // A replay answers the wake it already produced, never a newer event.
        if (record.state === 'woken' && record.wake_seq !== null) {
          return { state: 'queued', wakeSeq: Number(record.wake_seq), executionId: record.execution_id, taskId };
        }
        if (task.status === 'running') {
          runningExact(task, executionId, record.submission_id);
          if (task.finish_accepted_at) throw bad(409, 'Finish was accepted; this execution cannot wait on child work');
        } else if (task.status !== 'waiting' || task.execution_id !== executionId) {
          throw bad(409, 'Execution is no longer current');
        }
        const seq = eventSeq(lookupEvent({ taskId: task.id, scope: task.scope, executionId: task.execution_id, now }));
        if (seq !== undefined) {
          wake(task, record, seq, now);
          return { state: 'queued', wakeSeq: seq, executionId, taskId };
        }
        if (record.state === 'armed') {
          // Same status the Inbox uses, with no resume item: a response route cannot resolve this row, and a claim cannot
          // pick it until a pending event wakes it. The predicates repeat the fences above so the park itself can never
          // land on a row that took an item in the same transaction window. The park is a visible waiting state, so it is
          // announced - but only if the row it names was the row the update moved.
          const stamp = new Date(now).toISOString();
          const parked = db.prepare(`UPDATE task_ledger SET status='waiting', execution_kind='start', resume_item_id=NULL, context=NULL,
            claim_at=NULL, claim_expires=NULL, next_at=0, updated_at=? WHERE id=? AND status='running'`)
            .run(stamp, taskId);
          db.prepare(`UPDATE task_child_waits SET state='waiting', updated_at=? WHERE task_id=?`).run(stamp, taskId);
          if (parked.changes === 1) announce(task.owner);
        }
        return { state: 'waiting', wakeSeq: null, executionId, taskId };
      });
    },

    // A bounded reconciliation, not a poll of the model: only child-wait rows whose parent is already parked are candidates,
    // and each is woken only by the FIFO event its own lookup reports. The scan is a keyset lap: this call looks at at most
    // `limit` candidates starting after the previous lap's last rowid, wrapping once, so quiet parks cannot hide a later
    // event forever. Inbox parks, queued resumes and open rows have no wait row, so they can never be selected here.
    promoteChildWaits({ now = Date.now(), limit = 8, pendingEvent: lookup } = {}) {
      const lookupEvent = lookup ?? pendingEvent;
      const bounded = Math.min(Math.max(limit, 1), MAX_SCAN);
      const lap = transaction(() => {
        const head = scanAfter.all(promotionCursor, bounded);
        // The head runs off the end of the lap, so fill the remaining budget from the top: those rows are strictly below the
        // cursor and cannot repeat a row this call already looked at.
        const tail = head.length < bounded ? scanAfter.all(0, bounded - head.length) : [];
        const candidates = [...head, ...tail];
        const promoted = [];
        for (const record of candidates) {
          const task = row.get(record.task_id);
          if (!task || task.status !== 'waiting' || task.execution_id !== record.execution_id) continue;
          const seq = eventSeq(lookupEvent({ taskId: task.id, scope: task.scope, executionId: task.execution_id, now }));
          if (seq === undefined) continue;
          wake(task, record, seq, now);
          promoted.push({ taskId: task.id, executionId: record.execution_id, wakeSeq: seq });
        }
        const last = candidates[candidates.length - 1];
        return { promoted, cursor: last === undefined ? 0 : Number(last.rowid) };
      });
      promotionCursor = lap.cursor;
      return lap.promoted;
    },

    getChildWait(taskId) {
      return view(wait.get(taskId));
    },
  };
}
