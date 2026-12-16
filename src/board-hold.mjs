// Joined dispatch only. The scheduler still owns every admission, including
// resumes. Only the stop commitment (never a reason, answer or ID) leaves here.
import { createHash } from 'node:crypto';

export function boardHolds({ ledger, transport, evidence, active, now, local, grant, scope, matchesInput }) {
  const { db } = ledger;
  const latest = db.prepare('SELECT * FROM board_hold WHERE task_id=? ORDER BY epoch DESC LIMIT 1');
  const offer = db.prepare(`SELECT i.status, r.receipt_id FROM task_inbox_items i
    LEFT JOIN task_inbox_receipts r ON r.receipt_id=i.receipt_id AND r.item_id=i.id
      AND r.task_id=i.task_id AND r.execution_id=? AND r.offer_revision=i.offer_revision
      AND r.status=i.status AND r.actor_kind='human' AND r.actor=i.responder_actor
      AND r.actor_kind=i.responder_kind AND r.response IS i.response AND r.choice_id IS i.choice_id
      AND r.created_at=i.responded_at
    WHERE i.task_id=? AND i.id=? AND i.offer_revision=? AND i.superseded_by IS NULL
      AND i.delivered_at IS NULL`);

  function read(record) {
    const row = latest.get(record.task_id);
    if (!row) return;
    const commitment = [record.decision, record.approval_hash, row.task_id, row.epoch, row.execution_id,
      row.submission_id, row.hold_epoch, row.code, row.item_id, row.revision];
    return { ...row, kind: row.code ? 'execution-hold' : 'awaiting-decision',
      reason: 'manolo.hold.v1:' + createHash('sha256').update(JSON.stringify(commitment)).digest('hex') };
  }

  // Check again after remote awaits. A queued status, a different offer on
  // the same wait anchor, or a fenced (withdrawn) receipt is not a decision.
  function matches(task, stop) {
    if (!task || !stop || task.id !== stop.task_id || task.execution_id !== stop.execution_id
        || task.scope !== scope || task.owner !== grant.owner || task.agent !== grant.agent
        || !matchesInput(task) || task.slot_held || task.abort_pending || task.admission_pending
        || !['queued', 'waiting'].includes(task.status)) return false;
    const queued = task.status === 'queued';
    if (stop.code) return task.admission_withdrawn === 1 && task.admitted_submission_id === null
      && task.execution_kind === 'start' && task.resume_item_id === null
      && (queued ? !!stop.released_at && !task.hold_code && task.hold_epoch === stop.hold_epoch + 1
        : !stop.released_at && task.hold_code === stop.code && task.hold_epoch === stop.hold_epoch);
    if (task.execution_kind !== 'resume' || task.resume_item_id !== stop.item_id || task.hold_code
        || task.hold_epoch !== stop.hold_epoch || task.admitted_submission_id !== stop.submission_id
        || task.admission_withdrawn) return false;
    const item = offer.get(stop.execution_id, task.id, stop.item_id, stop.revision);
    return queued ? !!stop.receipt_id && item?.receipt_id === stop.receipt_id && ['answered', 'declined'].includes(item.status)
      : !stop.receipt_id && item?.status === 'open';
  }

  // Only a negative exact lookup for an already answered offer is final.
  // Never turn a Pi exception (even a 403/404) into a Board denial.
  async function prove(record, stop) {
    const task = local(record);
    if (!active() || !matches(task, stop)) return false;
    let proof;
    try { proof = await evidence(task, stop); }
    catch { return false; }
    if (!active() || !matches(local(record), stop)) return false;
    if (proof === false && !stop.code && task.status === 'queued') {
      ledger.resumeUnavailable({ taskId: task.id, executionId: stop.execution_id, itemId: stop.item_id,
        reason: 'The execution this answer was for is no longer available; the Task was stopped.', now: now() });
    }
    return proof === true;
  }

  async function reconcile(record, stop, lease, state) {
    const current = () => active() && matches(local(record), stop);
    if (!await prove(record, stop) || !current()) return false;
    if (state === 'claimed') {
      if (stop.block_cursor) return false;
      await transport.block(lease, stop, current);
      return true;
    }
    if (stop.unblock_at !== null) {
      // No epoch precondition on unblock: never retransmit it. Even a crash
      // between reservation and send requires inspection if still blocked.
      if (state !== 'ready') return false;
      const cursor = await transport.inspectHold(stop, true);
      if (!current() || !cursor) return false;
      db.prepare('UPDATE board_hold SET unblock_cursor=? WHERE task_id=? AND epoch=?')
        .run(cursor, stop.task_id, stop.epoch);
      return true;
    }
    if (state !== 'blocked') return false;
    if (!stop.block_cursor) {
      const cursor = await transport.inspectHold(stop, false);
      if (!current() || !cursor) return false;
      db.prepare('UPDATE board_hold SET block_cursor=? WHERE task_id=? AND epoch=?')
        .run(cursor, stop.task_id, stop.epoch);
      stop.block_cursor = cursor;
    }
    if (local(record).status !== 'queued') return true;
    await transport.unblock(stop, () => current() && local(record).status === 'queued'
      && db.prepare(`UPDATE board_hold SET unblock_at=? WHERE task_id=? AND epoch=?
        AND block_cursor=? AND unblock_at IS NULL`).run(now(), stop.task_id, stop.epoch, stop.block_cursor).changes === 1);
    return true;
  }
  return { read, matches, prove, reconcile };
}
