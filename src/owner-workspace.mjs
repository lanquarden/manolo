/**
 * The delegated owner-workspace API: the worker's answer to `/v2/owner-workspace/...` - the sidebar counts, the Task
 * list, private branch pages and traces, one Inbox item's Markdown body and one picture that body names.
 *
 * This module is the *producer* half of `src/owner-workspace-contract.mjs`. It owns everything a delegated UI API needs
 * the pod to own - parsing the query, reading this owner's own state, and projecting it into the browser's shape and
 * caps - so that changing what the workspace shows is a change here plus a signed UI update, not a relay release.
 *
 * The worker keeps a deliberately tiny adapter for it: bearer authentication and the browser-owner check live in
 * `src/worker.mjs` (they are its principal model, not this API's), and everything after that is one call -
 *
 *     await ownerWorkspace.read({ route, params, method, query, owner })  ->  { status, body, headers? }
 *
 * or a `{ statusCode }` error the adapter maps to the worker's own error body. That interface is the stable part: the
 * internals below may change in place, the adapter should not have to.
 *
 * Two rules follow from being a contract:
 *
 *  - The owner is *asserted*, never parsed from the request, and the scope is derived here from the owner and this
 *    worker's agent. A route cannot name another owner's state, and a caller cannot see whether it exists.
 *  - Bounds are applied before the answer is built, so the wire never carries a longer row than the contract declares.
 *
 * The Inbox routes are where both rules have to hold twice over. The ids come from the path the *contract's* pattern
 * matched, the item comes from the one query parameter the contract declares, and the ledger resolves all three against
 * this owner's scope, this Task, this item and the item's own stored body before any bytes are encoded. A picture is
 * answered as a base64 envelope because the generic passthrough carries JSON; the envelope is bounded by the declared
 * caps before it is built, so a `413` cannot arrive one layer up as a body somebody has to truncate.
 */
import { BLUEPRINT_ID } from './work-blueprints.mjs';
import {
  OWNER_WORKSPACE_LIMITS as LIMITS, OWNER_WORKSPACE_METHOD, OWNER_WORKSPACE_ITEM_PARAM,
  OWNER_WORKSPACE_TASK_STATUSES,
} from './owner-workspace-contract.mjs';
import { boundedTaskPlan } from './plan-declaration.mjs';
import { PREVIEW_ASSET_MIMES } from './preview-image.mjs';
import { boundedInboxBody } from './inbox-body.mjs';
import { MAX_TASK_ITEMS, MAX_TASK_PROGRESS, TASK_STATUSES } from './view-limits.mjs';

const TASK_ID = /^[0-9a-f]{32}$/;
const isTaskId = value => typeof value === 'string' && TASK_ID.test(value);
const TASK_CURSOR = /^[0-9]{1,16}$/;
const ITEM_STATUSES = Object.freeze(['open', 'answered', 'declined', 'cancelled', 'fenced']);
// The waiting reasons (issue #99) are a closed set, because the workspace words each one differently and a value it does
// not know must not become a made-up hold. The bucket id is the shape the worker's own profile limits use.
const WAITING_REASONS = Object.freeze(['capacity', 'profile', 'retry']);
const PROFILE_ID = /^[a-z][a-z0-9-]{0,31}$/;
const isCount = value => Number.isSafeInteger(value) && value >= 0 && value <= LIMITS.slots;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const clipText = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : undefined;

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

// Why an eligible Task is not being admitted, as the ledger derived it for this read. It is forwarded only as a complete
// note: a reason is checked against the closed vocabulary, `capacity` and `profile` must carry both counts (and a bucket
// must be a profile id), and `retry` must carry a parseable time - because each of those *is* the claim the reason makes.
// A note that cannot prove its own reason is dropped whole rather than printed as somebody's explanation, and a row that
// carried no `waiting` at all keeps none, which is what a legacy worker answers.
function waitingRow(waiting) {
  if (!isObject(waiting) || !WAITING_REASONS.includes(waiting.reason)) return undefined;
  const used = isCount(waiting.used) ? waiting.used : undefined;
  const limit = isCount(waiting.limit) && waiting.limit >= 1 ? waiting.limit : undefined;
  const bucket = typeof waiting.profile === 'string' && PROFILE_ID.test(waiting.profile) ? waiting.profile : undefined;
  const retryAt = typeof waiting.retryAt === 'string' && waiting.retryAt.length <= LIMITS.timestamp &&
    !Number.isNaN(Date.parse(waiting.retryAt)) ? waiting.retryAt : undefined;
  if (waiting.reason === 'capacity') {
    if (used === undefined || limit === undefined) return undefined;
    return { reason: 'capacity', used, limit, ...(retryAt !== undefined && { retryAt }) };
  }
  if (waiting.reason === 'profile') {
    if (used === undefined || limit === undefined || bucket === undefined) return undefined;
    return { reason: 'profile', profile: bucket, used, limit, ...(retryAt !== undefined && { retryAt }) };
  }
  return waiting.reason === 'retry' && retryAt !== undefined ? { reason: 'retry', retryAt } : undefined;
}

// One Inbox item as a Task row carries it. `taskId` belongs to the Inbox list's shape rather than to a Task's own item
// rows, so it is passed through only when it is a Task id. The item's `title` is the whole visible item; its Markdown
// body is a read of its own and never part of a routine row.
function itemRow(item) {
  if (!isObject(item) || !isTaskId(item.id) || !['question', 'report'].includes(item.kind) ||
      typeof item.title !== 'string' || !ITEM_STATUSES.includes(item.status)) return undefined;
  return {
    id: item.id, ...(isTaskId(item.taskId) && { taskId: item.taskId }),
    kind: item.kind, title: item.title.slice(0, LIMITS.title), status: item.status,
    ...(typeof item.response === 'string' && { response: item.response.slice(0, LIMITS.input) }),
    ...(clipText(item.respondedAt, LIMITS.timestamp) !== undefined && { respondedAt: item.respondedAt.slice(0, LIMITS.timestamp) }),
    ...(clipText(item.deliveredAt, LIMITS.timestamp) !== undefined && { deliveredAt: item.deliveredAt.slice(0, LIMITS.timestamp) }),
    ...(clipText(item.createdAt, LIMITS.timestamp) !== undefined && { createdAt: item.createdAt.slice(0, LIMITS.timestamp) }),
  };
}

const HOLD_CODES = new Set(['repeated_refusal_hold', 'unexpected_stop_hold', 'context_overflow_hold']);
const HOLD_FAILURE_CLASS = /^[a-z][a-z0-9_]{0,39}$/;
function holdRow(hold) {
  if (!isObject(hold) || !HOLD_CODES.has(hold.code)) return undefined;
  if (typeof hold.failureClass !== 'string' || !HOLD_FAILURE_CLASS.test(hold.failureClass)) return undefined;
  if (!isCount(hold.attempts)) return undefined;
  const at = clipText(hold.at, LIMITS.timestamp);
  if (at === undefined || Number.isNaN(Date.parse(at))) return undefined;
  const reason = clipText(hold.reason, LIMITS.note);
  if (reason === undefined) return undefined;
  return { code: hold.code, reason, at, failureClass: hold.failureClass, attempts: hold.attempts,
    ...(Number.isSafeInteger(hold.epoch) && hold.epoch >= 0 && { epoch: hold.epoch }) };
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
    // The row's place in the tree (design A1, as the ledger projects it). A parent is named only by a verified 32-hex id,
    // its title is bounded like every other title, and the two totals are only read when they are real counts - a value
    // this API cannot check is dropped rather than forwarded as a number a template would draw.
    ...(isTaskId(row.parentTaskId) && {
      parentTaskId: row.parentTaskId,
      ...(typeof row.parentTaskTitle === 'string' && { parentTaskTitle: row.parentTaskTitle.slice(0, LIMITS.title) }),
    }),
    ...(row.isOrchestrator === true && { isOrchestrator: true }),
    ...(Number.isSafeInteger(row.childCount) && row.childCount >= 0 && {
      childCount: row.childCount,
      ...(Number.isSafeInteger(row.activeChildCount) && row.activeChildCount >= 0 && row.activeChildCount <= row.childCount &&
        { activeChildCount: row.activeChildCount }),
    }),
    // The one fact that explains a wait: why this eligible row is not being admitted, and what would release it. It is
    // optional like every flag above, so an older worker's row is complete without it.
    ...(() => { const waiting = waitingRow(row.waiting); return waiting === undefined ? {} : { waiting }; })(),
    ...(() => { const hold = holdRow(row.hold); return hold === undefined ? {} : { hold }; })(),
  };
}

const rowList = rows => rows.slice(0, LIMITS.tasks).map(taskListRow).filter(Boolean);

function detailItemRow(item) {
  const base = itemRow(item);
  if (!base) return undefined;
  return {
    ...base,
    ...(Array.isArray(item.choices) && { choices: item.choices }),
    ...(typeof item.offerRevision === 'string' && { offerRevision: item.offerRevision }),
    ...(typeof item.offerAuthor === 'string' && { offerAuthor: item.offerAuthor }),
    ...(Array.isArray(item.offerAudience) && { offerAudience: item.offerAudience }),
    ...(typeof item.supersededBy === 'string' && { supersededBy: item.supersededBy }),
    ...(isObject(item.decision) && { decision: item.decision }),
  };
}

export function taskDetailRow(row) {
  const summary = taskListRow(row);
  if (!summary) return undefined;
  const requested = row.blueprint?.catalogRevision;
  const blueprint = summary.blueprint && typeof requested === 'string' && /^[0-9a-f]{64}$/.test(requested)
    ? { ...summary.blueprint, catalogRevision: requested } : summary.blueprint;
  const items = Array.isArray(row.items) ? row.items.slice(0, MAX_TASK_ITEMS).map(detailItemRow).filter(Boolean) : [];
  const activeItem = detailItemRow(row.activeItem);
  const progress = Array.isArray(row.progress)
    ? row.progress.slice(0, MAX_TASK_PROGRESS).flatMap(note => (
      isObject(note) && typeof note.note === 'string' && typeof note.at === 'string'
        ? [{ note: note.note.slice(0, LIMITS.note), at: note.at.slice(0, LIMITS.timestamp) }]
        : []
    ))
    : [];
  const plan = row.plan !== undefined ? boundedTaskPlan(row.plan) : undefined;
  return {
    ...summary,
    ...(Array.isArray(row.permittedActions) && { permittedActions: row.permittedActions }),
    ...(blueprint && { blueprint }),
    input: clipText(row.input, LIMITS.input) ?? '',
    items,
    ...(activeItem && { activeItem }),
    progress,
    ...(plan !== undefined && { plan }),
  };
}

/**
 * The delegate itself. It is given the pod's own readers - the Task ledger, the Inbox question store - and the two facts
 * that make a scope: this worker's agent id and the store's own session-key derivation. It reads nothing else and holds
 * nothing: every call is scoped by the owner the caller asserted.
 */
export function createOwnerWorkspace({ ledger, inbox, agentId, sessionKey, activeOwners, branches, boardDispatch }) {
  const scopeOf = owner => sessionKey({ owner, agent: agentId });

  // The sidebar's counts: one aggregate over this owner's scope for each store this pod owns, so a count is a total for
  // the scope rather than the length of a bounded page. The Task counts come from the ledger (running work and work
  // waiting on the owner) and the Inbox counts from the ledger's open items visible to this viewer plus this owner's own
  // open questions.
  function counts(owner) {
    const scope = scopeOf(owner);
    const items = ledger.openItemCounts(scope, { viewer: owner, activeOwners });
    return {
      tasks: ledger.counts(scope, { viewer: owner, activeOwners }),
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
    const history = ledger.history(scope, { status, blueprint, text, cursor, viewer: owner, activeOwners });
    return {
      active: rowList(ledger.active(scope, Date.now(), { viewer: owner, activeOwners })),
      history: rowList(history.tasks),
      ...(typeof history.nextCursor === 'string' && TASK_CURSOR.test(history.nextCursor) && { historyCursor: history.nextCursor }),
      blueprints: ledger.blueprints(scope).filter(id => typeof id === 'string' && BLUEPRINT_ID.test(id)).slice(0, LIMITS.blueprints),
    };
  }

  function taskDetail(owner, params) {
    const scope = scopeOf(owner);
    const detail = ledger.get(scope, params.taskId, Date.now(), { viewer: owner, activeOwners });
    if (!detail) throw statusError(404, 'task not found');
    const projected = taskDetailRow(detail);
    if (!projected) throw statusError(404, 'task not found');
    const state = boardDispatch?.taskState(owner, params.taskId);
    if (state) projected.boardDispatch = state;
    return { task: projected };
  }

  // The item a body or asset read is about. It is the contract's one query parameter, and anything that is not exactly one
  // 32-hex value - missing, malformed, or sent twice with different values - is the same 404 as an item that is not this
  // owner's: a caller cannot tell a typo from a stranger's id, and no read has to decide which of two ids it meant.
  function itemParam(query) {
    const items = query?.getAll(OWNER_WORKSPACE_ITEM_PARAM) ?? [];
    if (items.length !== 1 || !isTaskId(items[0])) throw statusError(404, 'item not found');
    return items[0];
  }

  // One item's Markdown body: the text the Task child wrote, the version of the shape, and the ledger's own asset id for each
  // picture the text names, in the order it names them. The ledger applies the gate (scope, audience, membership, Task,
  // item, the stored value's own bounds and a source list that matches the Markdown), and the caps are applied again here so
  // the document that leaves this process is the one the contract declares.
  function body(owner, params, query) {
    const itemId = itemParam(query);
    const value = boundedInboxBody(ledger.inboxBody(scopeOf(owner), params.taskId, itemId, { viewer: owner, activeOwners }));
    if (!value) throw statusError(404, 'body not found');
    const document = { body: value };
    if (Buffer.byteLength(JSON.stringify(document), 'utf8') > LIMITS.bodyPayload) throw statusError(404, 'body not found');
    return document;
  }

  // One picture that this item's stored body names, as the JSON envelope the generic passthrough can carry: a type, the
  // two dimensions the ledger read from the header, the byte count and the bytes as base64. `inboxAsset` enforces scope,
  // audience, active membership, and retention before returning bytes.
  function asset(owner, params, query) {
    const itemId = itemParam(query);
    const picture = ledger.inboxAsset(scopeOf(owner), params.taskId, itemId, params.assetId, { viewer: owner, activeOwners });
    if (!picture || !PREVIEW_ASSET_MIMES.includes(picture.mime) || !Buffer.isBuffer(picture.data) ||
        picture.data.length === 0 || picture.data.length > LIMITS.previewAssetBytes ||
        !Number.isSafeInteger(picture.width) || !Number.isSafeInteger(picture.height)) {
      throw statusError(404, 'asset not found');
    }
    const data = picture.data.toString('base64');
    if (data.length > LIMITS.previewAssetEnvelope) throw statusError(404, 'asset not found');
    return { asset: { mime: picture.mime, width: picture.width, height: picture.height, bytes: picture.data.length, data } };
  }

  return {
    // The worker's one call into this API. A known route with the contract's method is answered; any other method on a
    // known route is a 405 that says which method is allowed, and an unknown route is a 404 - the adapter decides the
    // authentication and the owner, this decides the document. `params` are the ids the contract's own path pattern
    // matched; a route whose pattern matched nothing is not a route and never reaches here.
    read({ route, params = {}, method, query, owner }) {
      if (method !== OWNER_WORKSPACE_METHOD) {
        return { status: 405, headers: { allow: OWNER_WORKSPACE_METHOD }, body: { error: 'method not allowed' } };
      }
      if (route === 'branches' || route === 'branch-detail') {
        const before = query?.get('before') ?? undefined;
        if (query?.size && (route !== 'branches' || query.size !== 1 || !/^[1-9][0-9]{0,15}$/.test(before) ||
            !Number.isSafeInteger(Number(before)))) throw statusError(400, 'invalid branch page');
        return branches(scopeOf(owner), {
          entryId: params.entryId, before: before === undefined ? undefined : Number(before),
        }).then(body => body ? { status: 200, body } : { status: 404, body: { error: 'trace unavailable' } });
      }
      if (route === 'counts') return { status: 200, body: counts(owner) };
      if (route === 'tasks') return { status: 200, body: tasks(owner, query) };
      if (route === 'task-detail') return { status: 200, body: taskDetail(owner, params) };
      if (route === 'inbox-body') return { status: 200, body: body(owner, params, query) };
      if (route === 'inbox-asset') return { status: 200, body: asset(owner, params, query) };
      return { status: 404, body: { error: 'not found' } };
    },
  };
}
