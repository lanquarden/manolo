/**
 * The delegated owner-workspace API: the worker's answer to `/v1/owner-workspace/...` - the sidebar counts, the Task
 * list, and the Inbox mockup preview's payload and one picture of it.
 *
 * This module is the *producer* half of `src/owner-workspace-contract.mjs`. It owns everything a delegated UI API needs
 * the pod to own - parsing the query, reading this owner's own state, and projecting it into the browser's shape and
 * caps - so that changing what the workspace shows is a change here plus a signed UI update, not a relay release.
 *
 * The worker keeps a deliberately tiny adapter for it: bearer authentication and the browser-owner check live in
 * `src/worker.mjs` (they are its principal model, not this API's), and everything after that is one call -
 *
 *     ownerWorkspace.read({ route, params, method, query, owner })  ->  { status, body, headers? }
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
 * The preview routes are where both rules have to hold twice over. The ids come from the path the *contract's* pattern
 * matched, the item comes from the one query parameter the contract declares, and the ledger resolves all three against
 * this owner's scope, this Task, this item and the item's own payload before any bytes are encoded. A picture is
 * answered as a base64 envelope because the generic passthrough carries JSON; the envelope is bounded by the declared
 * caps before it is built, so a `413` cannot arrive one layer up as a body somebody has to truncate.
 */
import { BLUEPRINT_ID } from './work-blueprints.mjs';
import {
  OWNER_WORKSPACE_LIMITS as LIMITS, OWNER_WORKSPACE_METHOD, OWNER_WORKSPACE_PREVIEW_ITEM_PARAM,
  OWNER_WORKSPACE_TASK_STATUSES,
} from './owner-workspace-contract.mjs';
import { PREVIEW_ASSET_MIMES } from './preview-image.mjs';
import { boundedInboxBody } from './inbox-body.mjs';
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
    // Additive, and only ever `true`: the item has a Markdown body of its own, readable through the body route. It is a fact
    // about the item rather than its text, so a list or a detail can offer "read more" without carrying a character of it, and
    // an item written before bodies existed simply says nothing.
    ...(item.hasBody === true && { hasBody: true }),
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

  // The item a preview or body read is about. It is the contract's one query parameter, and anything that is not exactly one
  // 32-hex value - missing, malformed, or sent twice with different values - is the same 404 as an item that is not this
  // owner's: a caller cannot tell a typo from a stranger's id, and no read has to decide which of two ids it meant.
  function itemParam(query, message) {
    const items = query?.getAll(OWNER_WORKSPACE_PREVIEW_ITEM_PARAM) ?? [];
    if (items.length !== 1 || !isTaskId(items[0])) throw statusError(404, message);
    return items[0];
  }
  const previewItem = query => itemParam(query, 'preview not found');

  // One item's mockup preview. The ledger is the authority on everything about it - this owner's scope, the Task, the
  // item, and a stored payload that still passes the contract's own gate (`storedInboxPreview`) - so a missing item, a
  // foreign one, an item with no preview and a payload written by an older build are the same answer: no preview.
  function preview(owner, params, query) {
    const itemId = previewItem(query);
    const value = ledger.inboxPreview(scopeOf(owner), params.taskId, itemId);
    if (!value) throw statusError(404, 'preview not found');
    return { preview: value };
  }

  // One item's Markdown body: the text the Task child wrote, the version of the shape, and the ledger's own asset id for each
  // picture the text names, in the order it names them. The ledger applies the gate (scope, Task, item, the stored value's own
  // bounds and a source list that matches the Markdown), and the caps are applied again here so the document that leaves this
  // process is the one the contract declares. Everything this API cannot answer is the same 404: a missing item, another
  // owner's item, an item without a body and a body that no longer passes the gate.
  function body(owner, params, query) {
    const itemId = itemParam(query, 'body not found');
    const value = boundedInboxBody(ledger.inboxBody(scopeOf(owner), params.taskId, itemId));
    if (!value) throw statusError(404, 'body not found');
    const document = { body: value };
    if (Buffer.byteLength(JSON.stringify(document), 'utf8') > LIMITS.bodyPayload) throw statusError(404, 'body not found');
    return document;
  }

  // One picture of that preview, as the JSON envelope the generic passthrough can carry: a type, the two dimensions the
  // ledger read from the header, the byte count and the bytes as base64. `inboxPreviewAsset` is the whole scoping
  // answer - the asset exists for this Task, this item's own payload names it, and it is still inside its review window -
  // so every other combination is one 404. The caps are re-applied here rather than trusted: a row that no longer fits
  // the declared envelope is not served, half-encoded or truncated.
  function previewAsset(owner, params, query) {
    const itemId = previewItem(query);
    const asset = ledger.inboxPreviewAsset(scopeOf(owner), params.taskId, itemId, params.assetId);
    if (!asset || !PREVIEW_ASSET_MIMES.includes(asset.mime) || !Buffer.isBuffer(asset.data) ||
        asset.data.length === 0 || asset.data.length > LIMITS.previewAssetBytes ||
        !Number.isSafeInteger(asset.width) || !Number.isSafeInteger(asset.height)) {
      throw statusError(404, 'preview image not found');
    }
    const data = asset.data.toString('base64');
    if (data.length > LIMITS.previewAssetEnvelope) throw statusError(404, 'preview image not found');
    return { asset: { mime: asset.mime, width: asset.width, height: asset.height, bytes: asset.data.length, data } };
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
      if (route === 'counts') return { status: 200, body: counts(owner) };
      if (route === 'tasks') return { status: 200, body: tasks(owner, query) };
      if (route === 'inbox-preview') return { status: 200, body: preview(owner, params, query) };
      if (route === 'inbox-body') return { status: 200, body: body(owner, params, query) };
      if (route === 'inbox-preview-asset') return { status: 200, body: previewAsset(owner, params, query) };
      return { status: 404, body: { error: 'not found' } };
    },
  };
}
