/**
 * The delegated owner-workspace API: the worker's answer to `/v1/owner-workspace/{counts,tasks}`.
 *
 * This module is the *producer* half of `src/owner-workspace-contract.mjs`. It owns everything a delegated UI API needs
 * the pod to own - parsing the query, reading this owner's own state, and projecting it into the browser's shape and
 * caps - so that changing what the workspace shows is a change here plus a signed UI update, not a relay release.
 *
 * The worker keeps a deliberately tiny adapter for it: bearer authentication and the browser-owner check live in
 * `src/worker.mjs` (they are its principal model, not this API's), and everything after that is one call -
 *
 *     ownerWorkspace.read({ route, method, query, owner })  ->  { status, body, headers? }
 *
 * or a `{ statusCode }` error the adapter maps to the worker's own error body. That interface is the stable part: the
 * internals below may change in place, the adapter should not have to.
 *
 * Two rules follow from being a contract:
 *
 *  - The owner is *asserted*, never parsed from the request, and the scope is derived here from the owner and this
 *    worker's agent. A route cannot name another owner's state, and a caller cannot see whether it exists.
 *  - Bounds are applied before the answer is built, so the wire never carries a longer row than the contract declares.
 */
import { BLUEPRINT_ID } from './work-blueprints.mjs';
import {
  OWNER_WORKSPACE_LIMITS as LIMITS, OWNER_WORKSPACE_METHOD, OWNER_WORKSPACE_TASK_STATUSES,
} from './owner-workspace-contract.mjs';
import { TASK_STATUSES } from './view-limits.mjs';

const TASK_ID = /^[0-9a-f]{32}$/;
const isTaskId = value => typeof value === 'string' && TASK_ID.test(value);
const TASK_CURSOR = /^[0-9]{1,16}$/;
const ITEM_STATUSES = Object.freeze(['open', 'answered', 'declined', 'cancelled', 'fenced']);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const clipText = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : undefined;
// Non-empty, bounded text: the preview title is the one string a summary carries that a row did not bound itself.
const isText = value => typeof value === 'string' && value.length > 0 && value.length <= LIMITS.text && value.trim().length > 0;

const statusError = (statusCode, message) => Object.assign(new Error(message), { statusCode });

// The Task list filters, as the ledger's History read already understands them. `history` is the default, so a caller that
// sends no query gets terminal work rather than active work, and `status=active` is not accepted here because the active
// list is its own field of the same document.
export function parseTaskListQuery(query) {
  const status = query.get('status') ?? 'history';
  if (!OWNER_WORKSPACE_TASK_STATUSES.includes(status)) throw statusError(400, 'invalid status');
  const blueprint = query.get('blueprint') ?? undefined;
  if (blueprint !== undefined && !BLUEPRINT_ID.test(blueprint)) throw statusError(400, 'invalid blueprint');
  const text = query.get('text')?.slice(0, LIMITS.filterText) || undefined;
  const cursor = query.get('cursor') ?? undefined;
  if (cursor !== undefined && !TASK_CURSOR.test(cursor)) throw statusError(400, 'invalid cursor');
  return { status, blueprint, text, cursor };
}

// The item's mockup preview as a list carries it: a version, a frame count and an optional title. A version this build
// does not draw, a frame count outside the cap or a title that is not text means "no preview" rather than a partial one.
function previewSummary(value) {
  if (!isObject(value) || value.version !== LIMITS.previewVersion) return undefined;
  const { frames, title } = value;
  if (!Number.isSafeInteger(frames) || frames < 1 || frames > LIMITS.previewFrames) return undefined;
  if (title !== undefined && !isText(title)) return undefined;
  return { version: LIMITS.previewVersion, frames, ...(title !== undefined && { title: title.slice(0, LIMITS.previewTitle) }) };
}

// One Inbox item as a Task row carries it. `taskId` belongs to the Inbox list's shape rather than to a Task's own item
// rows, so it is passed through only when it is a Task id.
function itemRow(item) {
  if (!isObject(item) || !isTaskId(item.id) || !['question', 'report'].includes(item.kind) ||
      typeof item.prompt !== 'string' || !ITEM_STATUSES.includes(item.status)) return undefined;
  const preview = previewSummary(item.preview);
  return {
    id: item.id, ...(isTaskId(item.taskId) && { taskId: item.taskId }),
    kind: item.kind, prompt: item.prompt.slice(0, LIMITS.prompt), status: item.status,
    ...(typeof item.response === 'string' && { response: item.response.slice(0, LIMITS.input) }),
    ...(clipText(item.respondedAt, LIMITS.timestamp) !== undefined && { respondedAt: item.respondedAt.slice(0, LIMITS.timestamp) }),
    ...(clipText(item.deliveredAt, LIMITS.timestamp) !== undefined && { deliveredAt: item.deliveredAt.slice(0, LIMITS.timestamp) }),
    ...(preview && { preview }),
    ...(clipText(item.createdAt, LIMITS.timestamp) !== undefined && { createdAt: item.createdAt.slice(0, LIMITS.timestamp) }),
  };
}

// One Task row of the browser's list: the fields the workspace renders, bounded, and nothing else. A row that is not a
// Task this API can describe is dropped rather than half-sent, so a version skew cannot hand a template a value it would
// dereference.
export function taskListRow(row) {
  if (!isObject(row) || !isTaskId(row.id) || typeof row.title !== 'string' ||
      !TASK_STATUSES.includes(row.status) || typeof row.createdAt !== 'string') return undefined;
  const inboxItem = itemRow(row.inboxItem);
  return {
    id: row.id, title: row.title.slice(0, LIMITS.title), status: row.status, scheduled: row.scheduled === true,
    notBefore: clipText(row.notBefore, LIMITS.timestamp) ?? null, createdAt: row.createdAt.slice(0, LIMITS.timestamp),
    updatedAt: clipText(row.updatedAt, LIMITS.timestamp),
    ...(isObject(row.blueprint) && typeof row.blueprint.id === 'string' && {
      blueprint: { id: row.blueprint.id.slice(0, LIMITS.blueprint), revision: clipText(row.blueprint.revision, LIMITS.blueprint) },
    }),
    ...(isObject(row.profile) && typeof row.profile.id === 'string' && { profile: row.profile }),
    ...(isObject(row.review) && { review: row.review }),
    ...(isObject(row.handoff) && { handoff: row.handoff }),
    ...(isObject(row.finish) && { finish: row.finish }),
    ...(typeof row.blocked === 'string' && { blocked: row.blocked.slice(0, LIMITS.note) }),
    ...(row.requiresPullRequest === true && { requiresPullRequest: true }),
    ...(typeof row.originTurnId === 'string' && { originTurnId: row.originTurnId.slice(0, LIMITS.originTurn) }),
    ...(typeof row.outcome === 'string' && { outcome: row.outcome.slice(0, LIMITS.summary) }),
    ...(typeof row.failure === 'string' && { failure: row.failure.slice(0, LIMITS.summary) }),
    ...(isTaskId(row.executionId) && { executionId: row.executionId }),
    ...(row.abortPending === true && { abortPending: true }),
    ...(clipText(row.stopConfirmedAt, LIMITS.timestamp) !== undefined && { stopConfirmedAt: row.stopConfirmedAt.slice(0, LIMITS.timestamp) }),
    ...(typeof row.progress === 'string' && { progress: row.progress.slice(0, LIMITS.note) }),
    ...(inboxItem && { inboxItem }),
  };
}

const rowList = rows => rows.slice(0, LIMITS.tasks).map(taskListRow).filter(Boolean);

/**
 * The delegate itself. It is given the pod's own readers - the Task ledger, the Inbox question store - and the two facts
 * that make a scope: this worker's agent id and the store's own session-key derivation. It reads nothing else and holds
 * nothing: every call is scoped by the owner the caller asserted.
 */
export function createOwnerWorkspace({ ledger, inbox, agentId, sessionKey }) {
  const scopeOf = owner => sessionKey({ owner, agent: agentId });

  // The sidebar's counts: one aggregate over this owner's scope for each store this pod owns, so a count is a total for
  // the scope rather than the length of a bounded page. The Task counts come from the ledger (running work and work
  // waiting on the owner) and the Inbox counts from the ledger's open items plus this owner's own open questions.
  function counts(owner) {
    const scope = scopeOf(owner);
    const items = ledger.openItemCounts(scope);
    return {
      tasks: ledger.counts(scope),
      inbox: {
        questions: items.questions + inbox.openCount({ owner, agent: agentId }),
        reports: items.reports,
      },
    };
  }

  // The browser's Task list: active work and a filtered, paged History in one document. Terminal traffic can never crowd
  // active Tasks out of the view because the two are separate reads, and History is filtered and paged by the ledger
  // rather than by the browser.
  function tasks(owner, query) {
    const { status, blueprint, text, cursor } = parseTaskListQuery(query);
    const scope = scopeOf(owner);
    const history = ledger.history(scope, { status, blueprint, text, cursor });
    return {
      active: rowList(ledger.active(scope)),
      history: rowList(history.tasks),
      ...(typeof history.nextCursor === 'string' && TASK_CURSOR.test(history.nextCursor) && { historyCursor: history.nextCursor }),
      blueprints: ledger.blueprints(scope).filter(id => typeof id === 'string' && BLUEPRINT_ID.test(id)).slice(0, LIMITS.blueprints),
    };
  }

  return {
    // The worker's one call into this API. A known route with the contract's method is answered; any other method on a
    // known route is a 405 that says which method is allowed, and an unknown route is a 404 - the adapter decides the
    // authentication and the owner, this decides the document.
    read({ route, method, query, owner }) {
      if (method !== OWNER_WORKSPACE_METHOD) {
        return { status: 405, headers: { allow: OWNER_WORKSPACE_METHOD }, body: { error: 'method not allowed' } };
      }
      if (route === 'counts') return { status: 200, body: counts(owner) };
      if (route === 'tasks') return { status: 200, body: tasks(owner, query) };
      return { status: 404, body: { error: 'not found' } };
    },
  };
}
