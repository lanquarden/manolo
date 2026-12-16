// Offline #106 evidence only. Never openTaskStore: opening the worker store runs migrations.
import { closeSync, lstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TASK_STATUSES } from '../src/view-limits.mjs';
import { verifyBlueprintSnapshot } from '../src/work-blueprints.mjs';

function requireEvidence(ok) {
  if (!ok) throw new Error('incomplete evidence');
}

const named = value => typeof value === 'string' && value.trim() && !value.includes('\0');
const timestamp = value => named(value) && Number.isFinite(Date.parse(value));
const terminal = task => ['done', 'failed', 'cancelled'].includes(task.status);

// Accept only a standalone rollback-format export (SQLite VACUUM INTO). Even readOnly
// connections to WAL databases can create sidecars. Do not ignore or try to replay them.
function standalone(path) {
  requireEvidence(isAbsolute(path));
  const file = lstatSync(path);
  requireEvidence(file.isFile() && file.size >= 100);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    requireEvidence(!lstatSync(path + suffix, { throwIfNoEntry: false }));
  }
  const header = Buffer.alloc(100);
  const fd = openSync(path, 'r');
  try {
    requireEvidence(readSync(fd, header) === header.length && header[18] === 1 && header[19] === 1);
    const pageSize = header.readUInt16BE(16);
    requireEvidence(file.size === (pageSize === 1 ? 65536 : pageSize) * header.readUInt32BE(28));
  } finally {
    closeSync(fd);
  }
  return [file.dev, file.ino, file.size, file.mtimeMs, file.ctimeMs].join(':');
}

// A new-plan cutover has a much narrower question than legacy retirement. Never
// report "drained" for an empty worker, or infer anything about old delivery.
function planCutover(db, tables) {
  const columns = {
    task_plans: 'plan_id,origin_turn_id,declaration_hash',
    task_plan_steps: 'plan_id,step_key,task_id,gate_state,needs_json',
    task_plan_offers: 'offer_id,origin_turn_id,digest',
    task_plan_decisions: 'offer_id,decision,plan_id',
    shared_plan_filings: 'offer_id,instance,batch_id',
    shared_plan_links: 'instance,board_id,task_id',
  };
  let blocked = false;
  for (const [table, fields] of Object.entries(columns)) {
    requireEvidence(tables.some(t => t.name === table && t.type === 'table'));
    if (db.prepare(`SELECT ${fields} FROM ${table} LIMIT 1`).get()) blocked = true;
  }
  // Also defer a rollout during active work, pending aborts, open decisions or notice claims.
  if (db.prepare(`SELECT 1 FROM task_ledger WHERE status IS NULL OR status NOT IN ('done','failed','cancelled')
      OR abort_pending IS NOT 0 OR slot_held IS NOT 0
    UNION ALL SELECT 1 FROM task_notice_claims
    UNION ALL SELECT 1 FROM task_inbox_items WHERE status='open' LIMIT 1`).get()) blocked = true;
  return { scope: 'plan-cutover', status: blocked ? 'blocked' : 'no-plan-history' };
}

function inspect(db, cutover) {
  db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; BEGIN');
  const rows = sql => db.prepare(sql).iterate();
  const tables = db.prepare('PRAGMA main.table_list').all();
  const keys = {
    task_ledger: 'id', task_events: 'seq', task_child_waits: 'task_id', task_parent_receipts: 'seq',
    task_conversation_receipts: 'seq', task_notice_claims: 'seq', task_inbox_items: 'id', task_inbox_receipts: 'receipt_id',
  };
  for (const [table, key] of Object.entries(keys)) {
    requireEvidence(tables.some(t => t.name === table && t.type === 'table'));
    const columns = db.prepare(`PRAGMA main.table_xinfo(${table})`).all();
    const pk = columns.filter(c => c.pk);
    requireEvidence(pk.length === 1 && pk[0].name === key && !columns.some(c => c.hidden));
  }
  requireEvidence(db.prepare('PRAGMA integrity_check(1)').get().integrity_check === 'ok');
  requireEvidence(!db.prepare('PRAGMA foreign_key_check').get());

  if (cutover) return planCutover(db, tables);

  const blockers = {
    activeOrchestrators: 0, activeUnpinned: 0, legacyNameHints: 0, activeLegacyPins: 0, unknownPins: 0,
    activeChildren: 0, armedWaits: 0, parkedWaits: 0, frozenWakes: 0,
    parentOutcomes: 0, conversationOutcomes: 0, notices: 0, noticeClaims: 0,
    openItems: 0, pendingResumes: 0, aborts: 0,
  };
  const tasks = new Map();
  const sessions = new Map();
  for (const task of rows(`SELECT id, scope, owner, agent, status, execution_id, execution_kind, task_session_id,
    parent_session_id, blueprint_id, blueprint_revision, blueprint_snapshot, workflow_wake_seq,
    abort_pending, stop_confirmed_at, abort_reason, resume_item_id FROM task_ledger`)) {
    requireEvidence([task.id, task.scope, task.owner, task.agent].every(named) && !tasks.has(task.id));
    requireEvidence(TASK_STATUSES.includes(task.status) && [0, 1].includes(task.abort_pending));
    // A withdrawn offer can also leave a resume without an anchor. Do not infer drainage from that gap.
    requireEvidence(task.execution_kind === 'resume' ? named(task.resume_item_id)
      : task.execution_kind === 'start' && task.resume_item_id === null);
    tasks.set(task.id, task);
    if (task.task_session_id !== null) {
      requireEvidence(named(task.task_session_id) && !sessions.has(task.task_session_id));
      sessions.set(task.task_session_id, task);
    }
    requireEvidence(task.parent_session_id === null || named(task.parent_session_id));
    requireEvidence(task.status !== 'running' || named(task.execution_id));
    if (task.abort_pending) {
      requireEvidence(task.status === 'cancelled' && named(task.execution_id));
      blockers.aborts++;
    } else if (task.status === 'cancelled' && task.execution_id !== null) {
      requireEvidence(timestamp(task.stop_confirmed_at) && named(task.abort_reason));
    }
    if (task.blueprint_snapshot === null) {
      if (!terminal(task)) {
        blockers.activeUnpinned++;
        if (task.blueprint_id === 'orchestrator') blockers.legacyNameHints++;
      }
    } else {
      try {
        requireEvidence(named(task.blueprint_snapshot));
        const snapshot = JSON.parse(task.blueprint_snapshot);
        // Count the store's exact flag even on a historical pin the current verifier cannot prove.
        if (!terminal(task) && snapshot?.orchestrator === true) blockers.activeOrchestrators++;
        const pin = verifyBlueprintSnapshot(snapshot);
        requireEvidence(pin.id === task.blueprint_id && pin.revision === task.blueprint_revision);
        if (!terminal(task) && (pin.legacy === true || pin.tools === null)) blockers.activeLegacyPins++;
      } catch {
        blockers.unknownPins++;
      }
    }
    // Do not retain the instruction payload for the rest of the scan.
    delete task.blueprint_snapshot;
  }
  requireEvidence(tasks.size > 0);

  // The lineage partition is task-store's pendingParentEvent / conversationOutcome /
  // selectableNotice, without LIMIT, visibility filters, claim exclusion or retry clocks.
  for (const task of tasks.values()) {
    const parent = sessions.get(task.parent_session_id);
    if (!parent) continue;
    requireEvidence(parent !== task && parent.scope === task.scope && parent.owner === task.owner &&
      parent.agent === task.agent);
    task.parent = parent;
    if (!terminal(task)) blockers.activeChildren++;
  }

  const outcomes = new Map();
  const claims = new Set();
  for (const claim of rows('SELECT seq, turn FROM task_notice_claims')) {
    requireEvidence(named(claim.turn) && !claims.has(claim.seq));
    claims.add(claim.seq);
    blockers.noticeClaims++;
  }
  const itemEvents = new Map();
  for (const event of rows('SELECT seq, scope, task_id, kind, item_id, delivered_at, turn_id, submission_id FROM task_events')) {
    const task = tasks.get(event.task_id);
    requireEvidence(task && task.scope === event.scope && named(event.kind) && event.seq > 0);
    // A turn frozen before the partition can still own a claim on a now-excluded event.
    if (event.delivered_at === null) claims.delete(event.seq);
    if (event.kind === 'inbox') {
      requireEvidence(named(event.item_id) && !itemEvents.has(event.item_id));
      itemEvents.set(event.item_id, task);
    }
    if (event.kind === 'plan_handoff') {
      // Only a proven private source can substitute a terminal notice for a root
      // outcome. Do not add it to the set eligible for a Pi steer receipt.
      requireEvidence(!task.parent && task.status === 'done' && !task.outcome &&
        db.prepare(`SELECT 1 FROM task_plan_steps s
          JOIN task_plans p ON p.plan_id=s.plan_id
          JOIN task_plan_decisions d ON d.plan_id=p.plan_id AND d.decision='approve'
          JOIN task_plan_offers o ON o.offer_id=d.offer_id AND o.digest=d.digest AND o.handoff_notice=1
          JOIN task_plan_steps r ON r.plan_id=p.plan_id
          JOIN task_ledger t ON t.id=r.task_id AND t.review_source_id=s.task_id
          WHERE s.task_id=? AND p.board='private/plan' AND p.scope=? AND o.parent_session_id=?`)
          .get(task.id, task.scope, task.parent_session_id));
      task.outcome = event.seq;
    }
    if (event.kind === 'outcome') {
      requireEvidence(terminal(task) && !task.outcome && !outcomes.has(event.seq));
      task.outcome = event.seq;
      outcomes.set(event.seq, task);
      if (task.parent) continue;
      if (/^[1-9][0-9]{0,14}$/.test(task.parent_session_id)) {
        task.conversation = true;
        continue;
      }
    }
    if (['steer_applied', 'steer_expired', 'review'].includes(event.kind)) continue;
    if (task.parent && ['blocked', 'response'].includes(event.kind)) continue;
    if (event.delivered_at === null) {
      blockers.notices++;
    } else {
      requireEvidence(timestamp(event.delivered_at) && named(event.turn_id) && named(event.submission_id));
    }
  }
  requireEvidence(!claims.size);
  for (const receipt of rows('SELECT seq, parent_task_id, child_task_id, submission_id, created_at FROM task_parent_receipts')) {
    const child = outcomes.get(receipt.seq);
    requireEvidence(child?.parent && child.parent.id === receipt.parent_task_id && child.id === receipt.child_task_id &&
      named(receipt.submission_id) && timestamp(receipt.created_at) && !child.received);
    child.received = true;
  }
  for (const receipt of rows('SELECT seq, scope, task_id, conversation_id, submission_id, created_at FROM task_conversation_receipts')) {
    const task = outcomes.get(receipt.seq);
    requireEvidence(task?.conversation && task.id === receipt.task_id && task.scope === receipt.scope &&
      task.parent_session_id === receipt.conversation_id && task.received === undefined);
    requireEvidence(timestamp(receipt.created_at));
    requireEvidence(receipt.submission_id === null || named(receipt.submission_id));
    task.received = receipt.submission_id !== null; // NULL is a deferral.
  }

  for (const wait of rows('SELECT task_id, execution_id, submission_id, state, wake_seq FROM task_child_waits')) {
    const task = tasks.get(wait.task_id);
    requireEvidence(task && !task.wait && named(wait.execution_id) && named(wait.submission_id));
    requireEvidence(wait.execution_id === task.execution_id);
    task.wait = wait;
    if (wait.state === 'woken') {
      const child = outcomes.get(wait.wake_seq);
      requireEvidence(child?.parent === task);
      if (!terminal(task)) {
        if (task.workflow_wake_seq === null) requireEvidence(child.received);
        else requireEvidence(task.workflow_wake_seq === wait.wake_seq && !child.received);
      }
    } else {
      requireEvidence(['armed', 'waiting'].includes(wait.state) && wait.wake_seq === null);
      if (!terminal(task)) {
        if (wait.state === 'armed') blockers.armedWaits++;
        else blockers.parkedWaits++;
      }
    }
  }
  const receipts = new Map();
  for (const receipt of rows('SELECT receipt_id, item_id, task_id, offer_revision, status FROM task_inbox_receipts')) {
    requireEvidence(named(receipt.receipt_id));
    receipts.set(receipt.receipt_id, receipt);
  }
  for (const item of rows('SELECT id, task_id, status, delivered_at, receipt_id, offer_revision FROM task_inbox_items')) {
    if (item.receipt_id !== null) {
      const receipt = receipts.get(item.receipt_id);
      requireEvidence(receipt?.item_id === item.id && receipt.task_id === item.task_id &&
        receipt.status === item.status && receipt.offer_revision === item.offer_revision);
      receipts.delete(item.receipt_id);
    } else {
      requireEvidence(['open', 'cancelled'].includes(item.status));
    }
    const task = tasks.get(item.task_id);
    requireEvidence(task && named(item.id) && ['open', 'answered', 'declined', 'cancelled', 'fenced'].includes(item.status));
    requireEvidence(itemEvents.get(item.id) === task);
    itemEvents.delete(item.id);
    if (item.status === 'open') blockers.openItems++;
    if (['answered', 'declined'].includes(item.status) && item.delivered_at === null) {
      // A closed Task cannot consume a lost answer; leave it for operator review, never replay.
      if (terminal(task)) blockers.pendingResumes++;
      else requireEvidence(task.resume_item_id === item.id);
    } else if (item.delivered_at !== null) {
      requireEvidence(timestamp(item.delivered_at));
    }
    if (task.resume_item_id === item.id) {
      task.hasItem = true;
      if (item.status !== 'open') blockers.pendingResumes++;
    }
  }

  requireEvidence(!itemEvents.size && !receipts.size);
  let unreceivedAfterParentClosed = 0;
  for (const task of tasks.values()) {
    requireEvidence(!terminal(task) || task.outcome);
    requireEvidence(task.resume_item_id === null || task.hasItem);
    if (task.workflow_wake_seq !== null) {
      requireEvidence(task.wait?.wake_seq === task.workflow_wake_seq);
      if (!terminal(task)) blockers.frozenWakes++;
    }
    if (task.conversation && !task.received) blockers.conversationOutcomes++;
    if (task.parent && task.outcome && !task.received) {
      if (terminal(task.parent)) unreceivedAfterParentClosed++;
      else blockers.parentOutcomes++;
    }
  }
  const blocked = Object.values(blockers).some(Boolean) || unreceivedAfterParentClosed > 0;
  return { status: blocked ? 'blocked' : 'none-observed', tasks: tasks.size, blockers, unreceivedAfterParentClosed };
}

function report(path, cutover) {
  const before = standalone(path);
  const db = new DatabaseSync(path, { readOnly: true, enableDoubleQuotedStringLiterals: false });
  try {
    const result = inspect(db, cutover);
    requireEvidence(standalone(path) === before);
    return result;
  } finally {
    db.close();
  }
}

const cutover = process.argv[2] === '--plan-cutover';
try {
  requireEvidence(process.argv.length === (cutover ? 4 : 3));
  const result = report(process.argv.at(-1), cutover);
  console.log(JSON.stringify({ ...result, authorizesDeletion: false }));
  process.exitCode = result.status === 'blocked' ? 1 : 0;
} catch {
  // Neither paths, SQLite diagnostics nor pin parser errors belong in operator evidence.
  console.log(JSON.stringify({ ...(cutover && { scope: 'plan-cutover' }), status: 'unavailable', authorizesDeletion: false }));
  process.exitCode = 2;
}
