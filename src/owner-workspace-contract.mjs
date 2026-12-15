/**
 * The delegated owner-workspace API contract: the routes the worker owns and the exact browser-facing shapes it answers
 * them with. It is the only thing the worker's producer (`src/owner-workspace.mjs`) and every consumer (the relay's
 * passthrough, the workspace) need to agree on, so it declares routes, method, query vocabulary and wire caps, and
 * nothing else - no state, no data access, no HTTP.
 *
 * Rules for this file, because it is a contract and not an implementation detail:
 *
 *  - **v1 is backward compatible.** Within one `version`, changes may only be additive in a way every existing reader
 *    already tolerates: an optional field, a new allowed filter value that defaults away, a new route under the prefix.
 *    Removing a field, renaming one, changing its type, narrowing a cap or changing the meaning of a value is a breaking
 *    change and moves the version.
 *  - **A breaking change is a new version and a new fingerprint.** `OWNER_WORKSPACE_FINGERPRINT` is derived from this
 *    declaration, so editing the shape at all changes it; the version is what a reader must compare. A consumer pins the
 *    version it speaks and refuses a worker it does not recognise; it never guesses across a move.
 *  - **Apply the declared field caps in the projection.** These match the legacy list projection. The nested profile,
 *    review, handoff and finish records retain their existing shapes; the relay applies one byte limit to the whole
 *    document, including those records.
 *  - **Nothing internal crosses this boundary.** No ledger row, no `input`, no `items`, no scope, owner or agent key: the
 *    Task list is the browser's list. Internal rows are read through `/v1/tasks`, which stays the orchestrator's and the
 *    relay's own read and is not part of this contract.
 *
 * The Inbox body and its pictures are here for one reason: they are the browser reads that need **new routes** rather
 * than new fields, and a new route is what a relay's fixed route table used to make a deployment. Serving them under
 * this prefix means a worker can answer them to a relay that has never heard of them - the relay forwards a canonical
 * suffix and a re-serialized query, and only this file decides what those name. One shape, deliberately: a picture is one
 * JSON object carrying a bounded base64 envelope (`MAX_PREVIEW_ASSET_BYTES` of raster is 699 KiB encoded, under the
 * relay's generic 1 MiB cap), because the generic passthrough carries JSON and nothing else. Binary responses stay out of
 * it.
 */
import { createHash } from 'node:crypto';
import {
  INBOX_BODY_VERSION, MAX_INBOX_BODY_BYTES, MAX_INBOX_BODY_IMAGES, MAX_INBOX_BODY_PAYLOAD, MAX_INBOX_BODY_SOURCE,
} from './inbox-body.mjs';
import { MAX_PREVIEW_ASSET_BYTES } from './preview-image.mjs';
import {
  MAX_TASK_INPUT, MAX_TASK_LIST, MAX_TASK_NOTE, MAX_TASK_SUMMARY, MAX_TASK_TITLE,
} from './view-limits.mjs';

export const OWNER_WORKSPACE_VERSION = 2;
export const OWNER_WORKSPACE_PREFIX = '/v2/owner-workspace';
export const OWNER_WORKSPACE_COUNTS_PATH = `${OWNER_WORKSPACE_PREFIX}/counts`;
export const OWNER_WORKSPACE_TASKS_PATH = `${OWNER_WORKSPACE_PREFIX}/tasks`;
export const OWNER_WORKSPACE_TASK_DETAIL_PATH = `${OWNER_WORKSPACE_TASKS_PATH}/{taskId}`;
const BRANCHES_PATH = `${OWNER_WORKSPACE_PREFIX}/branches`;
const BRANCH_DETAIL_ROUTE = new RegExp(`^${BRANCHES_PATH}/([1-9][0-9]{0,15})$`);
const TASK_DETAIL_ROUTE = new RegExp(`^${OWNER_WORKSPACE_TASKS_PATH}/([0-9a-f]{32})$`);
// Every route is a read. A method other than GET on a known route is a 405 with `allow: GET`; anything else under the
// prefix, including a body, is not part of the contract and is a 404.
export const OWNER_WORKSPACE_METHOD = 'GET';

// The two Inbox routes. A Task id and an asset id are the ledger's own 32-hex ids, so a canonical path is all the relay
// has to be able to forward: no percent-decoding, no dot segment, no case folding. The item a picture or a body belongs to
// is a query parameter because the route depth the relay forwards is fixed at four segments, and the asset id needs the
// fourth.
export const OWNER_WORKSPACE_INBOX_PREFIX = `${OWNER_WORKSPACE_PREFIX}/inbox`;
// The item's Markdown body. It is a route of its own because it is a *read* of one item that a routine list or Task detail
// must not carry. The body names its images as Markdown sources (`![Chart](./charts/latency.png)`) and this route answers
// the ledger's own asset ids beside them; the pictures themselves are the asset route below, one at a time, and only a
// body's stored reference may name one.
export const OWNER_WORKSPACE_BODY_PATH = `${OWNER_WORKSPACE_INBOX_PREFIX}/{taskId}/body`;
export const OWNER_WORKSPACE_ASSET_PATH = `${OWNER_WORKSPACE_INBOX_PREFIX}/{taskId}/assets/{assetId}`;
// The whole query vocabulary of both routes: the Inbox item whose body is being read, or whose stored body names the
// picture. A missing, malformed or repeated value is the same 404 as an item that is not this owner's, so a caller cannot
// probe for one.
export const OWNER_WORKSPACE_ITEM_PARAM = 'item';
const BODY_ROUTE = new RegExp(`^${OWNER_WORKSPACE_INBOX_PREFIX}/([0-9a-f]{32})/body$`);
const ASSET_ROUTE = new RegExp(`^${OWNER_WORKSPACE_INBOX_PREFIX}/([0-9a-f]{32})/assets/([0-9a-f]{32})$`);

// The History filter vocabulary the ledger already answers, plus `history` itself as the default. `active` is not one of
// them: the active list is its own field of the same document, so a Task can never appear in both arrays of one answer.
export const OWNER_WORKSPACE_TASK_STATUSES = Object.freeze(['history', 'done', 'failed', 'cancelled']);

// Every reader draws within these bounds. `tasks` bounds each array of the list document (the ledger's own active fence is
// the same number), `blueprints` bounds the catalog ids, `filterText` bounds the search text a caller may send, and the
// rest are the per-field caps the workspace renders.
export const OWNER_WORKSPACE_LIMITS = Object.freeze({
  tasks: MAX_TASK_LIST,
  branchEntries: 50,
  blueprints: 32,
  title: MAX_TASK_TITLE,
  input: MAX_TASK_INPUT,
  note: MAX_TASK_NOTE,
  summary: MAX_TASK_SUMMARY,
  filterText: 120,
  cursorDigits: 16,
  // The remaining caps are the same ones the relay's projections applied to a forwarded row: text that is only validated
  // (never rendered whole), the timestamp fields, the Blueprint id and the origin turn id.
  text: 4000,
  timestamp: 40,
  blueprint: 64,
  originTurn: 128,
  // One raster, as base64, and the envelope that carries it. The byte cap is the ledger's own; the envelope is the exact
  // base64 expansion of it plus room for the four fields around it, and it stays under the relay's generic 1 MiB answer
  // cap, so a picture read is a document the passthrough already knows how to forward.
  previewAssetBytes: MAX_PREVIEW_ASSET_BYTES,
  previewAssetEnvelope: 4 * Math.ceil(MAX_PREVIEW_ASSET_BYTES / 3) + 512,
  // Match admission: a display field cannot narrow an existing worker's valid slot configuration.
  slots: Number.MAX_SAFE_INTEGER,
  // The Markdown body document: its version, the UTF-8 size of its text, how many pictures it may name, the length of one
  // source, and the whole serialized payload the route may answer. All five are the gate's own numbers, re-applied here so
  // the wire never carries a document the contract does not declare.
  bodyVersion: INBOX_BODY_VERSION,
  bodyBytes: MAX_INBOX_BODY_BYTES,
  bodyImages: MAX_INBOX_BODY_IMAGES,
  bodySource: MAX_INBOX_BODY_SOURCE,
  bodyPayload: MAX_INBOX_BODY_PAYLOAD,
});

// The list-only Task row, in the order the relay's `taskRowView(row)` produced it. These are exactly the fields the
// workspace renders from a list; the detail-only ones (`input`, `items`, `activeItem`, the progress notes array) are
// absent by construction, because this document is a list and a detail read is not part of this contract.
export const OWNER_WORKSPACE_TASK_ROW_FIELDS = Object.freeze([
  'id', 'title', 'status', 'scheduled', 'notBefore', 'createdAt', 'updatedAt', 'blueprint', 'profile', 'review',
  'handoff', 'finish', 'blocked', 'requiresPullRequest', 'originTurnId', 'outcome', 'failure', 'executionId',
  'abortPending', 'stopConfirmedAt', 'progress', 'inboxItem',
  // The hierarchy's additive fields (design A1). They are optional exactly as the flags above are: a row carries one only
  // when the ledger verified it, so an older worker's row is complete without them and no reader has to guess.
  'parentTaskId', 'parentTaskTitle', 'isOrchestrator', 'childCount', 'activeChildCount',
  // The waiting note (issue #99): why an eligible Task is not being admitted and what releases it. Optional like the flags
  // above - a working worker with no configured capacity, and every older worker, sends no such field.
  'waiting',
  // Durable hold (#96): optional summary when a Task is held after bounded recovery exhaustion.
  'hold',
]);

// One frozen declaration, and a fingerprint derived from it: any edit to the shape changes the fingerprint, which is what
// makes "the version moved with the shape" checkable rather than promised.
const CONTRACT = deepFreeze({
  name: 'owner-workspace',
  version: OWNER_WORKSPACE_VERSION,
  prefix: OWNER_WORKSPACE_PREFIX,
  method: OWNER_WORKSPACE_METHOD,
  routes: {
    counts: OWNER_WORKSPACE_COUNTS_PATH, tasks: OWNER_WORKSPACE_TASKS_PATH,
    taskDetail: OWNER_WORKSPACE_TASK_DETAIL_PATH,
    branches: BRANCHES_PATH, branchDetail: `${BRANCHES_PATH}/{entryId}`,
    inboxBody: `${OWNER_WORKSPACE_BODY_PATH}?${OWNER_WORKSPACE_ITEM_PARAM}={itemId}`,
    inboxAsset: `${OWNER_WORKSPACE_ASSET_PATH}?${OWNER_WORKSPACE_ITEM_PARAM}={itemId}`,
  },
  query: { [OWNER_WORKSPACE_ITEM_PARAM]: '32-hex Inbox item id', before: 'exclusive positive branch page entry id' },
  branches: {
    fields: ['branches', 'before'], row: ['entryId', 'executionId', 'status', 'publishedAt', 'summary'],
    statuses: ['published', 'cancelled'], detail: ['branch', 'entries', 'truncated'],
  },
  limits: OWNER_WORKSPACE_LIMITS,
  counts: Object.freeze({ tasks: Object.freeze(['running', 'paused']), inbox: Object.freeze(['questions', 'reports']) }),
  tasks: Object.freeze({
    statuses: OWNER_WORKSPACE_TASK_STATUSES,
    defaultStatus: 'history',
    row: OWNER_WORKSPACE_TASK_ROW_FIELDS,
    fields: Object.freeze(['active', 'history', 'historyCursor', 'blueprints']),
  }),
});

export const OWNER_WORKSPACE_CONTRACT = CONTRACT;
export const OWNER_WORKSPACE_FINGERPRINT = createHash('sha256').update(JSON.stringify(CONTRACT)).digest('hex');

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  for (const entry of Object.values(value)) deepFreeze(entry);
  return Object.freeze(value);
}

// The route a path names, or `undefined` for anything else. A consumer uses this both to decide precedence (the prefix
// is reserved and must be claimed before a static workspace handler sees it) and to know which document it is reading.
// The shape is `{ route, ...ids }`: the ids are the ones *this* fixed pattern matched, never a caller's own parse, and
// the producer is handed them rather than a path.
export function ownerWorkspaceRoute(path) {
  if (path === OWNER_WORKSPACE_COUNTS_PATH) return { route: 'counts' };
  if (path === OWNER_WORKSPACE_TASKS_PATH) return { route: 'tasks' };
  if (path === BRANCHES_PATH) return { route: 'branches' };
  const branch = BRANCH_DETAIL_ROUTE.exec(path);
  if (branch && Number.isSafeInteger(Number(branch[1]))) return { route: 'branch-detail', entryId: Number(branch[1]) };
  const taskDetail = TASK_DETAIL_ROUTE.exec(path);
  if (taskDetail !== null) return { route: 'task-detail', taskId: taskDetail[1] };
  const body = BODY_ROUTE.exec(path);
  if (body !== null) return { route: 'inbox-body', taskId: body[1] };
  const asset = ASSET_ROUTE.exec(path);
  if (asset === null) return undefined;
  return { route: 'inbox-asset', taskId: asset[1], assetId: asset[2] };
}

export function isOwnerWorkspacePath(path) {
  return typeof path === 'string' && (path === OWNER_WORKSPACE_PREFIX || path.startsWith(`${OWNER_WORKSPACE_PREFIX}/`));
}
