/**
 * The delegated owner-workspace API contract: the two routes the worker owns and the exact browser-facing shapes it
 * answers them with. It is the only thing the worker's producer (`src/owner-workspace.mjs`) and every consumer (the
 * relay's passthrough, the workspace) need to agree on, so it declares routes, method, query vocabulary and wire caps,
 * and nothing else - no state, no data access, no HTTP.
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
 */
import { createHash } from 'node:crypto';
import { MAX_PREVIEW_FRAMES, MAX_PREVIEW_TITLE, PREVIEW_VERSION } from './inbox-preview.mjs';
import {
  MAX_TASK_INPUT, MAX_TASK_LIST, MAX_TASK_NOTE, MAX_TASK_PROMPT, MAX_TASK_SUMMARY, MAX_TASK_TITLE,
} from './view-limits.mjs';

export const OWNER_WORKSPACE_VERSION = 1;
export const OWNER_WORKSPACE_PREFIX = '/v1/owner-workspace';
export const OWNER_WORKSPACE_COUNTS_PATH = `${OWNER_WORKSPACE_PREFIX}/counts`;
export const OWNER_WORKSPACE_TASKS_PATH = `${OWNER_WORKSPACE_PREFIX}/tasks`;
// Both routes are reads. A method other than GET on a known route is a 405 with `allow: GET`; anything else under the
// prefix, including a body, is not part of the contract and is a 404.
export const OWNER_WORKSPACE_METHOD = 'GET';

// The History filter vocabulary the ledger already answers, plus `history` itself as the default. `active` is not one of
// them: the active list is its own field of the same document, so a Task can never appear in both arrays of one answer.
export const OWNER_WORKSPACE_TASK_STATUSES = Object.freeze(['history', 'done', 'failed', 'cancelled']);

// Every reader draws within these bounds. `tasks` bounds each array of the list document (the ledger's own active fence is
// the same number), `blueprints` bounds the catalog ids, `filterText` bounds the search text a caller may send, and the
// rest are the per-field caps the workspace renders.
export const OWNER_WORKSPACE_LIMITS = Object.freeze({
  tasks: MAX_TASK_LIST,
  blueprints: 32,
  title: MAX_TASK_TITLE,
  input: MAX_TASK_INPUT,
  prompt: MAX_TASK_PROMPT,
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
  previewVersion: PREVIEW_VERSION,
  previewFrames: MAX_PREVIEW_FRAMES,
  previewTitle: MAX_PREVIEW_TITLE,
});

// The list-only Task row, in the order the relay's `taskRowView(row)` produced it. These are exactly the fields the
// workspace renders from a list; the detail-only ones (`input`, `items`, `activeItem`, the progress notes array) are
// absent by construction, because this document is a list and a detail read is not part of this contract.
export const OWNER_WORKSPACE_TASK_ROW_FIELDS = Object.freeze([
  'id', 'title', 'status', 'scheduled', 'notBefore', 'createdAt', 'updatedAt', 'blueprint', 'profile', 'review',
  'handoff', 'finish', 'blocked', 'requiresPullRequest', 'originTurnId', 'outcome', 'failure', 'executionId',
  'abortPending', 'stopConfirmedAt', 'progress', 'inboxItem',
]);

// One frozen declaration, and a fingerprint derived from it: any edit to the shape changes the fingerprint, which is what
// makes "the version moved with the shape" checkable rather than promised.
const CONTRACT = deepFreeze({
  name: 'owner-workspace',
  version: OWNER_WORKSPACE_VERSION,
  prefix: OWNER_WORKSPACE_PREFIX,
  method: OWNER_WORKSPACE_METHOD,
  routes: { counts: OWNER_WORKSPACE_COUNTS_PATH, tasks: OWNER_WORKSPACE_TASKS_PATH },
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
export function ownerWorkspaceRoute(path) {
  if (path === OWNER_WORKSPACE_COUNTS_PATH) return 'counts';
  if (path === OWNER_WORKSPACE_TASKS_PATH) return 'tasks';
  return undefined;
}

export function isOwnerWorkspacePath(path) {
  return typeof path === 'string' && (path === OWNER_WORKSPACE_PREFIX || path.startsWith(`${OWNER_WORKSPACE_PREFIX}/`));
}
