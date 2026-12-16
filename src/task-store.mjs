import { createHash, randomBytes } from 'node:crypto';
import { computeOfferRevision, validateInboxChoices, validateOfferAudience } from './inbox-decision.mjs';
import { githubRepository, validatePullRequestEvidence } from './github-policy.mjs';
import { isPrincipal } from './principal.mjs';
import {
  INBOX_BODY_VERSION, MAX_INBOX_BODY_BYTES, MAX_INBOX_BODY_IMAGES, MAX_INBOX_BODY_PAYLOAD, MAX_INBOX_BODY_SOURCE,
  inboxBodyImageRefs, normaliseInboxBody, storedInboxBody,
} from './inbox-body.mjs';
import {
  MAX_PREVIEW_TASK_ASSETS, MAX_PREVIEW_TASK_BYTES, PREVIEW_ASSET_SWEEP_MS, PREVIEW_ASSET_TTL_MS,
  PREVIEW_ASSET_UNATTACHED_TTL_MS, normalisePreviewAsset, validPreviewAssetId,
} from './preview-image.mjs';
import { INBOX_TOPIC, TASKS_TOPIC, WORKER_WORKSPACE_TOPICS } from './worker-workspace-topics.mjs';
import { bindRevisionPublisher, openRevisions } from './workspace-revisions.mjs';
import { createChildWaits } from './task-wait.mjs';
import { MAX_PENDING_STEERS, MAX_STEER_TEXT, MAX_STEERS_PER_MINUTE, steerSource } from './task-steer.mjs';
import { withSavepoint } from './sqlite.mjs';
import { bindSharedDispatch, verifiedPlanLinks } from './shared-plan.mjs';
import { createProfileHealth } from './profile-health.mjs';
import {
  TASK_STATUSES, REVIEW_VERDICTS, REVIEW_VERDICT_UNSTATED, MAX_TASK_TITLE as MAX_TITLE, MAX_TASK_INPUT as MAX_INPUT,
  MAX_TASK_NOTE as MAX_NOTE, MAX_TASK_SUMMARY as MAX_SUMMARY, MAX_TASK_LIST as MAX_LIST,
  MAX_TASK_ITEMS as MAX_ITEMS, MAX_TASK_PROGRESS as MAX_PROGRESS,
} from './view-limits.mjs';
import {
  digestOf, evaluateDependencies, evaluateOutcomeConditions, materializeReviewBinding, planDeclarationDigest,
  PLAN_FILING_ACTION, preparePlanFiling, preparePlanFilingForDecision, resolvePlanFilingExecution,
} from './plan-declaration.mjs';

export { TASK_STATUSES, REVIEW_VERDICTS, REVIEW_VERDICT_UNSTATED } from './view-limits.mjs';

// The durable Task ledger, and the only owner of Task state (design §4/S2). The pod holds it: a Task keeps its identity
// through queuing, one execution at a time, pauses for a person, and a terminal outcome. The scheduler is local
// (`src/task-loop.mjs`), so every obligation here is a row read in this database rather than an RPC another process has to
// survive: a claim commits the execution identity *and* the fact that an admission is owed, a block commits its reason and
// re-opens that same obligation, a cancellation commits its tombstone and leaves an abort debt, and a claim lease is what
// decides which live execution the tick has to ask Pi about. Nothing in this file reads `Date.now()`: every mutator takes
// `now`, so a crash test can own the clock.
const TERMINAL = new Set(['done', 'failed', 'cancelled']);
const MAX_CONTEXT = 4000;
const MAX_NOTICES = 8;
// The Inbox's closed half is a *recent* record, not a history: it is a bounded group under the open list, so its cap is
// smaller than the open list's and it never grows with the ledger.
const MAX_RESOLVED_ITEMS = 10;
// The claim lease: how long one claim is presumed to cover an execution that has not been read back yet. It is not
// evidence of death (design §11 D5). The tick reads every live submission and renews the lease of one Pi still holds; only
// an execution whose submission is genuinely gone is reclaimed, and even then only Pi's own abort answer may authorise a
// new submission. A value this long outlives a slow tool call without ever being the thing that decides.
const CLAIM_LEASE_MS = 120_000;
// How many eligible candidates one capacity-aware claim reads at a time while it looks past profile buckets that are full.
// It bounds one read, not the queue: an eligible Task behind any number of full buckets is still found by the next batch.
const CLAIM_CANDIDATE_BATCH = 32;
// How many children of one parent may be *active* - queued or running - at once (the fan-out cap). Delegation is one level
// deep by construction, so what this closes is the shape the ledger could not previously refuse: a parent that creates its
// children one at a time and waits after each. The cap is a refusal at creation, never a queue nobody is told about - the
// (N+1)th create is refused with `code:'fan_out_cap'`, and the tool that asked is told the cap and the legal moves in the
// same turn. `waiting` children are deliberately not counted: a child parked on a person's answer consumes no run, and
// counting it would let one slow question freeze a whole fan-out. It is the `maxActiveChildren` option of
// `openTaskStore`, defaulting here, so a caller that needs a different number says so once, at the boundary.
export const MAX_ACTIVE_CHILDREN = 2;
// Execution slots are a different question from fan-out: the cap above is how much one parent may fan out, and this is how
// many background Task executions this worker runs at once across every Conversation and every joined Board (issue #99).
// Consent to a plan is not a reservation of one slot per entry, so the plan may be filed whole while `claim` admits only
// what fits. It is off unless the boundary says so (`openTaskStore(db, { maxRunningTasks })`), and it is deliberately not
// the profile breaker: a cooling profile still skips at dispatch, one probe at expiry, exactly as before. A profile limit
// (`maxRunningTasksByProfile`) reserves room inside the total under the precedence
// `capacityBucket` reads, with `DEFAULT_PROFILE_BUCKET` covering unprofiled and unnamed rows.
//
// A slot is a *row fact*, `slot_held`, not a count derived from status: a claim takes it, a park, a finish, a lost
// execution, a confirmed submission withdrawal and a confirmed stop give it back, and a cancellation keeps it only when the
// stop may still be for something live. Reserving it explicitly is what lets a confirmed withdrawn cooldown hand its slot
// back without pretending the execution ended, and what makes reacquisition atomic before a retry or a legacy assignment's
// resolved profile is charged to the right bucket.
const CAPACITY_RETRY_MS = 5_000;
// Pi's own terminal submission statuses. A branch reservation is released only by one of these for the exact submission it
// bound, because a slot handed back by anything else - an expiry, a local cancellation, a guess - would admit work beside an
// execution nobody has proved ended. Pi reports a stopped submission as `unanswered`; `done` is the answered terminal one.
const TERMINAL_PI_SUBMISSION = new Set(['done', 'unanswered']);
// How long a child its parent left behind may still be live before `orphans()` reports it as past its deadline. It is a
// threshold for one read and nothing else: no Task is failed, cancelled or re-driven because of it, and a longer-lived
// child is not wrong - it is *reported*, which is what the ledger could not do before.
export const ORPHAN_DEADLINE_MS = 15 * 60_000;
// The failure codes this ledger writes: a closed set of short tokens, because the column exists to be counted and
// compared. `failure` stays the sentence a reader recognises and the code is the category behind it.
//
//   * `missing_finish`  - the Task ended, after its one corrective turn, without a `finish` the ledger accepted;
//   * `finish_rejected` - a `finish` was attempted in this execution and refused, and the Task ended anyway;
//   * `worker_lost`     - the execution this row recorded is not this worker's any more (reclaimed, superseded, unbound);
//   * `workspace_lost`  - the execution kept losing its Task workspace and was not resumed;
//   * `execution_lost`  - an Inbox answer had no execution left to reach.
//
// A model failure records the classifier's own kind instead (`quota_exhausted`, `transient`, `permanent`, `unknown` -
// `src/model-retry.mjs`), and a definitive start refusal records its own reason code (`another_execution_current`,
// `unknown_blueprint`, ...). Every value matches `FAILURE_CODE`; the three termination modes above are distinct rows, so
// "never finished", "finished and was refused" and "the worker died" are never conflated.
export const FAILURE_CODES = Object.freeze({
  missingFinish: 'missing_finish',
  finishRejected: 'finish_rejected',
  workerLost: 'worker_lost',
  workspaceLost: 'workspace_lost',
  executionLost: 'execution_lost',
});
// Durable hold codes (#96 bounded recovery): a Task enters `waiting` with `hold_code` set and `slot_held=0` so it
// never consumes execution capacity and never silently retries until the owner explicitly releases the hold or cancels.
export const HOLD_CODES = Object.freeze({
  repeatedRefusal: 'repeated_refusal_hold',
  unexpectedStop: 'unexpected_stop_hold',
  contextOverflow: 'context_overflow_hold',
});
const VALID_HOLD_CODES = new Set(Object.values(HOLD_CODES));
export const PERMITTED_HOLD_ACTIONS = Object.freeze(['release_hold', 'cancel']);
// The column's shape - and the shape of every code above and every kind `classifyGenerationFailure` returns.
const FAILURE_CODE = /^[a-z][a-z0-9_]{0,39}$/;
// A review's verdict is a closed set, because `review_verdict` exists to be counted rather than read: a reviewer that says
// "looks fine, ship it" in prose is a sentence nobody can group by. The three values are the only ones this ledger
// accepts, and the tool that writes one offers exactly them (`src/task-tools.mjs`, `finish`).
//
//   * `go`            - the reviewed commit is acceptable as it stands;
//   * `go_with_nits`  - acceptable, with remarks that need not hold up the merge;
//   * `no_go`         - not acceptable: something must change before this commit is taken.
//
// `unstated` is the fallback and is never asked for: a review that finished before this column existed, a review whose
// reviewer said nothing, and any value this build does not recognise all read as it. That is what makes the column
// additive in both directions - a legacy row answers a group-by, and an unknown stored value cannot be mistaken for a
// verdict somebody gave.
const reviewVerdict = value => (REVIEW_VERDICTS.includes(value) ? value : REVIEW_VERDICT_UNSTATED);
// A verdict that arrives from a caller must be one of the three: an unrecognised value is refused rather than stored, so a
// typo cannot become a fourth category. Absence is not an error - it is recorded as `unstated` for a review.
const verdictIn = value => {
  if (value === undefined || value === null || value === '') return undefined;
  if (!REVIEW_VERDICTS.includes(value)) throw bad(400, `A review verdict must be one of ${REVIEW_VERDICTS.join(', ')}`);
  return value;
};
// The review's identity, keyed on the source Task and the exact commit it handed off. Both halves are recorded on the row
// when the review is created - before any dispatch, and never re-read from the source afterwards - so a later move of the
// branch cannot make two reviews of one commit look like reviews of two, and a second request for the same pair can be
// answered from the ledger instead of becoming a run nobody can tell apart from the first.
const reviewKey = review => {
  const sourceTaskId = typeof review?.sourceTaskId === 'string' ? review.sourceTaskId : undefined;
  const commit = typeof review?.commit === 'string' ? review.commit : undefined;
  if (sourceTaskId === undefined || !/^[0-9a-f]{40,64}$/.test(commit ?? '')) return undefined;
  return { sourceTaskId, commit };
};
// How many child ids one roll-up row names before it says how many it left out. The row is a bounded record of what a
// terminal parent left behind, never a copy of its children.
const ROLLUP_IDS = 12;
// How long a second connection to the same ledger waits for a write lock before SQLite gives up on it. The ledger opens
// its own handle beside the harness's, so two writers of one file is the normal case, not a corner: without this a
// concurrent write surfaces as `SQLITE_BUSY` inside whichever transaction lost the race (design §11 D6).
const BUSY_TIMEOUT_MS = 5_000;
const HISTORY_PAGE = 25;
const ACTIVE_LIMIT = 100;
const unsafe = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]|\p{Bidi_Control}/gu;

const bad = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const newId = () => randomBytes(16).toString('hex');
// Pi's submission ids are opaque, and a storage may hand one back as a number (design §11 D13). Every identity that crosses
// this boundary is normalised once, here, and compared as text - so a numeric id names the submission a TEXT column
// recorded as `12`, never `undefined`.
export function submissionIdentity(value) {
  if (value === undefined || value === null || value === '') return undefined;
  return String(value);
}
// A session id is as opaque as a submission id: Pi and the work-session store both hand one back, sometimes as a number,
// so every session identity that crosses this boundary is normalised once and compared as text.
const sessionIdentity = submissionIdentity;
// A Pi Conversation id is one of Pi's own row ids, which the durable store hands back as a number. A Conversation's update
// is addressed by it, so it is read as one value: a positive safe integer, never a string Pi could not have minted (a legacy
// fixture's `conversation-1`, or the `pi-<taskId>` session a Task binds). A value that is not one is not a Conversation this
// ledger can address, and nothing is invented for it.
const piConversationId = value => {
  const text = String(value ?? '');
  if (!/^[1-9][0-9]{0,14}$/.test(text)) return undefined;
  const number = Number(text);
  return Number.isSafeInteger(number) ? number : undefined;
};
// The event id a root Task's outcome lands under in its Conversation, derived from the ledger's own sequence so a retry of
// the same outcome names the same Pi admission. It is the `manolo.task-update:` namespace `src/task-update.mjs` validates,
// and the body is the closed `outcome:<seq>` form - never a Task id, title or text a caller chose.
export const conversationOutcomeEventId = seq => {
  const number = typeof seq === 'number' ? seq : NaN;
  if (!Number.isSafeInteger(number) || number <= 0) throw new TypeError('a Conversation outcome event id needs a positive sequence');
  return `manolo.task-update:outcome:${number}`;
};
// A pinned Blueprint snapshot is JSON this ledger wrote. A row that cannot parse it has no pin, and therefore no claim to
// be an orchestrator: the flag is read, never repaired into existence.
const pinnedSnapshot = text => {
  if (!text) return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
};
// Execution capacity (issue #99): the bucket a row is charged to. The profile the dispatch actually resolved and reported
// (`resolved_profile`) wins, because a legacy assignment may carry no snapshot at all; failing that, the Task's own pin and
// then its pinned Blueprint's profile - the same precedence the dispatch resolves - so a Task that inherits a profile is
// charged to it instead of to "unprofiled". A row with none of the three, and every profile the caller did not name, is
// charged to the default bucket. A snapshot is read, never repaired: text that does not parse pins nothing and therefore
// names no profile.
export const DEFAULT_PROFILE_BUCKET = 'default';
const capacityBucket = (row, profileLimits) => {
  const pinned = pinnedSnapshot(row.profile_snapshot);
  const inherited = pinnedSnapshot(row.blueprint_snapshot)?.profile;
  const resolved = typeof row.resolved_profile === 'string' && row.resolved_profile.length > 0 ? row.resolved_profile : undefined;
  const id = [resolved, pinned?.id, inherited?.id].find(value => typeof value === 'string' && value.length > 0);
  return id !== undefined && Object.hasOwn(profileLimits, id) ? id : DEFAULT_PROFILE_BUCKET;
};
// The capacity options are a boundary's settings, read once at the open, and a value nobody can apply is a wiring error
// rather than a limit that silently becomes something else. Both are opt-in: absent, `claim` selects exactly what it
// selected before this slice. A profile limit is looked up by the profile id the row pins (or its Blueprint's), and the
// `default` entry is the limit every other row shares - unprofiled Tasks included.
function taskCapacity({ maxRunningTasks, maxRunningTasksByProfile } = {}) {
  if (maxRunningTasks !== undefined && (!Number.isSafeInteger(maxRunningTasks) || maxRunningTasks < 1)) {
    throw new TypeError(`maxRunningTasks must be a positive integer`);
  }
  if (maxRunningTasksByProfile === undefined) {
    return { off: maxRunningTasks === undefined, ...(maxRunningTasks !== undefined && { maxRunningTasks }) };
  }
  if (typeof maxRunningTasksByProfile !== 'object' || maxRunningTasksByProfile === null || Array.isArray(maxRunningTasksByProfile)) {
    throw new TypeError('maxRunningTasksByProfile must be an object of positive integer profile limits');
  }
  const profileLimits = {};
  for (const [key, value] of Object.entries(maxRunningTasksByProfile)) {
    if (key.length === 0) throw new TypeError('maxRunningTasksByProfile keys must be profile ids or "default"');
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new TypeError(`maxRunningTasksByProfile.${key} must be a positive integer`);
    }
    profileLimits[key] = value;
  }
  const limits = Object.freeze(profileLimits);
  const named = Object.keys(limits).length > 0;
  return {
    off: maxRunningTasks === undefined && !named,
    ...(maxRunningTasks !== undefined && { maxRunningTasks }),
    ...(named && { profileLimits: limits }),
  };
}
// The mapping is deployment configuration, never part of a decision request. Invalid or absent means disabled.
function planAuthorityConfig(value) {
  const { admission, owner, agent, planOwner, planAgent } = value ?? {};
  if (typeof admission?.verifyApproval !== 'function' || !isPrincipal(owner)
      || typeof agent !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(agent)
      || typeof planOwner !== 'string' || !planOwner || typeof planAgent !== 'string' || !planAgent) return null;
  return Object.freeze({ verify: admission.verifyApproval.bind(admission), owner, agent, planOwner, planAgent });
}
// A content-addressed revision is exactly 64 lowercase hex digits. The owner detail reports the snapshot's optional
// `catalogRevision` only when it is one this ledger sealed, never a value a malformed row could carry into a read.
const SHA256 = /^[0-9a-f]{64}$/;
const iso = ms => new Date(ms).toISOString();
const plain = (text, max) => {
  const cleaned = String(text).toWellFormed().replace(unsafe, '');
  return cleaned.length > max ? `${cleaned.slice(0, max - 1).toWellFormed()}…` : cleaned;
};
// Local retry policy for an obligation that could not be discharged yet. It is a backoff, not a budget: the design's debt
// is bounded by *reason* - an obligation that can never be met again is settled as a stated failure - never by counting
// attempts (design §11 D4).
const delay = attempts => Math.min(2 ** Math.min(attempts, 8) * 1000, 120_000);

function holdView(row) {
  if (row.status !== 'waiting' || !row.hold_code) return undefined;
  return {
    epoch: row.hold_epoch,
    code: row.hold_code,
    reason: row.hold_reason ?? '',
    at: row.hold_at ?? row.updated_at,
    failureClass: row.hold_failure_class ?? 'unknown',
    attempts: Number.isSafeInteger(row.hold_attempts) ? row.hold_attempts : 0,
  };
}

// A Task is "scheduled" while it is queued and its not-before time is still ahead. That is a view of one row, not a
// second state: the scheduler only ever claims `queued` rows whose time has come.
export function taskView(row, now = Date.now()) {
  const hold = holdView(row);
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    scheduled: row.status === 'queued' && row.not_before > now,
    notBefore: row.not_before > 0 ? iso(row.not_before) : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.blueprint_id && { blueprint: { id: row.blueprint_id, revision: row.blueprint_revision } }),
    ...(row.profile_snapshot && { profile: (() => { const profile = JSON.parse(row.profile_snapshot); return { id: profile.id, model: profile.model, ...(profile.thinkingLevel && { thinkingLevel: profile.thinkingLevel }) }; })() }),
    ...(row.review_snapshot && { review: JSON.parse(row.review_snapshot) }),
    // The reviewer's verdict on the reviewed commit. A finished review that stated none reads `unstated`, and so does a
    // value this build does not recognise: the field is a closed set, and anything outside it is "no verdict", never a
    // verdict somebody might have given.
    ...(row.review_verdict && { reviewVerdict: reviewVerdict(row.review_verdict) }),
    ...(row.handoff_evidence && { handoff: JSON.parse(row.handoff_evidence) }),
    ...(row.finish_accepted_at && { finish: { acceptedAt: row.finish_accepted_at, summary: row.finish_summary ?? null } }),
    ...(row.blocked_reason && { blocked: row.blocked_reason }),
    ...(hold && { hold }),
    ...(row.requires_pr === 1 && { requiresPullRequest: true }),
    originTurnId: row.origin_turn_id,
    // The session this Task was created from: the owner's Conversation for a Task the owner asked for, and the parent
    // Task's own Pi conversation for a child. It is one immutable column, never inferred from a turn (design §4 T1).
    ...(row.parent_session_id && { parentSessionId: row.parent_session_id }),
    ...(row.outcome && { outcome: row.outcome }),
    ...(row.failure && { failure: row.failure }),
    // The failure's category, when the row has one. A row that failed before the codes existed shows only its sentence.
    ...(row.failure_code && { failureCode: row.failure_code }),
    ...(row.status === 'running' && { executionId: row.execution_id }),
    // Cancelling is a ledger decision; aborting the durable conversation is a separate, owed step (design §4 T6). One
    // flag says it, because it is one fact: the row is cancelled, and the abort is still owed until it is discharged.
    ...(row.status === 'cancelled' && { abortPending: row.abort_pending === 1 }),
    ...(row.stop_confirmed_at && { stopConfirmedAt: row.stop_confirmed_at }),
  };
}

// The `superseded_by` marker a withdrawal writes: the offer was retired rather than replaced, and nothing decided it. A
// replacement may reopen exactly this wait and only this one, so the withdrawal stays the record it was.
const WITHDRAWN_OFFER = 'withdrawn';

const parseJsonArray = text => {
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : undefined;
  } catch { return undefined; }
};

// Parse `task_inbox_items.offer_audience`:
// - null / undefined (legacy row): `undefined` -> defaults to `[taskOwner]`, same-scope only.
// - Non-null column value: empty `'[]'` or malformed JSON returns `[]` and FAILS CLOSED (matches no viewer),
//   never falling back to `[taskOwner]`.
const parseAudienceColumn = text => {
  if (text === null || text === undefined) return undefined;
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    const valid = parsed.filter(entry => typeof entry === 'string' && entry.length > 0);
    return valid.length > 0 ? valid : [];
  } catch {
    return [];
  }
};

const effectiveAudience = (item, taskOwner) => parseAudienceColumn(item.offer_audience) ?? [taskOwner];
const hasNonDefaultExplicitAudience = (item, taskOwner) => {
  const explicit = parseAudienceColumn(item.offer_audience);
  if (explicit === undefined) return false;
  return !(explicit.length === 1 && explicit[0] === taskOwner);
};
const isViewerAllowedInScope = (item, taskScope, taskOwner, scope, viewer) => {
  const explicit = parseAudienceColumn(item.offer_audience);
  const audience = explicit ?? [taskOwner];
  if (!audience.includes(viewer)) return false;
  if (taskScope === scope) return true;
  return Array.isArray(explicit) && explicit.length > 0;
};
const isDefaultUnrestrictedRow = item => {
  const explicit = parseAudienceColumn(item.offer_audience);
  return explicit === undefined || explicit.length > 0;
};
const isNoticeVisibleToViewer = (event, scope, viewer) => {
  if (event.kind !== 'inbox' || !event.item_id) return true;
  if (!event.matched_item_id || typeof event.task_scope !== 'string' || typeof event.task_owner !== 'string') return false;
  const effectiveViewer = viewer ?? event.task_owner;
  if (typeof effectiveViewer !== 'string' || effectiveViewer.length === 0) return false;
  return isViewerAllowedInScope(
    { offer_audience: event.offer_audience },
    event.task_scope,
    event.task_owner,
    scope,
    effectiveViewer,
  );
};

function assertActiveMember(viewer, activeOwners) {
  if (typeof viewer !== 'string' || viewer.trim().length === 0) {
    throw Object.assign(bad(403, 'Unauthorized responder'), { code: 'unauthorized_actor' });
  }
  if (activeOwners !== undefined) {
    const active = activeOwners instanceof Set ? activeOwners : new Set(activeOwners);
    if (!active.has(viewer)) {
      throw Object.assign(bad(403, 'Responder membership has been revoked'), { code: 'membership_revoked' });
    }
  }
}

function assertItemAudienceAccess({ scope, itemRow, taskScope, taskOwner, viewer, activeOwners }) {
  if (viewer === undefined) {
    const explicit = parseAudienceColumn(itemRow.offer_audience);
    if (Array.isArray(explicit) && explicit.length === 0) {
      throw Object.assign(bad(403, 'Viewer is not in the offer audience'), { code: 'unauthorized_actor' });
    }
    return taskScope === scope;
  }
  assertActiveMember(viewer, activeOwners);
  const explicit = parseAudienceColumn(itemRow.offer_audience);
  const audience = explicit ?? [taskOwner];
  const inScope = taskScope === scope;
  const inAudience = audience.includes(viewer);
  if (inScope && inAudience) return true;
  if (!inScope && Array.isArray(explicit) && explicit.length > 0 && inAudience) return true;
  if (inScope || hasNonDefaultExplicitAudience(itemRow, taskOwner)) {
    throw Object.assign(bad(403, 'Viewer is not in the offer audience'), { code: 'unauthorized_actor' });
  }
  return false;
}

const itemDecision = (item, receiptRow) => {
  if (!item.receipt_id || !['answered', 'declined'].includes(item.status)) return undefined;
  const actor = item.responder_actor ?? receiptRow?.actor;
  const actorKind = item.responder_kind ?? receiptRow?.actor_kind;
  const executionId = receiptRow?.execution_id ?? undefined;
  return {
    ...(item.choice_id ? { choiceId: item.choice_id } : {}),
    ...(actor ? { actor } : {}),
    ...(actorKind ? { actorKind } : {}),
    receiptId: item.receipt_id,
    ...(item.offer_revision ? { offerRevision: item.offer_revision } : {}),
    ...(item.responded_at ? { respondedAt: item.responded_at } : {}),
    ...(executionId ? { executionId } : {}),
  };
};

// An item's row view is its title and its receipt: a Task detail lists every item, so a routine read carries the one-line
// item and never the Markdown body, which is read through its own scoped route (`inboxBody`).
const itemView = (item, receiptsById) => {
  const choices = parseJsonArray(item.choices_json);
  const offerAudience = parseAudienceColumn(item.offer_audience);
  const receiptRow = item.receipt_id && receiptsById ? receiptsById.get(item.receipt_id) : undefined;
  const decision = itemDecision(item, receiptRow);
  return {
    id: item.id, kind: item.kind, title: item.title, status: item.status,
    ...(item.response !== null && { response: item.response }),
    ...(item.responded_at && { respondedAt: item.responded_at }),
    ...(item.delivered_at && { deliveredAt: item.delivered_at }),
    createdAt: item.created_at,
    ...(choices && { choices }),
    ...(item.offer_revision && { offerRevision: item.offer_revision }),
    ...(item.offer_author && { offerAuthor: item.offer_author }),
    ...(Array.isArray(offerAudience) && offerAudience.length > 0 && { offerAudience }),
    ...(item.superseded_by && { supersededBy: item.superseded_by }),
    ...(decision && { decision }),
  };
};

// The owner-authorized detail read. It adds the one fact a list row must not have to carry: the **requested** catalog
// revision, read from the sealed snapshot that recorded it, beside the row's resolved revision (`blueprint.revision`) and
// the pinned profile values the list already shows. The requested value is never inferred from the row - an unpinned create
// seals no `catalogRevision`, and a legacy Blueprint has no snapshot at all, so both report their revision and nothing more.
// Nothing else of the snapshot crosses this read: the instructions, the tool list, the repository binding and the file
// hashes stay in the ledger.
function detailView(row, items, progress, now, receiptsById, plan) {
  const views = items.map(item => itemView(item, receiptsById));
  // Items arrive newest first. The active item is the newest open one, so a Task that paused twice shows the item the
  // owner can still act on; otherwise it is the newest item, answered, declined or cancelled.
  const active = views.find(item => item.status === 'open') ?? views[0];
  const view = taskView(row, now);
  const requested = pinnedSnapshot(row.blueprint_snapshot)?.catalogRevision ?? plan?.currentStepCatalogRevision;
  return {
    ...view,
    ...(row.execution_id && { executionId: row.execution_id }),
    ...(view.hold && { permittedActions: [...PERMITTED_HOLD_ACTIONS] }),
    ...(view.blueprint && typeof requested === 'string' && SHA256.test(requested) && {
      blueprint: { ...view.blueprint, catalogRevision: requested },
    }),
    input: row.input,
    items: views,
    ...(active && { activeItem: active }),
    progress: progress.map(note => ({ note: note.note, at: note.created_at })),
    ...(plan && { plan: plan.view }),
  };
}

export function openTaskStore(db, { pendingEvent, feed, maxActiveChildren = MAX_ACTIVE_CHILDREN, quotaCooldownMs,
  maxRunningTasks, maxRunningTasksByProfile, planAuthority, boardAdmission, boardQueue } = {}) {
  // The fan-out cap is a boundary's setting, not a Task's: one number for this pod, read here once so a create cannot see a
  // different one halfway through. A value that is not a positive integer is a wiring error and stops the open, rather than
  // silently becoming a cap nobody expects.
  if (!Number.isInteger(maxActiveChildren) || maxActiveChildren < 1) {
    throw new TypeError('maxActiveChildren must be a positive integer');
  }
  // The execution-slot options are validated the same way and before anything is written, so a bad number is a failed open
  // rather than a ledger that silently applied a different policy. No option means the legacy selection, unchanged.
  const capacity = taskCapacity({ maxRunningTasks, maxRunningTasksByProfile });
  const configuredPlanAuthority = planAuthorityConfig(planAuthority);
  // Design §11 D6: one busy timeout, set by whoever opens the ledger. `PRAGMA busy_timeout` is per connection, so this
  // has to run on the handle the store is opening with, before the first write - and `openRevisions` below creates its
  // table, which is already a write. Setting it later let a second handle opening one file fail with `SQLITE_BUSY`
  // instead of waiting for the migration that would have made its read correct.
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  // The freshness feed's durable half: one revision row per owner and topic, committed in the same transaction as the
  // change it describes (`src/workspace-revisions.mjs`). A ledger opened without a `feed` - every direct-store test, and
  // the fixture harness - still records revisions; it just has no listener to tell.
  const revisions = openRevisions(db, { topics: WORKER_WORKSPACE_TOPICS });
  // A ledger written by an earlier build of this slice called its table `tasks`; in a file that also holds Pi's own storage
  // that name is Pi's, so a table of the ledger's shape is moved to its own name first. The shape - `scope`, `origin_turn_id`
  // - is what tells the two apart, and nothing is renamed on a guess.
  const legacyTable = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='tasks'`).get();
  if (legacyTable) {
    const legacyColumns = new Set(db.prepare('PRAGMA table_info(tasks)').all().map(column => column.name));
    if (legacyColumns.has('scope') && legacyColumns.has('origin_turn_id')) {
      db.exec('ALTER TABLE tasks RENAME TO task_ledger');
    }
  }

  db.exec(`
    -- One root, not one lease, is the unit of deduplication. Never recycle
    -- this receipt on expiry, grant removal or a change of Board aliases.
    CREATE TABLE IF NOT EXISTS board_dispatch (
      root TEXT PRIMARY KEY NOT NULL,
      grant_hash TEXT NOT NULL,
      decision TEXT NOT NULL UNIQUE,
      approval_hash TEXT NOT NULL,
      snapshot TEXT NOT NULL,
      lease TEXT,
      task_id TEXT UNIQUE,
      result TEXT,
      state TEXT NOT NULL CHECK(state IN ('claiming','linked','publishing','published','conflict','released'))
    );
    CREATE INDEX IF NOT EXISTS board_dispatch_active ON board_dispatch(grant_hash)
      WHERE state IN ('linked','publishing');
    -- One operation per surrendered claim generation, never a copy of the
    -- remote root. The stop and owner release are journalled in the very
    -- transactions that change the Task; Inbox answers have their own receipts.
    CREATE TABLE IF NOT EXISTS board_hold (
      task_id TEXT NOT NULL, epoch INTEGER NOT NULL,
      execution_id TEXT NOT NULL, submission_id TEXT NOT NULL,
      hold_epoch INTEGER NOT NULL, code TEXT, item_id TEXT, revision TEXT,
      released_at TEXT, receipt_id TEXT, block_cursor TEXT, unblock_at INTEGER, unblock_cursor TEXT,
      PRIMARY KEY(task_id,epoch)
    );
    -- One turn counter per joined Board instance and one for the private
    -- queue. Both a remote attempt and a local claim consume a turn.
    CREATE TABLE IF NOT EXISTS board_turn (
      lane TEXT PRIMARY KEY NOT NULL,
      served INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS task_ledger (
      id TEXT PRIMARY KEY NOT NULL,
      scope TEXT NOT NULL,
      owner TEXT NOT NULL,
      agent TEXT NOT NULL,
      origin_turn_id TEXT NOT NULL,
      title TEXT NOT NULL,
      input TEXT NOT NULL,
      blueprint_id TEXT,
      blueprint_revision TEXT,
      blueprint_snapshot TEXT,
      profile_snapshot TEXT,
      status TEXT NOT NULL CHECK(status IN ('queued','running','waiting','done','failed','cancelled')),
      finish_required INTEGER NOT NULL DEFAULT 1,
      finish_accepted_at TEXT,
      finish_summary TEXT,
      handoff_evidence TEXT,
      blocked_reason TEXT,
      review_snapshot TEXT,
      -- A review Task's identity by value: the source Task it reviews and the commit that source handed off, both frozen
      -- at creation. Null on every non-review row, and on a review written before this column existed until the open-time
      -- backfill fills it in from the binding it already stores.
      review_source_id TEXT,
      review_commit TEXT,
      -- The reviewer's verdict, from the closed set above. Null means "no verdict recorded yet"; a finished review that
      -- said nothing stores unstated, so a read never has to guess between the two.
      review_verdict TEXT,
      requires_pr INTEGER NOT NULL DEFAULT 0,
      not_before INTEGER NOT NULL DEFAULT 0,
      execution_id TEXT,
      execution_kind TEXT NOT NULL DEFAULT 'start' CHECK(execution_kind IN ('start','resume')),
      resume_item_id TEXT,
      admitted_submission_id TEXT,
      admission_withdrawn INTEGER NOT NULL DEFAULT 0,
      admission_pending INTEGER NOT NULL DEFAULT 0,
      -- 1 while this execution holds one of the worker's background execution slots. It is taken by a claim (or an atomic
      -- reacquisition before a retry) and returned by a park, a finish, a lost execution, a confirmed submission
      -- withdrawal, a capacity refusal and a confirmed stop. A cancellation keeps it only when the interrupted execution may
      -- still be live; a parked or queued row never held one.
      slot_held INTEGER NOT NULL DEFAULT 0,
      -- The model profile the dispatch resolved for this row, recorded before admission. A legacy assignment may pin only a
      -- Blueprint id and revision (no snapshot), so this is what charges it to the right per-profile bucket instead of
      -- silently to the default bucket.
      resolved_profile TEXT,
      context TEXT,
      claim_at INTEGER,
      claim_expires INTEGER,
      next_at INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      stop_pending INTEGER NOT NULL DEFAULT 0,
      abort_pending INTEGER NOT NULL DEFAULT 0,
      abort_attempts INTEGER NOT NULL DEFAULT 0,
      abort_reason TEXT,
      stop_confirmed_at TEXT,
      outcome TEXT,
      failure TEXT,
      failure_code TEXT,
      hold_code TEXT,
      hold_reason TEXT,
      hold_at TEXT,
      hold_failure_class TEXT,
      hold_attempts INTEGER,
      hold_epoch INTEGER NOT NULL DEFAULT 0,
      rollup TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS task_ledger_due ON task_ledger(status, not_before, next_at);
    CREATE INDEX IF NOT EXISTS task_ledger_scope ON task_ledger(scope, created_at);
    CREATE TABLE IF NOT EXISTS task_inbox_items (
      id TEXT PRIMARY KEY NOT NULL,
      task_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('question','report')),
      title TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('open','answered','declined','cancelled','fenced')),
      response TEXT,
      responded_at TEXT,
      delivered_at TEXT,
      created_at TEXT NOT NULL,
      body TEXT NOT NULL,
      choices_json TEXT,
      offer_revision TEXT,
      offer_author TEXT,
      offer_audience TEXT,
      choice_id TEXT,
      responder_actor TEXT,
      responder_kind TEXT,
      receipt_id TEXT,
      superseded_by TEXT,
      wait_item_id TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS task_inbox_open ON task_inbox_items(task_id) WHERE status = 'open';
    CREATE INDEX IF NOT EXISTS task_inbox_task ON task_inbox_items(task_id, created_at);
    -- Append-only durable receipt ledger for typed Inbox decisions and offer withdrawals/supersessions (#92).
    CREATE TABLE IF NOT EXISTS task_inbox_receipts (
      receipt_id TEXT PRIMARY KEY NOT NULL,
      item_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      execution_id TEXT,
      offer_revision TEXT,
      status TEXT NOT NULL CHECK(status IN ('answered','declined','fenced','cancelled')),
      choice_id TEXT,
      response TEXT,
      actor TEXT NOT NULL,
      actor_kind TEXT NOT NULL CHECK(actor_kind IN ('human','agent')),
      approval_digest TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS task_inbox_receipts_item ON task_inbox_receipts(item_id, created_at);
    CREATE INDEX IF NOT EXISTS task_inbox_receipts_task ON task_inbox_receipts(task_id, created_at);
    -- A body's pictures. The bytes live here, never in the item's JSON: a routine Inbox read, a Task detail and the
    -- body payload itself carry only the asset id, and this row is what a scoped read resolves it against. Its task_id
    -- is the binding that matters: an asset belongs to exactly one Task, and the item that names it must belong to the
    -- same Task and the same owner scope.
    CREATE TABLE IF NOT EXISTS task_preview_assets (
      id TEXT PRIMARY KEY NOT NULL,
      task_id TEXT NOT NULL,
      mime TEXT NOT NULL,
      width INTEGER NOT NULL,
      height INTEGER NOT NULL,
      bytes INTEGER NOT NULL,
      data BLOB NOT NULL,
      attached_item_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS task_preview_assets_task ON task_preview_assets(task_id, created_at);
    CREATE TABLE IF NOT EXISTS task_progress (
      seq INTEGER PRIMARY KEY,
      task_id TEXT NOT NULL,
      execution_id TEXT NOT NULL,
      note TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS task_progress_task ON task_progress(task_id, seq);
    CREATE TABLE IF NOT EXISTS task_operations (
      key TEXT PRIMARY KEY NOT NULL,
      task_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      receipt TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    -- Steering: the durable queue the steer_task tool writes, and the source of truth for it. One row is one redirect of
    -- one Task, with who asked (a Conversation turn or the Task's direct parent), the text, and what became of it. seq is
    -- monotonic per Task and is the arrival order; state is the whole lifecycle - pending until a submission carries it,
    -- applied once a model was prompted with it, superseded when a higher authority replaced it while still pending,
    -- expired when the Task reached a terminal state without it, and refused when it was never queued at all. A row is
    -- never deleted and never rewritten except by those transitions, so "what was not applied" is answerable after the
    -- fact. The dedupe key is unique per Task, which is what makes a retried call one steer rather than two, and (task_id,
    -- seq) is unique too: the sequence is the row's address in a claim, so two writers may never share one.
    --
    -- reserved_turn is the admission a still-pending row has been composed into, and it is not part of the state machine:
    -- the row is pending because no request has read it yet, and it is reserved because exactly one submission may carry it.
    -- A live delivery holds the row under the steer's own request id and a fresh turn under the admission's, so the two can
    -- never take the same row; the reservation is cleared when that admission applies the row, gives it back, or the Task
    -- ends. A reservation cannot outlive the carrier that wrote it: the holders this handle is currently carrying are the
    -- only ones whose rows are out of reach, so a row left behind by a carrier that died - a crash between the admitting
    -- commit and the claim, or a claim that could not be written - is taken by the next turn instead of waiting for expiry.
    CREATE TABLE IF NOT EXISTS task_steers (
      id TEXT PRIMARY KEY NOT NULL,
      task_id TEXT NOT NULL,
      caller_kind TEXT NOT NULL CHECK(caller_kind IN ('conversation','task')),
      caller_task_id TEXT,
      caller_session_id TEXT,
      seq INTEGER NOT NULL,
      text TEXT NOT NULL,
      dedupe_key TEXT NOT NULL,
      priority TEXT NOT NULL CHECK(priority IN ('normal','high')),
      state TEXT NOT NULL CHECK(state IN ('pending','applied','superseded','expired','refused')),
      reason TEXT,
      created_at TEXT NOT NULL,
      applied_at TEXT,
      applied_turn TEXT,
      reserved_turn TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS task_steers_dedupe ON task_steers(task_id, dedupe_key);
    CREATE UNIQUE INDEX IF NOT EXISTS task_steers_seq ON task_steers(task_id, seq);
    CREATE INDEX IF NOT EXISTS task_steers_pending ON task_steers(task_id, state, seq);
    CREATE INDEX IF NOT EXISTS task_steers_caller ON task_steers(caller_kind, caller_task_id, caller_session_id, created_at);
    CREATE TABLE IF NOT EXISTS task_events (
      seq INTEGER PRIMARY KEY,
      task_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      delivered_at TEXT,
      turn_id TEXT,
      submission_id TEXT,
      item_id TEXT
    );
    CREATE INDEX IF NOT EXISTS task_events_scope ON task_events(scope, delivered_at, seq);
    -- The parent-outcome receipt: one child terminal task_events row received by its parent Task, and the exact Pi wake
    -- submission that received it. It is keyed by the event sequence, so one event is consumed at most once, and it lives
    -- beside the notice projection rather than in it: task_events.delivered_at is the owner conversation's notice, and a
    -- parent receipt never writes it. The producer of the event is unchanged - every terminal path already writes the row.
    CREATE TABLE IF NOT EXISTS task_parent_receipts (
      seq INTEGER PRIMARY KEY NOT NULL,
      parent_task_id TEXT NOT NULL,
      child_task_id TEXT NOT NULL,
      submission_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS task_parent_receipts_parent ON task_parent_receipts(parent_task_id, seq);
    -- The Conversation-outcome receipt: one root Task's terminal task_events row, and the exact Pi submission that
    -- delivered it into the Conversation the Task was asked for. It is keyed by the event sequence, so one event is
    -- consumed at most once, and it is kept apart from task_events.delivered_at, which is the owner chat's notice: the
    -- producer of the event is unchanged and this table never stamps it. submission_id is NULL only for a deferral, which
    -- is not a receipt: it says the receiver could not accept this root yet (its Conversation is unavailable or not flagged
    -- for Tasks), and next_at is the local backoff that keeps one such root from being offered forever at the head of the
    -- queue. created_at is when the receipt was accepted, or when a deferral row was first written.
    CREATE TABLE IF NOT EXISTS task_conversation_receipts (
      seq INTEGER PRIMARY KEY NOT NULL,
      scope TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      submission_id TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS task_conversation_receipts_due ON task_conversation_receipts(next_at, seq);
    CREATE TABLE IF NOT EXISTS task_notice_claims (
      seq INTEGER PRIMARY KEY NOT NULL,
      turn TEXT NOT NULL,
      created_at TEXT NOT NULL,
      before_admission INTEGER NOT NULL DEFAULT 0,
      pi_turn TEXT
    );
    CREATE INDEX IF NOT EXISTS task_notice_claims_turn ON task_notice_claims(turn, seq);
    -- Branch reservations (issue #99, second slice). A fork branch is a real Pi execution that is not a Task, so it takes one
    -- of the same worker slots from this table instead of a fabricated ledger row or a second scheduler. The reservation is
    -- keyed by the stable branch execution and the exact Pi request identity it is about to submit; the submission is bound
    -- once Pi admits it. A row is live while settled_at IS NULL, and it leaves that state only through settleBranchReservation,
    -- which requires Pi's own confirmed terminal evidence for the exact submission (or a definite non-admission for the
    -- exact request). Nothing expires it.
    CREATE TABLE IF NOT EXISTS branch_reservations (
      id TEXT PRIMARY KEY NOT NULL,
      branch_execution_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      resolved_profile TEXT,
      submission_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      settled_at TEXT,
      settle_reason TEXT
    );
    -- One reservation per branch execution and one per request identity: a replay finds its own row, and a second identity
    -- sharing either half is refused instead of launching a second run.
    CREATE UNIQUE INDEX IF NOT EXISTS branch_reservations_execution ON branch_reservations(branch_execution_id);
    CREATE UNIQUE INDEX IF NOT EXISTS branch_reservations_request ON branch_reservations(request_id);
    -- One Pi submission belongs to one reservation. The partial index is the durable half of the fence (settled rows keep
    -- their identity, so a later branch cannot bind a submission that already ran); bindBranchSubmission is the typed half
    -- that answers a conflict without a write. Pi's ids are unique inside this worker's storage, which is the namespace all
    -- these rows share, so no extra namespace column is needed here.
    CREATE UNIQUE INDEX IF NOT EXISTS branch_reservations_submission ON branch_reservations(submission_id)
      WHERE submission_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS branch_reservations_live ON branch_reservations(settled_at);
    -- Declarative plan headers and steps (#95). Plans are filed atomically with one Task row per step: roots enter
    -- queued and dependent steps wait in SQLite until deterministic edge/binding/condition reconciliation releases them
    -- with zero supervisory model turns.
    CREATE TABLE IF NOT EXISTS task_plans (
      plan_id TEXT PRIMARY KEY NOT NULL,
      scope TEXT NOT NULL,
      owner TEXT NOT NULL,
      agent TEXT NOT NULL,
      origin_turn_id TEXT NOT NULL,
      board TEXT NOT NULL,
      channel TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      declaration_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS task_plans_idempotency ON task_plans(scope, idempotency_key);
    CREATE INDEX IF NOT EXISTS task_plans_scope ON task_plans(scope, created_at);
    CREATE INDEX IF NOT EXISTS task_plans_origin ON task_plans(scope, origin_turn_id);
    CREATE TABLE IF NOT EXISTS task_plan_steps (
      plan_id TEXT NOT NULL,
      step_key TEXT NOT NULL,
      step_order INTEGER NOT NULL,
      task_id TEXT NOT NULL,
      blueprint TEXT NOT NULL,
      catalog_revision TEXT,
      blueprint_revision TEXT,
      expected_repository TEXT,
      needs_json TEXT NOT NULL,
      inputs_json TEXT NOT NULL,
      requires_json TEXT NOT NULL,
      gate_state TEXT NOT NULL CHECK(gate_state IN ('ready','waiting_dependencies','blocked_dependency','blocked_condition','released','terminal')),
      gate_reason TEXT,
      report_revision TEXT,
      bound_handoff_json TEXT,
      PRIMARY KEY (plan_id, step_key)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS task_plan_steps_task ON task_plan_steps(task_id);
    CREATE INDEX IF NOT EXISTS task_plan_steps_plan ON task_plan_steps(plan_id, step_order);
    -- Immutable plan offers and their one decision receipt (#95). An offer binds the configured relay owner/agent that
    -- offered it as well as the plan identities, so reopening the ledger with another authority mapping never transfers
    -- an outstanding offer. A decision receipt records the verified approval evidence and a token hash, never the token.
    CREATE TABLE IF NOT EXISTS task_plan_offers (
      offer_id TEXT PRIMARY KEY NOT NULL,
      scope TEXT NOT NULL,
      owner TEXT NOT NULL,
      agent TEXT NOT NULL,
      authority_owner TEXT NOT NULL,
      authority_agent TEXT NOT NULL,
      parent_session_id TEXT NOT NULL,
      origin_turn_id TEXT NOT NULL,
      declaration_json TEXT NOT NULL,
      digest TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    -- Signed reservation precedes the external batch. No Task exists until all links commit.
    CREATE TABLE IF NOT EXISTS shared_plan_filings (
      offer_id TEXT PRIMARY KEY NOT NULL REFERENCES task_plan_offers(offer_id),
      scope TEXT NOT NULL, idempotency_key TEXT NOT NULL, digest TEXT NOT NULL,
      instance TEXT NOT NULL, batch_id TEXT NOT NULL, request TEXT NOT NULL,
      kid TEXT NOT NULL, approval_exp INTEGER NOT NULL, token_hash TEXT NOT NULL,
      UNIQUE(scope,idempotency_key), UNIQUE(instance,batch_id)
    );
    CREATE TABLE IF NOT EXISTS shared_plan_links (
      instance TEXT NOT NULL, board_id TEXT NOT NULL, task_id TEXT NOT NULL UNIQUE,
      PRIMARY KEY(instance,board_id)
    );
    CREATE TABLE IF NOT EXISTS task_plan_decisions (
      offer_id TEXT PRIMARY KEY NOT NULL,
      scope TEXT NOT NULL,
      digest TEXT NOT NULL,
      decision TEXT NOT NULL CHECK(decision IN ('approve','decline')),
      plan_id TEXT,
      signer_owner TEXT NOT NULL,
      signer_agent TEXT NOT NULL,
      kid TEXT NOT NULL,
      approval_action TEXT NOT NULL,
      approval_exp INTEGER NOT NULL,
      token_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      CHECK ((decision='approve') = (plan_id IS NOT NULL)),
      FOREIGN KEY (offer_id) REFERENCES task_plan_offers(offer_id)
    );
  `);

  // A ledger written by an earlier slice keeps its Tasks. The columns below are additive; the ones the relay's wire needed
  // (`dispatch_*`, `run_fence`, `admission_contract`, `stop_attempts`, `stop_next_at`, `heartbeat_at`) stay declared so a
  // pre-existing row still reads, and nothing writes them again: the obligation they carried is `dueIntents`, the fence is
  // `admitted_submission_id`, and the debt is `dueAbort`.
  //
  // The column sets are read by the migration itself, inside its `BEGIN IMMEDIATE`, and never before it. Two handles may open
  // the same file at once; only the one holding the write lock may decide what is missing, and the other reads the schema
  // after the winner committed. A set read before the lock could be stale by the time an ALTER runs, and the second open
  // would then fail on a column the first one had just added.
  const columnsOf = table => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name));
  // The Inbox item's title and body are its two fields, and a ledger written by an earlier slice called the title `prompt`
  // and had no body column. The rename below is guarded by the column set, so a fresh ledger (which declares `title`) and a
  // migrated one end up with the same physical column, and the item's rows keep their text either way. `body` is added
  // nullable for such a ledger: a row written before bodies were mandatory keeps its title and reads as an item with no
  // body, which is exactly what the workspace shows for it. Nothing is dropped and no Task row is touched.
  const publisher = bindRevisionPublisher(db, { revisions, feed });
  // Every visible mutation below runs inside this wrapper, so a bump is collected while the transaction is open and
  // announced only after it committed. A rollback, a refusal or a no-op replay announces nothing.
  const transaction = publisher.transaction;
  transaction(() => {
    // Only a new private offer can opt in. Never infer eligibility from a decision time or a replay.
    if (!columnsOf('task_plan_offers').has('handoff_notice')) {
      db.exec('ALTER TABLE task_plan_offers ADD COLUMN handoff_notice INTEGER NOT NULL DEFAULT 0');
    }
    if (!columnsOf('task_plan_steps').has('report_revision')) {
      db.exec('ALTER TABLE task_plan_steps ADD COLUMN report_revision TEXT');
    }
    const taskColumns = columnsOf('task_ledger');
    const eventColumns = columnsOf('task_events');
    const claimColumns = columnsOf('task_notice_claims');
    const itemColumns = columnsOf('task_inbox_items');
    // The execution slot is the one migration whose question is "has this ledger ever had the column", so it is decided
    // from the schema this transaction is about to change, before the ALTER loop adds it.
    const slotColumnIsNew = !taskColumns.has('slot_held');
    for (const [name, definition] of [
      ['blueprint_snapshot', 'TEXT'],
      ['profile_snapshot', 'TEXT'],
      // Legacy columns from the relay slice, inert on purpose (see above).
      ['dispatch_pending', 'INTEGER NOT NULL DEFAULT 0'],
      ['dispatch_epoch', 'INTEGER NOT NULL DEFAULT 0'],
      ['dispatch_attempts', 'INTEGER NOT NULL DEFAULT 0'],
      ['run_fence', 'INTEGER NOT NULL DEFAULT 0'],
      ['admission_contract', 'INTEGER NOT NULL DEFAULT 0'],
      ['heartbeat_at', 'INTEGER'],
      ['stop_attempts', 'INTEGER NOT NULL DEFAULT 0'],
      ['stop_next_at', 'INTEGER NOT NULL DEFAULT 0'],
      // The live columns: the submission fence, the claim lease, the abort debt and the restart count.
      ['admitted_submission_id', 'TEXT'],
      // 1 while this execution has had an admission withdrawn and has not admitted a replacement: the fence refuses every
      // report in that window, named or unnamed (§11 D1).
      ['admission_withdrawn', 'INTEGER NOT NULL DEFAULT 0'],
      // 1 from the moment an admission is authorised until the identity it placed is recorded. The fence refuses every
      // report in that window, so an admission that replaces a submission can never be settled by the one it replaces.
      ['admission_pending', 'INTEGER NOT NULL DEFAULT 0'],
      ['slot_held', 'INTEGER NOT NULL DEFAULT 0'],
      ['resolved_profile', 'TEXT'],
      ['claim_expires', 'INTEGER'],
      ['abort_pending', 'INTEGER NOT NULL DEFAULT 0'],
      ['abort_reason', 'TEXT'],
      ['abort_attempts', 'INTEGER NOT NULL DEFAULT 0'],
      ['attempts', 'INTEGER NOT NULL DEFAULT 0'],
      ['stop_pending', 'INTEGER NOT NULL DEFAULT 0'],
      ['stop_confirmed_at', 'TEXT'],
      // Lineage is additive and nullable: a legacy row has neither column, reads as a Task of no parent and no session,
      // and behaves exactly as it did before this slice.
      ['parent_session_id', 'TEXT'],
      ['task_session_id', 'TEXT'],
      // Tasks created before the finish protocol are legacy rows: they may settle from a worker that never calls finish.
      ['finish_required', 'INTEGER NOT NULL DEFAULT 0'],
      ['finish_accepted_at', 'TEXT'],
      ['finish_summary', 'TEXT'],
      ['handoff_evidence', 'TEXT'],
      ['blocked_reason', 'TEXT'],
      // The category of a failure, beside the sentence that names it. Nullable and additive: a row written before this
      // column existed reads NULL, which the docs state as "before the codes existed" and every query must COALESCE.
      ['failure_code', 'TEXT'],
      // The roll-up a terminal parent leaves: counts and child ids of what it delivered and what it left live, as JSON.
      // A column, not an event, so no notice reader - this build's or an older one's after a rollback - can mistake a
      // record of state for a chat line. Nullable and additive: every row that is not a rolled-up parent reads NULL.
      ['rollup', 'TEXT'],
      ['review_snapshot', 'TEXT'],
      ['review_source_id', 'TEXT'],
      ['review_commit', 'TEXT'],
      ['review_verdict', 'TEXT'],
      ['requires_pr', 'INTEGER NOT NULL DEFAULT 0'],
      // The FIFO parent event a child wait froze when it woke. Null until a wake selects one; a later wake overwrites it
      // only when a genuinely newer wait wakes, which is what keeps a retry on the same event identity.
      ['workflow_wake_seq', 'INTEGER'],
      // Durable hold (#96): nullable columns when a Task enters a bounded hold without consuming slots; hold_epoch
      // increments on each explicit releaseHold so the runtime resets its bounded recovery counters once per release.
      ['hold_code', 'TEXT'],
      ['hold_reason', 'TEXT'],
      ['hold_at', 'TEXT'],
      ['hold_failure_class', 'TEXT'],
      ['hold_attempts', 'INTEGER'],
      ['hold_epoch', 'INTEGER NOT NULL DEFAULT 0'],
    ]) {
      if (!taskColumns.has(name)) db.exec(`ALTER TABLE task_ledger ADD COLUMN ${name} ${definition}`);
    }
    // The indexes follow the columns, so a ledger written by an earlier slice gains both in one transaction. A Pi
    // conversation belongs to at most one Task; the partial unique index is what makes a duplicate binding impossible even
    // if two claims raced, and NULLs (legacy rows, Tasks not yet bound) are not in it.
    db.exec('CREATE INDEX IF NOT EXISTS task_ledger_parent_session ON task_ledger(parent_session_id) WHERE parent_session_id IS NOT NULL');
    // The review identity is read on every review create, so it is indexed, and the index is partial: a row that is not a
    // review is never in it.
    db.exec('CREATE INDEX IF NOT EXISTS task_ledger_review_key ON task_ledger(review_source_id, review_commit) WHERE review_source_id IS NOT NULL');
    // The open-time backfill of the review identity. A review written by an earlier build already stores its binding in
    // `review_snapshot`; the two key columns are filled from it once, so dedupe covers the reviews that exist before this
    // build too - otherwise the first duplicate created after an upgrade would look like the first review of that commit.
    // It only ever fills a NULL column, it never refuses, re-states or removes a row, and a binding that is not valid JSON
    // (nothing in this tree writes one) is left alone: such a row keeps no key and therefore blocks nothing.
    db.exec(`UPDATE task_ledger SET
        review_source_id = json_extract(review_snapshot, '$.sourceTaskId'),
        review_commit = json_extract(review_snapshot, '$.commit')
      WHERE review_snapshot IS NOT NULL AND json_valid(review_snapshot)
        AND json_type(review_snapshot, '$.sourceTaskId') = 'text'
        AND json_type(review_snapshot, '$.commit') = 'text'
        AND (review_source_id IS NULL OR review_commit IS NULL)`);
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS task_ledger_task_session ON task_ledger(task_session_id) WHERE task_session_id IS NOT NULL');
    if (!eventColumns.has('submission_id')) db.exec('ALTER TABLE task_events ADD COLUMN submission_id TEXT');
    if (!eventColumns.has('item_id')) db.exec('ALTER TABLE task_events ADD COLUMN item_id TEXT');
    // -1 is migration debt, not a delivery decision. Startup backfills these rows from Pi before accepting new turns.
    // Keep the marker across a death during migration; all new claims write their own classification explicitly.
    if (!claimColumns.has('before_admission')) db.exec('ALTER TABLE task_notice_claims ADD COLUMN before_admission INTEGER NOT NULL DEFAULT -1');
    if (!claimColumns.has('pi_turn')) db.exec('ALTER TABLE task_notice_claims ADD COLUMN pi_turn TEXT');
    if (itemColumns.has('prompt') && !itemColumns.has('title')) {
      db.exec('ALTER TABLE task_inbox_items RENAME COLUMN prompt TO title');
    } else if (!itemColumns.has('title')) {
      // Defensive: a ledger that has neither name (a shape nothing in this tree writes) gains the column rather than
      // failing to open. Existing rows then read an empty title, and every new park writes its own.
      db.exec("ALTER TABLE task_inbox_items ADD COLUMN title TEXT NOT NULL DEFAULT ''");
    }
    if (!itemColumns.has('body')) db.exec('ALTER TABLE task_inbox_items ADD COLUMN body TEXT');
    for (const [name, definition] of [
      ['choices_json', 'TEXT'],
      ['offer_revision', 'TEXT'],
      ['offer_author', 'TEXT'],
      ['offer_audience', 'TEXT'],
      ['choice_id', 'TEXT'],
      ['responder_actor', 'TEXT'],
      ['responder_kind', 'TEXT'],
      ['receipt_id', 'TEXT'],
      ['superseded_by', 'TEXT'],
      // The item a parked child is really sleeping on. A replacement is a fresh row with its own id, so the row it
      // replaces is the anchor: NULL means "this row is that anchor", which is every offer written before this column.
      ['wait_item_id', 'TEXT'],
    ]) {
      if (!itemColumns.has(name)) db.exec(`ALTER TABLE task_inbox_items ADD COLUMN ${name} ${definition}`);
    }
    // A ledger written by an earlier candidate can hold a resume that was already delivered: the response reached the
    // child, the slot was cleared, but `execution_kind` stayed 'resume' with no item left to deliver. The loop would read
    // that as an empty resume and fail the Task. The recorded delivery on this Task's own item is the durable evidence, so
    // the row goes back to a plain start of the SAME execution instead. Nothing is invented for a row without that
    // evidence: it keeps its shape and is still reported as an unavailable resume.
    db.exec(`UPDATE task_ledger SET execution_kind='start', context=NULL,
      next_at = CASE WHEN status='running' THEN 0 ELSE next_at END
      WHERE execution_kind='resume' AND resume_item_id IS NULL AND execution_id IS NOT NULL
        AND status IN ('queued','running')
        AND EXISTS (SELECT 1 FROM task_inbox_items i WHERE i.task_id = task_ledger.id AND i.delivered_at IS NOT NULL)`);
    // A row cancelled by the relay slice left `stop_attempts` behind and no abort debt. The debt is the same fact as the
    // unconfirmed stop, so it is written for exactly the rows that still owe one.
    db.exec(`UPDATE task_ledger SET abort_pending = CASE WHEN execution_id IS NOT NULL AND stop_confirmed_at IS NULL THEN 1 ELSE abort_pending END,
      stop_pending = CASE WHEN execution_id IS NOT NULL AND stop_confirmed_at IS NULL THEN 1 ELSE stop_pending END
      WHERE status='cancelled' AND stop_confirmed_at IS NULL AND execution_id IS NOT NULL AND abort_pending = 0`);
    // Filling in the execution slot of rows written by an earlier build runs exactly once per ledger: when this migration
    // adds the column. It is never re-applied to a ledger that already has it, because a slot the current build deliberately
    // released - a confirmed withdrawal, a capacity refusal at claim time, a dispatch that deferred - must stay released
    // across a restart. A per-open promotion would hand those rows a slot back on every restart and lease a refusal the
    // room it is supposed to wait for.
    //
    // Two kinds of row are uncertain at that one instant. A *running* row whose stop was not confirmed may still be live,
    // unless its submission was confirmed withdrawn (no admitted id and no open window). A *cancelled* row that still owes
    // its abort is the same uncertainty seen through the tombstone: nobody confirmed the execution stopped, so it may still
    // be live, and the reservation is kept until `dischargeAbort` confirms it and returns the slot. That debt is read from
    // the debt itself and not from an admitted id, because a legacy row can have lost the id while Pi still holds the run.
    // A cancelled row with no execution, and a parked, queued or terminal row, was never holding one and gains nothing: a
    // parked question or queued resume cancelled before its claim cannot reserve room from a historical admission, and the
    // cancelled-abort statement above is what distinguishes the two (it writes no debt for a row with no execution).
    //
    // The withdrawn exception applies to the cancelled branch too, so the upgrade reserves exactly what the running build
    // would: a submission Pi confirmed was never placed is not live on either side of the tombstone, and the shipped
    // `cancel` keeps such a row at no slot while still owing (and retrying) its abort. Reserving it here would block a real
    // queued Task for the whole of an abort round-trip that is answering a submission nobody can be running.
    if (slotColumnIsNew) {
      db.exec(`UPDATE task_ledger SET slot_held=1
        WHERE status='running' AND stop_confirmed_at IS NULL
          AND NOT (admission_withdrawn=1 AND admitted_submission_id IS NULL AND admission_pending=0)`);
      db.exec(`UPDATE task_ledger SET slot_held=1
        WHERE status='cancelled' AND abort_pending=1 AND stop_confirmed_at IS NULL AND execution_id IS NOT NULL
          AND NOT (admission_withdrawn=1 AND admitted_submission_id IS NULL AND admission_pending=0)`);
    }
    const planStepColumns = columnsOf('task_plan_steps');
    if (!planStepColumns.has('expected_repository')) {
      db.exec('ALTER TABLE task_plan_steps ADD COLUMN expected_repository TEXT');
    }
  });

  const row = db.prepare('SELECT * FROM task_ledger WHERE id=?');
  const scoped = db.prepare('SELECT * FROM task_ledger WHERE id=? AND scope=?');
  const planById = db.prepare('SELECT * FROM task_plans WHERE plan_id=?');
  const planByScope = db.prepare('SELECT * FROM task_plans WHERE plan_id=? AND scope=?');
  const planByIdempotency = db.prepare('SELECT * FROM task_plans WHERE scope=? AND idempotency_key=?');
  const sharedFiling = db.prepare('SELECT * FROM shared_plan_filings WHERE offer_id=?');
  const reservedPlan = db.prepare('SELECT offer_id FROM shared_plan_filings WHERE scope=? AND idempotency_key=?');
  const planOfferById = db.prepare('SELECT * FROM task_plan_offers WHERE offer_id=?');
  const planLink = db.prepare(`SELECT 1 FROM task_plan_offers WHERE offer_id=? AND scope=? AND origin_turn_id=?
    AND authority_owner=? AND authority_agent=? AND owner=? AND agent=?`);
  const planDecisionByOffer = db.prepare('SELECT * FROM task_plan_decisions WHERE offer_id=?');
  // The lineage a filed plan recorded: the parent session every step's Task row names. It is read only on replay, to answer
  // the receipt to the parent that filed it and refuse another one.
  const planParentSessions = db.prepare(`SELECT DISTINCT t.parent_session_id AS session
    FROM task_plan_steps s JOIN task_ledger t ON t.id = s.task_id WHERE s.plan_id=?`);
  const stepsByPlan = db.prepare(`SELECT s.*, t.scope, t.owner, t.agent, t.origin_turn_id, t.parent_session_id,
      l.instance AS linked_instance, b.approval_hash AS linked_approval,
      t.execution_id, t.admitted_submission_id, t.status AS task_status, t.blueprint_snapshot AS task_blueprint_snapshot,
      t.handoff_evidence AS task_handoff_evidence, t.review_snapshot AS task_review_snapshot,
      t.review_verdict AS task_review_verdict, t.resume_item_id AS task_resume_item_id,
      t.hold_code AS task_hold_code,
      CASE WHEN l.task_id IS NOT NULL AND b.state IS NOT 'published' THEN 1 ELSE 0 END AS awaiting_board
    FROM task_plan_steps s
    JOIN task_ledger t ON t.id = s.task_id
    LEFT JOIN shared_plan_links l ON l.task_id=t.id
    LEFT JOIN board_dispatch b ON b.task_id=l.task_id
    WHERE s.plan_id=?
    ORDER BY s.step_order`);
  // Match a review actually queued by this settle, not merely an outgoing dependency.
  const approvedHandoff = db.prepare(`SELECT 1 FROM task_plan_steps s
    JOIN task_plan_decisions d ON d.plan_id=s.plan_id AND d.decision='approve'
    JOIN task_plan_offers o ON o.offer_id=d.offer_id AND o.digest=d.digest AND o.handoff_notice=1
    JOIN task_ledger r ON r.id=s.task_id
    WHERE r.id=? AND r.review_source_id=? AND r.scope=? AND r.parent_session_id=?
      AND o.scope=r.scope AND o.parent_session_id=r.parent_session_id
      AND NOT EXISTS (SELECT 1 FROM shared_plan_filings f WHERE f.offer_id=o.offer_id)`);
  const stepByTaskId = db.prepare('SELECT * FROM task_plan_steps WHERE task_id=?');
  const pendingPlanIds = db.prepare(`SELECT DISTINCT p.plan_id FROM task_plans p
    JOIN task_plan_steps s ON s.plan_id = p.plan_id
    JOIN task_ledger t ON t.id = s.task_id
    WHERE s.gate_state = 'waiting_dependencies'
       OR (t.status IN ('done','failed','cancelled') AND s.gate_state <> 'terminal')
    ORDER BY p.created_at, p.rowid`);

  const parseJsonObj = text => {
    if (!text) return undefined;
    try {
      const parsed = JSON.parse(text);
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
    } catch { return undefined; }
  };

  const parseGateReason = text => {
    if (!text) return undefined;
    const obj = parseJsonObj(text);
    if (obj) return obj;
    return typeof text === 'string' && text.length > 0 ? { code: 'blocked', message: text } : undefined;
  };

  const clipPlanMessage = text => {
    if (typeof text !== 'string') return '';
    const normalized = text.replace(/\r\n?/g, '\n').replace(unsafe, '').trim();
    if (normalized.length <= MAX_NOTE) return normalized;
    let cut = normalized.slice(0, MAX_NOTE - 1);
    if (!cut.isWellFormed()) cut = cut.slice(0, -1);
    return `${cut.trimEnd()}…`;
  };

  function formatDependencyReason(depInfo) {
    if (depInfo.reason === 'prerequisite_failed') {
      return clipPlanMessage(`Blocked because prerequisite step(s) failed: ${depInfo.failedNeeds.join(', ')}.`);
    }
    if (depInfo.reason === 'prerequisite_cancelled') {
      return clipPlanMessage(`Blocked because prerequisite step(s) were cancelled: ${depInfo.cancelledNeeds.join(', ')}.`);
    }
    if (depInfo.reason === 'cross_board_dependency') {
      return clipPlanMessage(`Blocked by cross-Board dependency: ${depInfo.crossBoardNeeds.join(', ')}.`);
    }
    const deps = (depInfo.pendingNeeds ?? []).map(entry => `${entry.key} (${entry.status})`).join(', ');
    return clipPlanMessage(`Waiting for prerequisite step(s): ${deps}.`);
  }

  function formatOutcomeReason(failures, requires) {
    const parts = failures.map(failure => {
      const allowed = requires?.[failure.condition];
      if (failure.code === 'verdict_rejected') {
        return `${failure.condition} observed "${failure.observed}" (allowed: ${(allowed ?? []).join(', ')})`;
      }
      if (failure.code === 'unstated_verdict') {
        return `${failure.condition} was unstated (allowed: ${(allowed ?? []).join(', ')})`;
      }
      if (failure.code === 'missing_verdict') {
        return `${failure.condition} has no recorded verdict (allowed: ${(allowed ?? []).join(', ')})`;
      }
      return `${failure.condition} failed (${failure.code}: ${failure.observed})`;
    });
    return clipPlanMessage(`Blocked on outcome condition(s): ${parts.join('; ')}.`);
  }

  function mapBindingFailure(binding, sourceKey) {
    const code = ['handoff_missing', 'invalid_handoff_repository', 'invalid_handoff_base', 'invalid_handoff_commit'].includes(binding.code)
      ? 'missing_handoff'
      : binding.code === 'repository_mismatch'
        ? 'wrong_repository'
        : binding.code;
    let message;
    if (code === 'missing_handoff') {
      message = `Cannot verify immutable handoff from "${sourceKey}": missing repository, base, or commit.`;
    } else if (code === 'wrong_repository') {
      message = `Handoff repository mismatch for "${sourceKey}": expected "${binding.expected}", observed "${binding.observed}".`;
    } else if (code === 'base_mismatch') {
      message = `Handoff base mismatch for "${sourceKey}": expected "${binding.expected}", observed "${binding.observed}".`;
    } else if (code === 'duplicate_review_replay') {
      message = `Commit ${binding.commit} from "${sourceKey}" already has an active or completed review.`;
    } else {
      message = `Cannot bind handoff from "${sourceKey}" (${code}).`;
    }
    return {
      code,
      message: clipPlanMessage(message),
      blockingKeys: [sourceKey],
      sourceKey,
      ...(binding.code !== code && { evaluatorCode: binding.code }),
      ...(binding.expected !== undefined && { expected: binding.expected }),
      ...(binding.observed !== undefined && { observed: binding.observed }),
    };
  }

  function readPlanView(scope, planId, focusTaskId) {
    const plan = planByScope.get(planId, scope);
    if (!plan) return undefined;
    const rows = stepsByPlan.all(plan.plan_id);
    if (rows.length === 0) return undefined;
    const stepByKey = new Map(rows.map(entry => [entry.step_key, entry]));
    let focusStep;
    const steps = rows.map(entry => {
      if (focusTaskId !== undefined && entry.task_id === focusTaskId) focusStep = entry;
      const needs = parseJsonArray(entry.needs_json) ?? [];
      const inputs = parseJsonObj(entry.inputs_json) ?? {};
      const requires = parseJsonObj(entry.requires_json) ?? {};
      const boundHandoff = parseJsonObj(entry.bound_handoff_json);
      const gateReason = parseGateReason(entry.gate_reason);
      const observedVerdicts = {};
      for (const condKey of Object.keys(requires)) {
        const depKey = condKey.endsWith('.verdict') ? condKey.slice(0, -'.verdict'.length) : undefined;
        if (!depKey) continue;
        const depRow = stepByKey.get(depKey);
        if (!depRow) continue;
        if (depRow.task_status === 'done') {
          observedVerdicts[depKey] = depRow.task_review_verdict ? reviewVerdict(depRow.task_review_verdict) : 'missing';
        }
      }
      return {
        key: entry.step_key,
        taskId: entry.task_id,
        status: entry.task_status,
        blueprint: entry.blueprint,
        ...(entry.catalog_revision && { catalogRevision: entry.catalog_revision }),
        ...(entry.blueprint_revision && { blueprintRevision: entry.blueprint_revision }),
        ...(entry.task_review_verdict && { reviewVerdict: reviewVerdict(entry.task_review_verdict) }),
        needs,
        inputs,
        ...(boundHandoff && { boundHandoff }),
        requires,
        ...(Object.keys(observedVerdicts).length > 0 && { observedVerdicts }),
        gateState: entry.gate_state,
        ...(gateReason && { gateReason }),
      };
    });
    return {
      currentStepCatalogRevision: focusStep?.catalog_revision ?? undefined,
      view: {
        planId: plan.plan_id,
        ...(focusStep && { stepKey: focusStep.step_key }),
        board: plan.board,
        channel: plan.channel,
        idempotencyKey: plan.idempotency_key,
        createdAt: plan.created_at,
        updatedAt: plan.updated_at,
        steps,
      },
    };
  }

  function planForTaskView(scope, taskId) {
    const task = scoped.get(taskId, scope);
    if (!task) return undefined;
    const step = stepByTaskId.get(taskId);
    if (!step) return undefined;
    return readPlanView(scope, step.plan_id, taskId);
  }

  // The gate itself is the durable report slot (one row per plan/step). Bind its revision to
  // the actual terminal executions and review pins, not just the reusable exception descriptor.
  function reportRevision(plan, step, byKey, reason) {
    if (!step.parent_session_id || !Array.isArray(reason.blockingKeys)) return null;
    const upstream = reason.blockingKeys.map(key => byKey.get(key));
    if (!upstream.length || ![step, ...upstream].every(s => s && s.scope === plan.scope &&
        s.owner === plan.owner && s.agent === plan.agent && s.origin_turn_id === plan.origin_turn_id &&
        s.parent_session_id === step.parent_session_id)) return null;
    return createHash('sha256').update(JSON.stringify([
      plan.scope, plan.owner, plan.agent, plan.origin_turn_id, step.parent_session_id,
      plan.plan_id, plan.declaration_hash, step.step_key, step.task_id, reason.code, reason.exceptionId, reason.failures,
      upstream.map(s => [s.step_key, s.task_id, s.task_status, s.execution_id, s.admitted_submission_id,
        s.task_review_snapshot, s.task_review_verdict]),
    ])).digest('hex');
  }

  function reconcilePlanStepsInTransaction(planId, now = Date.now()) {
    const plan = planById.get(planId);
    if (!plan) return { updated: 0, released: [], blocked: [] };
    const steps = stepsByPlan.all(planId);
    if (steps.length === 0) return { updated: 0, released: [], blocked: [] };

    const stepByKey = new Map(steps.map(s => [s.step_key, s]));
    const taskStateByKey = new Map(steps.map(s => [s.step_key, s.task_status]));
    const updateGate = db.prepare('UPDATE task_plan_steps SET gate_state=?, gate_reason=?, report_revision=NULL WHERE plan_id=? AND step_key=?');
    const updateBlock = db.prepare('UPDATE task_plan_steps SET gate_state=?, gate_reason=?, report_revision=? WHERE plan_id=? AND step_key=?');
    const releaseStep = db.prepare(`UPDATE task_plan_steps SET gate_state='released', gate_reason=NULL, report_revision=NULL, bound_handoff_json=?
      WHERE plan_id=? AND step_key=?`);
    const queueTask = db.prepare(`UPDATE task_ledger SET status='queued', not_before=0, next_at=0, blocked_reason=NULL,
        review_snapshot=COALESCE(?, review_snapshot),
        review_source_id=COALESCE(?, review_source_id),
        review_commit=COALESCE(?, review_commit),
        updated_at=?
      WHERE id=? AND status='waiting' AND resume_item_id IS NULL AND hold_code IS NULL`);

    const released = [];
    const blocked = [];
    let updated = 0;

    const depInput = {
      board: plan.board,
      tasks: steps.map(s => ({ key: s.step_key, needs: parseJsonArray(s.needs_json) ?? [] })),
    };
    // A private finish remains terminal, but cannot satisfy an edge until
    // the exact Board completion has been independently confirmed.
    const taskStates = Object.fromEntries(steps.map(s => [s.step_key, {
      status: s.awaiting_board && s.task_status === 'done' ? 'waiting' : s.task_status, board: plan.board,
    }]));
    const depResult = evaluateDependencies(depInput, taskStates);
    if (!depResult.ok) return { updated: 0, released: [], blocked: [] };

    for (const step of steps) {
      const ownStatus = taskStateByKey.get(step.step_key);
      const needs = parseJsonArray(step.needs_json) ?? [];
      const inputs = parseJsonObj(step.inputs_json) ?? {};
      const requires = parseJsonObj(step.requires_json) ?? {};

      if (TERMINAL.has(ownStatus)) {
        if (step.gate_state !== 'terminal' || step.gate_reason !== null) {
          updateGate.run('terminal', null, planId, step.step_key);
          updated += 1;
        }
        continue;
      }

      if (needs.length === 0) {
        if (step.gate_state !== 'ready' || step.gate_reason !== null) {
          updateGate.run('ready', null, planId, step.step_key);
          updated += 1;
        }
        continue;
      }

      // Already released from plan gating (now queued/running, or parked on Inbox/hold).
      const alreadyReleased = ownStatus !== 'waiting'
        || step.task_resume_item_id !== null
        || step.task_hold_code !== null;
      if (alreadyReleased) {
        if (step.gate_state !== 'released' || step.gate_reason !== null) {
          updateGate.run('released', null, planId, step.step_key);
          updated += 1;
        }
        continue;
      }

      const depInfo = depResult.byKey[step.step_key];
      if (!depInfo.released) {
        const nextState = (depInfo.reason === 'prerequisite_failed' || depInfo.reason === 'prerequisite_cancelled' || depInfo.reason === 'cross_board_dependency')
          ? 'blocked_dependency'
          : 'waiting_dependencies';
        const blockingKeys = depInfo.reason === 'prerequisite_failed'
          ? depInfo.failedNeeds
          : depInfo.reason === 'prerequisite_cancelled'
            ? depInfo.cancelledNeeds
            : depInfo.reason === 'cross_board_dependency'
              ? depInfo.crossBoardNeeds
              : (depInfo.pendingNeeds ?? []).map(p => p.key);
        const reasonObj = {
          code: depInfo.reason,
          message: formatDependencyReason(depInfo),
          blockingKeys,
          ...(depInfo.pendingNeeds?.length > 0 && { pending: depInfo.pendingNeeds }),
        };
        const encodedReason = JSON.stringify(reasonObj);
        const revision = ['prerequisite_failed', 'prerequisite_cancelled'].includes(depInfo.reason)
          ? reportRevision(plan, step, stepByKey, reasonObj) : null;
        if (step.gate_state !== nextState || step.gate_reason !== encodedReason || step.report_revision !== revision) {
          updateBlock.run(nextState, encodedReason, revision, planId, step.step_key);
          updated += 1;
        }
        if (nextState === 'blocked_dependency') blocked.push({ stepKey: step.step_key, taskId: step.task_id, reason: reasonObj });
        continue;
      }

      // All `needs` are `done`. Verify `inputs.reviewOf` handoff if present.
      let boundHandoff = null;
      let reviewSnapshot = null;
      if (typeof inputs.reviewOf === 'string') {
        const sourceKey = inputs.reviewOf.replace(/\.handoff$/, '');
        const sourceStep = stepByKey.get(sourceKey);
        const sourceTask = sourceStep ? row.get(sourceStep.task_id) : undefined;
        const rawHandoff = parseJsonObj(sourceTask?.handoff_evidence);
        const storedExpected = parseJsonObj(step.expected_repository);
        const ownSnap = pinnedSnapshot(step.task_blueprint_snapshot);
        const sourceSnap = pinnedSnapshot(sourceTask?.blueprint_snapshot);
        const expectedRepoObj = storedExpected ?? ownSnap?.repository ?? sourceSnap?.repository;
        const expectedCandidates = typeof expectedRepoObj === 'string'
          ? (expectedRepoObj.trim() ? [expectedRepoObj] : [])
          : expectedRepoObj
            ? [expectedRepoObj.handoff, expectedRepoObj.remote, expectedRepoObj.repository]
                .filter(v => typeof v === 'string' && v.trim().length > 0)
            : [];
        if (expectedCandidates.length === 0 && expectedRepoObj && typeof expectedRepoObj.name === 'string' && expectedRepoObj.name.trim().length > 0) {
          expectedCandidates.push(expectedRepoObj.name);
        }
        if (expectedCandidates.length === 0) {
          const reasonObj = {
            code: 'missing_repository_binding',
            message: clipPlanMessage(`Cannot bind review handoff from "${sourceKey}": neither the review nor the source Blueprint pins a repository binding.`),
            blockingKeys: [sourceKey],
            sourceKey,
          };
          const encodedReason = JSON.stringify(reasonObj);
          if (step.gate_state !== 'blocked_condition' || step.gate_reason !== encodedReason) {
            updateGate.run('blocked_condition', encodedReason, planId, step.step_key);
            updated += 1;
          }
          blocked.push({ stepKey: step.step_key, taskId: step.task_id, reason: reasonObj });
          continue;
        }
        const rawHandoffRemote = typeof rawHandoff?.handoff === 'string' && rawHandoff.handoff.length > 0
          ? rawHandoff.handoff : undefined;
        const rawRepoField = typeof rawHandoff?.repository === 'string' && rawHandoff.repository.length > 0
          ? rawHandoff.repository : undefined;
        let observedRepo = rawRepoField ?? rawHandoffRemote;
        let expectedRepoForBinding = expectedRepoObj?.handoff && rawHandoffRemote
          ? expectedRepoObj.handoff
          : (expectedRepoObj?.remote ?? expectedRepoObj?.repository ?? expectedCandidates[0]);
        if (rawHandoffRemote && expectedRepoObj?.handoff && rawHandoffRemote !== expectedRepoObj.handoff) {
          observedRepo = rawHandoffRemote;
          expectedRepoForBinding = expectedRepoObj.handoff;
        } else if (rawRepoField && !expectedCandidates.includes(rawRepoField)) {
          observedRepo = rawRepoField;
          expectedRepoForBinding = expectedRepoObj?.remote ?? expectedCandidates[0];
        } else {
          const matchedObserved = [rawHandoffRemote, rawRepoField].find(v => v !== undefined && expectedCandidates.includes(v));
          if (matchedObserved !== undefined) {
            observedRepo = matchedObserved;
            expectedRepoForBinding = matchedObserved;
          }
        }
        const normalizedHandoff = rawHandoff
          ? { ...rawHandoff, ...(observedRepo !== undefined ? { repository: observedRepo } : {}) }
          : null;
        const existingForCommit = sourceTask && typeof rawHandoff?.commit === 'string'
          ? existingReviews.all(plan.scope, sourceTask.id, rawHandoff.commit)
              .filter(entry => entry.id !== step.task_id)
              .map(entry => ({ sourceKey, commit: rawHandoff.commit, status: entry.status, reviewKey: entry.id }))
          : [];
        const binding = materializeReviewBinding({
          sourceKey,
          handoff: normalizedHandoff,
          expectedRepository: expectedRepoForBinding,
          allowPinnedLocalRemote: true,
          existingReviews: existingForCommit,
        });
        if (!binding.ok) {
          const reasonObj = mapBindingFailure(binding, sourceKey);
          const encodedReason = JSON.stringify(reasonObj);
          if (step.gate_state !== 'blocked_condition' || step.gate_reason !== encodedReason) {
            updateGate.run('blocked_condition', encodedReason, planId, step.step_key);
            updated += 1;
          }
          blocked.push({ stepKey: step.step_key, taskId: step.task_id, reason: reasonObj });
          continue;
        }
        boundHandoff = {
          sourceKey,
          sourceTaskId: sourceTask.id,
          repository: binding.binding.repository,
          base: binding.binding.base,
          commit: binding.binding.commit,
          ...(typeof rawHandoff.branch === 'string' && { branch: rawHandoff.branch }),
          ...(typeof rawHandoff.handoff === 'string' && { handoff: rawHandoff.handoff }),
        };
        reviewSnapshot = {
          sourceTaskId: sourceTask.id,
          commit: binding.binding.commit,
          baseSha: binding.binding.base,
          ...(typeof rawHandoff.branch === 'string' && { branch: rawHandoff.branch }),
          ...(typeof rawHandoff.handoff === 'string' && { handoff: rawHandoff.handoff }),
          repository: binding.binding.repository,
        };
      }

      // Evaluate closed `requires` verdict conditions via `evaluateOutcomeConditions`.
      if (Object.keys(requires).length > 0) {
        const upstreamOutcomes = {};
        for (const depKey of needs) {
          const depRow = stepByKey.get(depKey);
          upstreamOutcomes[depKey] = {
            status: taskStateByKey.get(depKey) ?? 'missing',
            ...(depRow?.task_review_verdict ? { verdict: depRow.task_review_verdict } : {}),
          };
        }
        const gate = evaluateOutcomeConditions({ key: step.step_key, needs, requires }, upstreamOutcomes);
        if (!gate.ok) {
          const failures = gate.failures.map(f => ({
            ...f,
            ...(requires[f.condition] ? { allowed: requires[f.condition] } : {}),
          }));
          const reasonObj = {
            code: gate.code,
            message: formatOutcomeReason(failures, requires),
            blockingKeys: gate.exception.blockingKeys,
            exceptionId: gate.exception.id,
            failures,
            authority: gate.authority,
          };
          const encodedReason = JSON.stringify(reasonObj);
          const revision = reportRevision(plan, step, stepByKey, reasonObj);
          if (step.gate_state !== 'blocked_condition' || step.gate_reason !== encodedReason || step.report_revision !== revision) {
            updateBlock.run('blocked_condition', encodedReason, revision, planId, step.step_key);
            updated += 1;
          }
          blocked.push({ stepKey: step.step_key, taskId: step.task_id, reason: reasonObj });
          continue;
        }
      }

      // All edges, bindings, and conditions pass -> release step deterministically to queued!
      const boundJson = boundHandoff ? JSON.stringify(boundHandoff) : null;
      const reviewJson = reviewSnapshot ? JSON.stringify(reviewSnapshot) : null;
      const changed = queueTask.run(
        reviewJson,
        reviewSnapshot?.sourceTaskId ?? null,
        reviewSnapshot?.commit ?? null,
        iso(now),
        step.task_id,
      );
      if (changed.changes === 1) {
        releaseStep.run(boundJson, planId, step.step_key);
        taskStateByKey.set(step.step_key, 'queued');
        released.push({ stepKey: step.step_key, taskId: step.task_id });
        updated += 1;
      }
    }

    if (updated > 0 || released.length > 0) {
      db.prepare('UPDATE task_plans SET updated_at=? WHERE plan_id=?').run(iso(now), planId);
      publisher.bump(plan.owner, TASKS_TOPIC);
      if (released.length > 0) announceWaiting(plan.owner);
    }

    return { updated, released, blocked };
  }

  function reconcilePlanForTaskInTransaction(taskId, now = Date.now()) {
    const step = stepByTaskId.get(taskId);
    if (!step) return undefined;
    return reconcilePlanStepsInTransaction(step.plan_id, now);
  }

  // The one in-transaction filing body shared by the public `filePlan` and an approved plan decision. It never opens its
  // own transaction, so a decision receipt and the plan it authorises commit or roll back together. A caller that already
  // resolved the exact execution (the decision path) passes `resolved` and it is filed unchanged; the legacy `filePlan`
  // path keeps its lazy resolution after the idempotency replay.
  function filePlanInTransaction({
    scope, options, prepared, resolved, declarationHash,
    owner, agent, originTurnId, parentSession, now, rejectExisting = false, reservedOffer,
  }) {
    const validated = prepared.validated;
    if (options.parentExecution !== undefined && options.parentExecution !== null) {
      throw Object.assign(bad(409, 'A plan can only be filed from a Conversation, never from a parent Task execution'), {
        code: 'plan_parent_not_root',
      });
    }
    if (parentSession !== undefined && taskBySession.get(parentSession)) {
      throw Object.assign(bad(409, 'A session that belongs to a Task cannot file a plan'), {
        code: 'plan_parent_not_root',
      });
    }

    const existing = planByIdempotency.get(scope, validated.idempotencyKey);
    if (existing) {
      if (rejectExisting) {
        throw Object.assign(bad(409, 'A plan already exists for this idempotency key'), {
          code: 'plan_already_filed',
          idempotencyKey: validated.idempotencyKey,
        });
      }
      const recordedParents = planParentSessions.all(existing.plan_id).map(entry => entry.session ?? null);
      if (recordedParents.length !== 1 || recordedParents[0] !== (parentSession ?? null)) {
        throw Object.assign(
          bad(409, `Plan idempotency key "${validated.idempotencyKey}" already exists for a different parent`),
          { code: 'idempotency_parent_mismatch', idempotencyKey: validated.idempotencyKey },
        );
      }
      if (existing.owner !== owner || existing.agent !== agent) {
        throw Object.assign(
          bad(409, `Plan idempotency key "${validated.idempotencyKey}" already exists for a different owner or agent`),
          { code: 'idempotency_identity_mismatch', idempotencyKey: validated.idempotencyKey },
        );
      }
      if (existing.declaration_hash !== declarationHash) {
        throw Object.assign(
          bad(409, `Plan idempotency key "${validated.idempotencyKey}" already exists with a different payload`),
          {
            code: 'idempotency_payload_mismatch',
            idempotencyKey: validated.idempotencyKey,
            planId: existing.plan_id,
            expectedDigest: existing.declaration_hash,
            observedDigest: declarationHash,
          },
        );
      }
      const replayed = readPlanView(scope, existing.plan_id);
      return { ...replayed.view, idempotentReplay: true };
    }

    const reservation = reservedPlan.get(scope, validated.idempotencyKey);
    if (reservation && reservation.offer_id !== reservedOffer) throw bad(409, 'Plan key is reserved');
    const execution = resolved ?? resolvePlanFilingExecution(prepared, options);
    if (!execution.ok) {
      throw Object.assign(
        bad(execution.statusCode ?? 400, execution.message ?? `Plan filing preparation failed: ${execution.code}`),
        { code: execution.code },
      );
    }
    const createdAt = iso(now);
    const planId = newId();
    const finishRequired = prepared.finishRequired;

    const insertTask = db.prepare(`INSERT INTO task_ledger(id,scope,owner,agent,origin_turn_id,title,input,parent_session_id,
      blueprint_id,blueprint_revision,blueprint_snapshot,profile_snapshot,requires_pr,status,finish_required,
      not_before,execution_kind,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'start', ?, ?)`);
    const insertStep = db.prepare(`INSERT INTO task_plan_steps(plan_id,step_key,step_order,task_id,blueprint,
      catalog_revision,blueprint_revision,expected_repository,needs_json,inputs_json,requires_json,
      gate_state,gate_reason,bound_handoff_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`);

    const taskStatusByKey = new Map();
    for (const step of validated.plan.tasks) {
      taskStatusByKey.set(step.key, step.needs.length === 0 ? 'queued' : 'waiting');
    }

    for (const { index, step, pin, profileSnapshot, blueprintSnapshot, expectedRepository } of execution.steps) {
      const taskId = newId();
      const status = taskStatusByKey.get(step.key);
      const isRoot = step.needs.length === 0;
      const gateState = isRoot ? 'ready' : 'waiting_dependencies';
      const pending = isRoot ? [] : step.needs.map(dep => ({ key: dep, status: taskStatusByKey.get(dep) ?? 'queued' }));
      const gateReason = isRoot ? null : JSON.stringify({
        code: 'prerequisite_pending',
        message: clipPlanMessage(`Waiting for prerequisite step(s): ${pending.map(p => `${p.key} (${p.status})`).join(', ')}.`),
        blockingKeys: [...step.needs],
        pending,
      });
      const title = plain(step.assignment.split('\n')[0] || step.key, MAX_TITLE);
      insertTask.run(
        taskId,
        scope,
        owner,
        agent,
        originTurnId,
        title,
        plain(step.assignment, MAX_INPUT),
        parentSession ?? null,
        step.blueprint,
        blueprintSnapshot.revision,
        JSON.stringify(blueprintSnapshot),
        profileSnapshot ? JSON.stringify(profileSnapshot) : null,
        0,
        status,
        finishRequired,
        0,
        createdAt,
        createdAt,
      );
      insertStep.run(
        planId,
        step.key,
        index,
        taskId,
        step.blueprint,
        pin.catalogRevision ?? null,
        blueprintSnapshot.revision,
        expectedRepository,
        JSON.stringify(step.needs),
        JSON.stringify(step.inputs),
        JSON.stringify(step.requires),
        gateState,
        gateReason,
      );
    }

    db.prepare(`INSERT INTO task_plans(plan_id,scope,owner,agent,origin_turn_id,board,channel,idempotency_key,
      declaration_hash,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .run(planId, scope, owner, agent, originTurnId, validated.board, validated.channel,
        validated.idempotencyKey, declarationHash, createdAt, createdAt);

    publisher.bump(owner, TASKS_TOPIC);
    announceWaiting(owner);
    const created = readPlanView(scope, planId);
    return { ...created.view, idempotentReplay: false };
  }

  function requirePlanAuthority(options) {
    const authority = configuredPlanAuthority;
    if (!authority) {
      throw Object.assign(bad(403, 'Plan decision authority is not configured'), { code: 'plan_authority_unavailable' });
    }
    if (options?.owner !== authority.planOwner || options?.agent !== authority.planAgent
        || options?.access?.principal !== authority.planAgent
        || (options.consent?.grantedBy !== undefined && options.consent.grantedBy !== authority.planOwner)) {
      throw Object.assign(bad(403, 'Plan identity does not match the configured authority'), {
        code: 'plan_identity_mismatch',
      });
    }
    return authority;
  }

  function evaluateOffer(input) {
    const result = preparePlanFilingForDecision(input);
    if (!result.ok) {
      throw Object.assign(bad(result.statusCode ?? 400, `Invalid plan offer: ${result.code}`), {
        code: result.code, refusal: result,
      });
    }
    if (taskBySession.get(result.bindings.parentSessionId)) {
      throw Object.assign(bad(409, 'A session that belongs to a Task cannot file a plan'), {
        code: 'plan_parent_not_root',
      });
    }
    return result;
  }

  function verifyPlanAction(authority, action, digest, token) {
    const evidence = authority.verify({ token, action, owner: authority.owner, agent: authority.agent, digest });
    if (evidence?.owner !== authority.owner || evidence.action !== action || !evidence.kid
        || !Number.isSafeInteger(evidence.exp)) throw bad(403, 'Missing plan approval evidence');
    return evidence;
  }

  // The trusted ledger API predates the worker route. Only the latter requires a signed proposal,
  // verified over the exact resolution before any insert or replay. It is never a plan.file decision.
  function recordOffer(input, authorize) {
    const { declaration, options, scope, parentSessionId, originTurnId, owner, agent, offerId } = input;
    const authority = requirePlanAuthority(options);
    return transaction(() => {
      const { digest, shared } = evaluateOffer({
        declaration, options, scope, parentSessionId, originTurnId, owner, agent, offerId,
      });
      authorize(authority, digest);
      const existing = planOfferById.get(offerId);
      if (existing) {
        if (existing.digest !== digest || existing.authority_owner !== authority.owner
            || existing.authority_agent !== authority.agent) {
          throw Object.assign(bad(409, 'This offer already exists with a different payload or authority'), {
            code: 'offer_revision_mismatch',
          });
        }
        return { offerId, digest };
      }
      db.prepare(`INSERT INTO task_plan_offers(offer_id,scope,owner,agent,authority_owner,authority_agent,
        parent_session_id,origin_turn_id,declaration_json,digest,created_at,handoff_notice)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(offerId, scope, owner, agent, authority.owner, authority.agent, parentSessionId, originTurnId,
          JSON.stringify(declaration), digest, iso(options.now ?? Date.now()), shared ? 0 : 1);
      return { offerId, digest };
    });
  }

  function scopedOffer(authority, scope, offerId, options) {
    const offer = planOfferById.get(offerId);
    if (!offer || offer.scope !== scope || offer.authority_owner !== authority.owner
        || offer.origin_turn_id !== options.originTurnId || offer.parent_session_id !== sessionIdentity(options.parentSessionId)
        || offer.authority_agent !== authority.agent || offer.owner !== authority.planOwner
        || offer.agent !== authority.planAgent) {
      throw Object.assign(bad(404, 'Plan offer not found'), { code: 'plan_offer_not_found' });
    }
    return offer;
  }

  function revalidateOffer(offer, options) {
    const evaluation = evaluateOffer({
      declaration: JSON.parse(offer.declaration_json), options, scope: offer.scope, offerId: offer.offer_id,
      owner: offer.owner, agent: offer.agent, parentSessionId: offer.parent_session_id,
      originTurnId: offer.origin_turn_id,
    });
    if (evaluation.digest !== offer.digest) {
      throw Object.assign(bad(409, 'Plan offer revision mismatch'), { code: 'offer_revision_mismatch' });
    }
    return evaluation;
  }

  // The three lineage reads. The relation is a column: a child is found by the session it was created from, and a Task's
  // own Pi conversation resolves back to the one row bound to it - never by looking at turns.
  const taskBySession = db.prepare('SELECT * FROM task_ledger WHERE task_session_id=?');
  const childRows = db.prepare('SELECT * FROM task_ledger WHERE scope=? AND parent_session_id=? ORDER BY created_at, rowid');
  // The bounded child page, under the create-time identity fence: a row is a child of the Task its session names only when
  // it shares that Task's scope, owner and agent and is a different row. A session that binds no Task (the owner's
  // Conversation a root Task was asked from) has no Task row to compare with, and keeps the scope as its only fence - which
  // is the fence `create` applied to it too, since nothing else could have written the edge.
  const childPageSql = `SELECT c.* FROM task_ledger c
    LEFT JOIN task_ledger p ON p.task_session_id = c.parent_session_id
    WHERE c.scope=? AND c.parent_session_id=?
      AND (p.id IS NULL OR (p.scope = c.scope AND p.owner = c.owner AND p.agent = c.agent AND p.id <> c.id))
    ORDER BY c.created_at, c.rowid`;
  const unfinishedChildren = db.prepare(`SELECT count(*) AS count FROM task_ledger
    WHERE scope=? AND parent_session_id=? AND status IN ('queued','running','waiting')`);
  // The fan-out cap's own count, which is *not* `unfinishedChildren`: a child parked on a person's answer holds no run, so
  // it may not consume the parent's fan-out room.
  const activeChildren = db.prepare(`SELECT count(*) AS count FROM task_ledger
    WHERE scope=? AND parent_session_id=? AND status IN ('queued','running')`);
  // Execution capacity (issue #99). A *reservation* is a durable row that holds a slot (`slot_held=1`): a running execution
  // that may be live - including an uncertain live submission, a resume re-driven after a restart, and a cancelled execution
  // whose stop nobody has confirmed - or a row that was cancelled while its placement was still in flight. The slot is a row
  // fact rather than a status derivation on purpose: a parked question, a queued obligation, a confirmed withdrawn cooldown
  // and a confirmed stop all return it, and a parked or queued cancellation does not inherit one from a historical admitted
  // id. The read is taken inside the claim's immediate transaction, so it counts the commitments of every handle and of the
  // previous process, never just this one's memory.
  // The reservations the policy counts are one statement: the Task rows that hold a slot plus the live branch reservations
  // beside them, in the shape the same bucket reader takes. A branch holds one slot while Pi has not confirmed the exact
  // submission it bound has ended. One read of both tables is one snapshot, so the total and the buckets a waiting note
  // shows cannot disagree with each other, and every capacity decision below takes that snapshot inside its immediate
  // transaction - so a branch and a Task cannot both take the last slot.
  const reservedRows = db.prepare(`SELECT resolved_profile, profile_snapshot, blueprint_snapshot FROM task_ledger
    WHERE slot_held=1
    UNION ALL SELECT resolved_profile, NULL, NULL FROM branch_reservations WHERE settled_at IS NULL`);
  // The branch reservation reads beside them. One row per branch execution, found by either half of its key, and a bounded
  // read of the live rows that owe an answer before they can be settled - the restart reconciliation reads *what is owed*,
  // it never schedules anything itself.
  const branchByExecution = db.prepare('SELECT * FROM branch_reservations WHERE branch_execution_id=?');
  const branchByRequest = db.prepare('SELECT * FROM branch_reservations WHERE request_id=?');
  const branchBySubmission = db.prepare('SELECT * FROM branch_reservations WHERE submission_id IS NOT NULL AND submission_id=?');
  // Every reservation nobody has released: a pending one that has no submission yet and a bound one that has a submission
  // Pi has not confirmed ended. Both owe an answer before they can be settled, so the restart read returns both.
  const branchUnsettled = db.prepare(`SELECT * FROM branch_reservations
    WHERE settled_at IS NULL ORDER BY created_at, rowid`);
  const branchActiveRows = db.prepare('SELECT resolved_profile FROM branch_reservations WHERE settled_at IS NULL');
  const addBranchReservation = db.prepare(`INSERT INTO branch_reservations
    (id, branch_execution_id, request_id, resolved_profile, submission_id, created_at, updated_at)
    VALUES(?,?,?,?,NULL,?,?)`);
  // A reservation's projection. `state` is derived, not stored: a row is `pending` until Pi admits the submission it was
  // made for, `bound` once the exact identity is recorded, and `settled` only after confirmed evidence released it.
  const branchView = row => row && {
    id: row.id,
    branchExecutionId: row.branch_execution_id,
    requestId: row.request_id,
    profileId: row.resolved_profile ?? null,
    submissionId: row.submission_id ?? null,
    state: row.settled_at !== null ? 'settled' : (row.submission_id === null ? 'pending' : 'bound'),
    createdAt: row.created_at,
    settledAt: row.settled_at ?? null,
    settleReason: row.settle_reason ?? null,
  };
  // The owners who can be reading a waiting note: one row per owner that has a row the derivation below can explain. A
  // reservation moving is news to every one of them, not only to the owner whose row moved, because the bound every note
  // compares is the worker's. An owner-facing block is left out: that row says nothing, so a capacity note cannot appear
  // beside it. The read is cheap and bounded by the owners of this pod's live Task work, and it never writes.
  const waitingOwners = db.prepare(`SELECT DISTINCT owner FROM task_ledger
    WHERE slot_held=0 AND blocked_reason IS NULL AND status IN ('queued','running')`);
  // Every durable holder of a worker slot this policy must count: the Task rows that hold one (excluding `excludeTaskId`
  // when an acquisition re-checks the bucket its own row is about to be charged to) plus every live branch reservation. One
  // read for the total, the buckets and the waiting derivation, so a note and a refusal can never disagree.
  const capacityHolders = excludeTaskId => excludeTaskId === undefined
    ? reservedRows.all()
    : [...slotsExcept.all(excludeTaskId), ...branchActiveRows.all()];
  // The same reservations, counted by bucket, for the waiting projection below. It is one read of the rows the bound
  // itself compares, so a note about a full worker can never disagree with the claim that refused: `nextClaim` and this
  // both read `slot_held=1` under the same `capacityBucket` precedence. It is empty when the boundary asked for no
  // capacity at all, because then there is no bound to be full.
  function capacityUsage() {
    if (capacity.off) return undefined;
    const reserved = capacityHolders();
    const limits = capacity.profileLimits;
    const buckets = new Map();
    if (limits !== undefined) {
      for (const reservedRow of reserved) {
        const bucket = capacityBucket(reservedRow, limits);
        buckets.set(bucket, (buckets.get(bucket) ?? 0) + 1);
      }
    }
    return { total: reserved.length, buckets, limits };
  }
  // Why an eligible Task is not being admitted, read from that same policy at the moment of the read. It is deliberately
  // a *derivation*, never a record: nothing is written when a claim is refused and nothing is replayed later, so a freed
  // slot, a lowered-then-raised bound and an expired retry horizon all make the note disappear on the next read instead of
  // leaving a historical refusal on screen. The exhaustive list of what says nothing here is the point:
  //
  //   * a row that holds a slot (`slot_held=1`) - it is not being kept out of anything, and a full worker is often full of
  //     that very row;
  //   * an owner-facing block (`blocked_reason`) - the reason the person must read is already on screen, and a capacity
  //     note beside it would compete with the thing that actually has to change;
  //   * a scheduled row - it waits for its `notBefore`, which is its own field;
  //   * a parked (`waiting`), terminal, or not-yet-eligible row, and a running row whose admission window is open;
  //   * any row at all when the boundary configured no capacity.
  //
  // Two reasons are claims about the bound and are only made while it is full *now*: `capacity` (the worker's total) and
  // `profile` (the row's own bucket, the id the map names, never another row's). `retry` is the weaker fact and says only
  // what the ledger knows - this row's next admission is at a time still ahead - which is what a refusal that has since
  // been cleared leaves behind. Nothing here names another Task, its owner or its scope: a count of busy slots is the
  // whole disclosure, and it is the one fact a reader needs to understand the wait.
  function waitingFor(task, usage, now) {
    if (usage === undefined || task.blocked_reason || task.slot_held === 1) return undefined;
    const queued = task.status === 'queued';
    const resuming = task.status === 'running' && task.admission_pending === 0 &&
      (task.admitted_submission_id === null || task.admitted_submission_id === undefined);
    if (!queued && !resuming) return undefined;
    if (queued && task.not_before > now) return undefined;
    const retryAt = task.next_at > now ? iso(task.next_at) : undefined;
    if (capacity.maxRunningTasks !== undefined && usage.total >= capacity.maxRunningTasks) {
      return { reason: 'capacity', used: usage.total, limit: capacity.maxRunningTasks, ...(retryAt && { retryAt }) };
    }
    if (usage.limits !== undefined) {
      const bucket = capacityBucket(task, usage.limits);
      const limit = usage.limits[bucket];
      const used = usage.buckets.get(bucket) ?? 0;
      if (limit !== undefined && used >= limit) {
        return { reason: 'profile', profile: bucket, used, limit, ...(retryAt && { retryAt }) };
      }
    }
    // Neither bound holds it back at this read, so no capacity is claimed: only the row's own horizon, stated as that.
    return retryAt === undefined ? undefined : { reason: 'retry', retryAt };
  }
  // A revision is per owner and a waiting note is worker-wide, so a capacity move is announced to every reader it can
  // reach - not only to the owner whose row took or gave the slot back. `announced` is the owner the mutation already told
  // with its own bump: a revision counts changes, not readers, so it is not moved twice. With no capacity configured there
  // is no note anywhere and nothing to announce.
  function announceWaiting(announced) {
    if (capacity.off) return;
    for (const { owner } of waitingOwners.all()) {
      if (owner !== announced) publisher.bump(owner, TASKS_TOPIC);
    }
  }
  // The legacy selection: one ordered read of the head. `/tests` rely on this ordering, and a store opened without capacity
  // options must select exactly this row - the new options are a bounded admission, not another scheduler.
  const headClaim = db.prepare(`SELECT * FROM task_ledger WHERE status='queued' AND hold_code IS NULL AND not_before<=? AND next_at<=?
    ORDER BY not_before, rowid LIMIT 1`);
  // The capacity-aware scan. A full profile bucket is skipped rather than blocking every Task queued behind it, so the
  // batch continues from the last candidate seen (ordered by the same `not_before, rowid` as the head read) and the first
  // candidate whose bucket has room is the one claimed.
  const claimCandidates = db.prepare(`SELECT rowid AS row_id, * FROM task_ledger
    WHERE status='queued' AND hold_code IS NULL AND not_before<=? AND next_at<=?
      AND (? IS NULL OR not_before > ? OR (not_before = ? AND rowid > ?))
    ORDER BY not_before, rowid LIMIT ?`);

  // The one row a claim may take at `now`, or `undefined` when nothing fits. With no capacity options this is the old head
  // read. With them, the total is refused before any candidate is read, and the profile scan starts only when a profile is
  // actually limited - a total-only policy cannot block on a full bucket, so it keeps the head read's own answer and cost.
  // A limit that is lowered under already-reserved work leaves those executions alone: none is cancelled and none is
  // deferred, it simply admits nothing new until the reservations fall back inside the new bound.
  function boardAllows(task) {
    const link = boardLink.get(task.id);
    return !link || (link.root !== null && boardAdmission?.(link, task) === true);
  }
  function nextClaim(now, privateOnly = false) {
    const allowed = task => privateOnly ? !boardLink.get(task.id) : boardAllows(task);
    // A disconnected Board must not reserve a slot or block private work.
    const head = headClaim.get(now, now);
    if (!head) return;
    if (capacity.off && allowed(head)) return head;
    const reserved = capacityHolders();
    if (capacity.maxRunningTasks !== undefined && reserved.length >= capacity.maxRunningTasks) return undefined;
    const limits = capacity.profileLimits;
    if (limits === undefined && allowed(head)) return head;
    const used = new Map();
    if (limits) for (const reservedRow of reserved) {
      const bucket = capacityBucket(reservedRow, limits);
      used.set(bucket, (used.get(bucket) ?? 0) + 1);
    }
    const hasRoom = row => {
      if (!allowed(row)) return false;
      if (!limits) return true;
      const bucket = capacityBucket(row, limits);
      const limit = limits[bucket];
      return limit === undefined || (used.get(bucket) ?? 0) < limit;
    };
    let afterNotBefore;
    let afterRowid = 0;
    for (;;) {
      const batch = claimCandidates.all(now, now, afterNotBefore ?? null, afterNotBefore ?? null, afterNotBefore ?? null,
        afterRowid, CLAIM_CANDIDATE_BATCH);
      if (batch.length === 0) return undefined;
      for (const candidate of batch) if (hasRoom(candidate)) return candidate;
      const last = batch[batch.length - 1];
      afterNotBefore = last.not_before;
      afterRowid = last.row_id;
    }
  }

  // Only for explicitly joined Boards and signed plan steps. Read active
  // pins, not historical receipts or the whole private backlog.
  const dueRoot = db.prepare(`SELECT t.rowid AS row_id, t.* FROM board_dispatch b
    JOIN task_ledger t ON t.id=b.task_id WHERE b.root=? AND b.grant_hash=? AND b.state='linked'
      AND t.status='queued' AND t.hold_code IS NULL AND t.not_before<=? AND t.next_at<=?`);
  const served = db.prepare('SELECT served FROM board_turn WHERE lane=?');
  const advanceLane = db.prepare(`INSERT OR REPLACE INTO board_turn(lane,served)
    VALUES(?,(SELECT COALESCE(MAX(served),0)+1 FROM board_turn))`);
  function joinedClaim(queue, now) {
    const usage = capacityUsage();
    if (capacity.maxRunningTasks === undefined || usage.total >= capacity.maxRunningTasks) return;
    const choices = [];
    const personal = nextClaim(now, true);
    if (personal) choices.push({ task: personal, lane: '', served: served.get('')?.served ?? 0 });
    for (const { root, grantHash, instance } of queue.assignments) {
      const task = dueRoot.get(root, grantHash, now, now);
      if (!task || waitingFor(task, usage, now)) continue;
      const profile = pinnedSnapshot(task.profile_snapshot)?.id;
      if (!profile || profiles.cooling(profile, now)) continue;
      const live = boardAllows(task);
      if (!live && !queue.eligible(root, task)) continue;
      choices.push({ task, lane: instance, served: served.get(instance)?.served ?? 0,
        prepare: live ? undefined : root, acquired: live });
    }
    // Complete a winning acquisition before starting another. Otherwise
    // least recently served wins; within one Board keep ledger order.
    return choices.sort((a, b) => Number(!!b.acquired) - Number(!!a.acquired)
      || a.served - b.served || a.task.not_before - b.task.not_before
      || (a.task.row_id ?? 0) - (b.task.row_id ?? 0))[0];
  }

  // Every other committed slot, excluding one row: an acquisition re-checks the bucket the row is about to be charged to,
  // and its own current reservation must not count against it. One slot is one row, so `slot_held=1` is already the total.
  const slotsExcept = db.prepare(`SELECT id, resolved_profile, profile_snapshot, blueprint_snapshot FROM task_ledger
    WHERE slot_held=1 AND id<>?`);

  // Take an execution slot for one running row, atomically with the read that decides it. This is the same decision `claim`
  // makes, in the moment a retry or a legacy assignment is about to admit: the total and the profile bucket are checked
  // against the durable reservations of every handle, the resolved profile is recorded even when the acquisition is refused
  // (so the next claim charges the right bucket instead of `default`), and a refusal gives the slot back rather than leaving
  // a claimer parked on it. It returns `{ held: true }` or a refusal with its reason; the caller is expected to defer, and
  // this write already sets the retry horizon so a refusal cannot become a hot loop even if it does not.
  function acquireSlotIn({ taskId, executionId, profileId, now = Date.now() }) {
    const task = row.get(taskId);
    if (!task || task.status !== 'running' || task.execution_id !== executionId) return { held: false, reason: 'not_current' };
    const resolved = typeof profileId === 'string' && profileId.length > 0 ? profileId
      : (typeof task.resolved_profile === 'string' && task.resolved_profile.length > 0 ? task.resolved_profile : undefined);
    if (resolved !== undefined && resolved !== task.resolved_profile) {
      db.prepare('UPDATE task_ledger SET resolved_profile=?, updated_at=? WHERE id=?').run(resolved, iso(now), taskId);
    }
    // A reassignment of a reservation that is already held keeps the row's one slot but moves the bucket that slot is
    // charged to, so the note another owner reads can change without `slot_held` moving at all. It is read here, from the
    // same map the projection uses, so the announcement below follows the bucket and never the column.
    let bucketMoved = false;
    if (!capacity.off) {
      const reserved = capacityHolders(taskId);
      const release = reason => {
        const heldBefore = task.slot_held === 1;
        db.prepare(`UPDATE task_ledger SET slot_held=0, next_at=?, updated_at=?
          WHERE id=? AND execution_id=? AND status='running'`).run(now + CAPACITY_RETRY_MS, iso(now), taskId, executionId);
        // A capacity refusal is not an answer about the provider, so a single probe this dispatch took before the refusal is
        // handed back rather than held for the rest of its lease by a Task that will not run. A Task holding no lease is a
        // no-op, and the profile-breaker's own rules (one probe, a lease, the deadline clamps) are untouched.
        if (resolved !== undefined) {
          try { profiles.settleProbeWithinTransaction({ profileId: resolved, taskId, outcome: 'failed', now }); } catch { /* forfeit on expiry */ }
        }
        // A returned slot is news to every reader a note can reach; a row that already held none changed only its own
        // retry horizon, which is its own owner's note.
        if (heldBefore) announceWaiting(); else publisher.bump(task.owner, TASKS_TOPIC);
        return { held: false, reason, ...(resolved !== undefined && { profileId: resolved }) };
      };
      if (capacity.maxRunningTasks !== undefined && reserved.length >= capacity.maxRunningTasks) {
        return release('capacity');
      }
      const limits = capacity.profileLimits;
      if (limits !== undefined) {
        const bucket = capacityBucket({ ...task, resolved_profile: resolved ?? task.resolved_profile }, limits);
        bucketMoved = resolved !== undefined && bucket !== capacityBucket(task, limits);
        const limit = limits[bucket];
        if (limit !== undefined) {
          const used = reserved.reduce((count, other) => count + (capacityBucket(other, limits) === bucket ? 1 : 0), 0);
          if (used >= limit) return release('profile');
        }
      }
    }
    db.prepare(`UPDATE task_ledger SET slot_held=1, updated_at=?
      WHERE id=? AND execution_id=? AND status='running'`).run(iso(now), taskId, executionId);
    // Re-taking a slot the row already held is the same reservation every other reader already sees - unless the bucket it
    // is charged to moved, which changes what those readers are told. Taking one it gave back - after a confirmed
    // withdrawal - fills the bound again, so it is announced like a claim.
    if (task.slot_held !== 1 || bucketMoved) announceWaiting();
    return { held: true, ...(resolved !== undefined && { profileId: resolved }) };
  }
  // The roll-up's own reads. They are the ledger's aggregate, not its history: a parent that delegated over and over has
  // a child list nobody bounds, and building one record by loading all of it under a terminal write lock is the cost this
  // avoids. The counts come back as one row per status, the live ids are the twelve the record names (with their own
  // count for the `more` field), and the total is what says whether there is anything to record at all.
  const rollupCounts = db.prepare(`SELECT status, count(*) AS count FROM task_ledger
    WHERE scope=? AND parent_session_id=? GROUP BY status`);
  const rollupLive = db.prepare(`SELECT id, status FROM task_ledger
    WHERE scope=? AND parent_session_id=? AND status NOT IN ('done','failed','cancelled') ORDER BY created_at, rowid LIMIT ?`);
  const rollupLiveCount = db.prepare(`SELECT count(*) AS count FROM task_ledger
    WHERE scope=? AND parent_session_id=? AND status NOT IN ('done','failed','cancelled')`);
  // The roll-up is written once per parent row, by whichever path reached the terminal state first. The write is
  // conditional on the column still being NULL, so two paths racing in one file cannot produce a second record.
  const writeRollupRow = db.prepare('UPDATE task_ledger SET rollup=? WHERE id=? AND rollup IS NULL');
  // Every review of one (source Task, commit), newest first. It reads the two key columns rather than the JSON binding: the
  // key is what a create compares, and the backfill at open gives every review written by an earlier build those columns.
  // Newest first because both questions a create asks this set are about the *current* state of the key: whether one is in
  // flight (at most one can be - a second create in flight is refused, so the order cannot change that answer) and, once
  // one has answered, which verdict stands. A re-reviewed key has several finished rows and only the latest is its verdict.
  const existingReviews = db.prepare(`SELECT id, status, review_verdict FROM task_ledger
    WHERE scope=? AND review_source_id=? AND review_commit=? ORDER BY created_at DESC, rowid DESC`);
  // The orphans read: a still-live child of a parent that ended without it. The parent's own outcome event is the anchor
  // for "how long has this child outlived its parent", because a terminal row's `updated_at` keeps moving (a discharged
  // abort stamps it), while the outcome event is written once, in the transaction that ended the parent.
  const orphanRows = db.prepare(`SELECT c.id, c.status, c.created_at, c.updated_at,
      p.id AS parent_id, p.status AS parent_status, p.failure_code AS parent_failure_code,
      p.updated_at AS parent_updated_at,
      (SELECT max(e.created_at) FROM task_events e WHERE e.task_id = p.id AND e.kind='outcome') AS parent_outcome_at
    FROM task_ledger c JOIN task_ledger p ON p.task_session_id = c.parent_session_id AND p.scope = c.scope
    WHERE c.scope = ? AND c.status IN ('queued','running','waiting') AND p.status IN ('failed','cancelled')
    ORDER BY c.updated_at, c.id`);
  const itemList = db.prepare('SELECT *, rowid AS seqrowid FROM task_inbox_items WHERE task_id=? ORDER BY rowid DESC LIMIT ?');
  const progressList = db.prepare('SELECT * FROM task_progress WHERE task_id=? ORDER BY seq DESC LIMIT ?');
  // The page's own projection, in a fixed number of statements however many rows it carries. The newest progress note and the
  // newest Inbox item of every row are one `GROUP BY` each, the parent Task a session resolves to is one `IN` read, and the
  // direct-child tally is one `GROUP BY` over the page's parents - never a scan of each parent's history in turn. What bounds
  // them is the caller's page (`ACTIVE_LIMIT`, `HISTORY_PAGE`, `MAX_LIST`, and the child page below).
  const marks = count => Array.from({ length: count }, () => '?').join(', ');
  function pageReads(rows) {
    const progress = new Map();
    const items = new Map();
    const parents = new Map();
    const tallies = new Map();
    const ids = rows.map(task => task.id);
    if (ids.length === 0) return { progress, items, parents, tallies };
    for (const note of db.prepare(`SELECT p.task_id AS task_id, p.note AS note FROM task_progress p
      JOIN (SELECT task_id, MAX(seq) AS seq FROM task_progress WHERE task_id IN (${marks(ids.length)}) GROUP BY task_id) newest
        ON newest.task_id = p.task_id AND newest.seq = p.seq`).all(...ids)) {
      progress.set(note.task_id, note.note);
    }
    for (const item of db.prepare(`SELECT i.id, i.task_id, i.kind, i.title, i.status, i.offer_audience FROM task_inbox_items i
      JOIN (SELECT task_id, MAX(rowid) AS rowid FROM task_inbox_items WHERE task_id IN (${marks(ids.length)}) GROUP BY task_id) newest
        ON newest.rowid = i.rowid`).all(...ids)) {
      items.set(item.task_id, item);
    }
    const sessions = [...new Set(rows.map(task => task.parent_session_id).filter(session => session))];
    if (sessions.length > 0) {
      // `task_ledger_task_session` is unique, so one session is at most one row and a tally can be keyed by the session.
      for (const parent of db.prepare(`SELECT id, title, scope, owner, agent, task_session_id FROM task_ledger
        WHERE task_session_id IN (${marks(sessions.length)})`).all(...sessions)) {
        parents.set(parent.task_session_id, parent);
      }
    }
    // The children of every parent on this page, counted only where the edge is one `create` could have written: the child
    // in the parent's own scope, owner and agent, naming the parent's own session, and never the parent itself (a self-link).
    // An edge that fence refuses is no child, so it is counted for neither side.
    for (const tally of db.prepare(`SELECT c.parent_session_id AS session, count(*) AS total,
      COALESCE(SUM(c.status IN ('queued','running','waiting')), 0) AS active
      FROM task_ledger c JOIN task_ledger p ON p.task_session_id = c.parent_session_id
      WHERE p.id IN (${marks(ids.length)})
        AND c.scope = p.scope AND c.owner = p.owner AND c.agent = p.agent AND c.id <> p.id
      GROUP BY c.parent_session_id`).all(...ids)) {
      tallies.set(tally.session, tally);
    }
    return { progress, items, parents, tallies };
  }
  const operation = db.prepare('SELECT task_id, kind, receipt FROM task_operations WHERE key=?');
  const addOperation = db.prepare('INSERT INTO task_operations(key,task_id,kind,receipt,created_at) VALUES(?,?,?,?,?)');
  const addEvent = db.prepare('INSERT INTO task_events(task_id,scope,kind,text,created_at) VALUES(?,?,?,?,?)');
  const addInboxEvent = db.prepare('INSERT INTO task_events(task_id,scope,kind,text,created_at,item_id) VALUES(?,?,?,?,?,?)');
  // The parent-outcome reads. The lineage is the ledger's own: a child names its parent's Pi conversation as its
  // `parent_session_id`, so only a terminal child of *this* parent in the same scope/owner/agent can be offered. The receipt
  // is the consumption marker; `delivered_at` is deliberately not consulted, because that is the owner chat's own notice.
  const pendingParentEvent = db.prepare(`SELECT e.seq FROM task_events e
    JOIN task_ledger c ON c.id = e.task_id
    JOIN task_ledger p ON p.id = ? AND p.scope = ?
    WHERE e.kind='outcome' AND c.parent_session_id = p.task_session_id
      AND c.scope = p.scope AND c.owner = p.owner AND c.agent = p.agent
      AND c.status IN ('done','failed','cancelled')
      AND NOT EXISTS (SELECT 1 FROM task_parent_receipts r WHERE r.seq = e.seq)
    ORDER BY e.seq LIMIT 1`);
  const parentOutcomeChild = db.prepare(`SELECT c.* FROM task_events e
    JOIN task_ledger c ON c.id = e.task_id
    JOIN task_ledger p ON p.id = ? AND p.scope = ?
    WHERE e.seq = ? AND e.kind='outcome' AND c.parent_session_id = p.task_session_id
      AND c.scope = p.scope AND c.owner = p.owner AND c.agent = p.agent
      AND c.status IN ('done','failed','cancelled')`);
  const parentOutcomeEvent = db.prepare(`SELECT e.seq, e.kind, e.task_id AS child_task_id, c.scope AS child_scope,
    c.owner AS child_owner, c.agent AS child_agent, c.status AS child_status, c.parent_session_id
    FROM task_events e JOIN task_ledger c ON c.id = e.task_id WHERE e.seq = ?`);
  const parentReceipt = db.prepare('SELECT * FROM task_parent_receipts WHERE seq=?');
  const addParentReceipt = db.prepare(`INSERT INTO task_parent_receipts(seq,parent_task_id,child_task_id,submission_id,created_at)
    VALUES(?,?,?,?,?)`);
  // The notice partition (design §6). Two shapes of event are housekeeping rather than a notice the model has to carry:
  //
  //   * a **root** Task's terminal outcome. `dueConversationEvent` offers it to its Conversation, and that Pi steer is its
  //     model delivery path - a second `taskNotices` line would put the same outcome in context twice. The owner-facing read
  //     keeps it: it stays the notice the Conversation already shows, with its Task id, kind and title.
  //   * a **descendant's** outcome/blocked/response. That is the child's housekeeping inside a root the owner already reads,
  //     and it is visible in the Tasks view; it must not flood the Conversation or spend the model's context. A descendant's
  //     Inbox question/report is not housekeeping - it is the owner's own turn - so it stays a notice, visible and
  //     promptable, under the same Task id and scope it always had.
  //
  // The predicates are spelled once and shared with `dueConversationEvent`, so "eligible for the Conversation" and
  // "excluded from the model path" cannot drift apart - including the event kind, so a root's *earlier* Inbox or blocked
  // notice is not swept away by its later terminal status. A Task with no parent session (a legacy row), a parent identifier
  // no Task row binds, or a parent row in another scope/owner is not a descendant and keeps the legacy notice behaviour. An
  // accepted or deferred Conversation receipt does not hand the event back to the model: the steer either delivered it or is
  // still retrying, and neither is a reason to prompt it as a notice.
  const conversationOutcome = (event, task) => `(${event}.kind='outcome'
    AND ${task}.parent_session_id IS NOT NULL
    AND ${task}.status IN ('done','failed','cancelled')
    AND ${task}.parent_session_id GLOB '[1-9]*' AND ${task}.parent_session_id NOT GLOB '*[^0-9]*'
    AND length(${task}.parent_session_id) <= 15
    AND NOT EXISTS (SELECT 1 FROM task_ledger b WHERE b.task_session_id = ${task}.parent_session_id))`;
  const descendantHousekeeping = (event, task) => `(${event}.kind IN ('outcome','blocked','response')
    AND ${task}.parent_session_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM task_ledger p WHERE p.task_session_id = ${task}.parent_session_id
      AND p.scope = ${task}.scope AND p.owner = ${task}.owner))`;
  // Steering's two ledger rows - applied and expired - are the Task's own audit of one steer, beside the progress note that
  // already states it. Neither is a notice: the Conversation does not prompt a model with "steer applied", and the owner
  // reads the same fact on the Task. Excluding them here is what keeps appending them from changing any prompt.
  const steerAudit = event => `${event}.kind IN ('steer_applied','steer_expired')`;
  // A roll-up is deliberately not an event: it is a column on the parent's own row (`task_ledger.rollup`), because a
  // `task_events` row is a chat line to every reader of that table - including a build older than this one, which would
  // show it as a notice after a rollback.
  // A **review record** is an event written to be read as state, not as a chat line: a review refusal, or the fact that a
  // deliberate re-review superseded one. It is read by the Tasks view and by an aggregate query, like the roll-up, so it is
  // excluded here and spends no notice line in the conversation whose turn it is; the outcome event of the Task that ended
  // is still the notice that turn carries.
  const reviewRecord = event => `${event}.kind = 'review'`;
  // The model's selection excludes every shape above and the steering audit; the owner's own read excludes the descendant's
  // housekeeping, the review record and the steering audit. All are `NOT (...)` over predicates that are false for an event
  // with no ledger row, so a row whose Task vanished reads as it did.
  const selectableNotice = (event, task) => `NOT (${steerAudit(event)} OR ${reviewRecord(event)} OR ${descendantHousekeeping(event, task)} OR ${conversationOutcome(event, task)})`;
  const ownerNotice = (event, task) => `NOT (${steerAudit(event)} OR ${reviewRecord(event)} OR ${descendantHousekeeping(event, task)})`;

  // The Conversation-outcome reads. A *root* Task is one the owner asked for directly in a Conversation: its
  // `parent_session_id` names that Conversation, so no ledger row binds the identifier as a Task session. A child names its
  // parent Task's own Pi conversation - which the ledger does bind - and a legacy row predating lineage names nothing at
  // all; neither is a Conversation's own delegate. Only a current terminal row is offered, so an outcome event whose Task
  // is live again is not an update. The identifier must also be a well-formed Pi id: such a row can never qualify, so it is
  // excluded here rather than being returned as an unusable head. An accepted receipt removes the event; a deferral only
  // holds it back until `next_at`, and is ordered after every fresh candidate so a blocked root cannot starve the rest.
  const dueConversationEvent = db.prepare(`SELECT e.seq, c.id AS task_id, c.scope, c.parent_session_id, c.status, c.title,
      c.outcome, c.failure, c.finish_summary
    FROM task_events e JOIN task_ledger c ON c.id = e.task_id
    LEFT JOIN task_conversation_receipts r ON r.seq = e.seq
    WHERE ${conversationOutcome('e', 'c')}
      AND (r.seq IS NULL OR (r.submission_id IS NULL AND r.next_at <= ?))
    ORDER BY COALESCE(r.next_at, 0), e.seq
    LIMIT ?`);
  const conversationEvent = db.prepare(`SELECT e.seq, c.id AS task_id, c.scope, c.parent_session_id, c.status
    FROM task_events e JOIN task_ledger c ON c.id = e.task_id
    WHERE e.seq = ? AND ${conversationOutcome('e', 'c')}`);
  const conversationReceipt = db.prepare('SELECT * FROM task_conversation_receipts WHERE seq=?');
  const addConversationReceipt = db.prepare(`INSERT INTO task_conversation_receipts(seq,scope,conversation_id,task_id,submission_id,attempts,next_at,created_at)
    VALUES(?,?,?,?,?,?,?,?)`);
  const deferConversationReceipt = db.prepare(`UPDATE task_conversation_receipts SET attempts=?, next_at=? WHERE seq=? AND submission_id IS NULL`);
  const acceptConversationReceipt = db.prepare(`UPDATE task_conversation_receipts SET submission_id=?, next_at=0, created_at=?
    WHERE seq=? AND submission_id IS NULL`);
  const openItem = db.prepare(`SELECT * FROM task_inbox_items WHERE task_id=? AND status='open'`);
  const item = db.prepare('SELECT * FROM task_inbox_items WHERE id=?');
  // The three-way read for the item's Markdown body. It is its own statement because it is its own route: a routine list or
  // detail never selects it, and the body is only ever answered to the owner, Task and item that name it.
  const ownedBody = db.prepare(`SELECT i.body, i.offer_audience, t.scope AS task_scope, t.owner AS task_owner
    FROM task_inbox_items i JOIN task_ledger t ON t.id=i.task_id
    WHERE i.task_id=? AND i.id=?`);
  const ownedAsset = db.prepare(`SELECT a.mime, a.width, a.height, a.data
    FROM task_preview_assets a WHERE a.task_id=? AND a.id=? AND a.created_at >= ?`);
  const addPreviewAsset = db.prepare(`INSERT INTO task_preview_assets(id,task_id,mime,width,height,bytes,data,created_at,attached_item_id)
    VALUES(?,?,?,?,?,?,?,?,?)`);
  const assetAttachment = db.prepare('SELECT 1 AS held FROM task_preview_assets WHERE id=? AND task_id=?');
  const previewAssetBudget = db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(bytes),0) AS bytes
    FROM task_preview_assets WHERE task_id=?`);
  const oldestUnattachedAssets = db.prepare(`SELECT id, bytes FROM task_preview_assets WHERE task_id=? AND attached_item_id IS NULL
    ORDER BY created_at, rowid LIMIT ?`);
  const dropPreviewAsset = db.prepare('DELETE FROM task_preview_assets WHERE id=?');
  // Retention is a statement of its own so it can run at startup and on every capture: an asset nothing attached within a
  // day, an attached asset older than the review window, and every asset of a Task row that no longer exists.
  const expirePreviewAssets = db.prepare(`DELETE FROM task_preview_assets WHERE
    (attached_item_id IS NULL AND created_at < ?) OR (attached_item_id IS NOT NULL AND created_at < ?)
    OR task_id NOT IN (SELECT id FROM task_ledger)`);
  // The sweep is the *physical* half of retention, and it is bounded rather than a timer: every capture and every start runs
  // it, and a read runs it at most once an hour, so a pod that is idle for weeks still shrinks once someone looks at it and
  // never pays more than one statement per hour for that. Until it reaches a row, the read's own predicate is what makes the
  // lifetime true - expiry is a logical deletion (the row stops being answerable) before it is an erasure (the bytes leave
  // the volume).
  let previewAssetsSweptAt = -Infinity;
  const sweepPreviewAssets = (now) => {
    if (now - previewAssetsSweptAt < PREVIEW_ASSET_SWEEP_MS) return 0;
    previewAssetsSweptAt = now;
    return transaction(() => expirePreviewAssets.run(
      iso(now - PREVIEW_ASSET_UNATTACHED_TTL_MS), iso(now - PREVIEW_ASSET_TTL_MS)).changes);
  };
  // One already-validated raster becomes a row for this Task, inside the caller's transaction. Both the capture tool and the
  // Inbox body's own read use it, so the budget is one rule: the oldest *unattached* capture is dropped to make room, never an
  // attached one, and a Task whose attached pictures already fill the budget is refused rather than quietly overwritten. The
  // body path calls it inside the park transaction, so a body whose second picture is refused leaves no first picture behind.
  //
  // `attachedItemId` binds a picture to its item *at insert*. A body's pictures are minted during the park, before the item row
  // exists, so binding them here is what keeps an earlier picture of the same post from being treated as a spare capture and
  // evicted by a later one - the exact way a park could otherwise succeed with a body naming an id that no longer exists. A
  // capture (`preview_image`) still inserts unattached, which is what the retention pass and the budget are about.
  function insertPreviewAsset({ taskId, asset, now, attachedItemId = null }) {
    expirePreviewAssets.run(iso(now - PREVIEW_ASSET_UNATTACHED_TTL_MS), iso(now - PREVIEW_ASSET_TTL_MS));
    previewAssetsSweptAt = now;
    const budget = previewAssetBudget.get(taskId);
    let count = Number(budget?.count ?? 0);
    let total = Number(budget?.bytes ?? 0);
    if (count >= MAX_PREVIEW_TASK_ASSETS || total + asset.bytes.length > MAX_PREVIEW_TASK_BYTES) {
      // Only genuinely unattached captures are candidates: a row bound to an item (a body's snapshot) is never a spare.
      for (const spare of oldestUnattachedAssets.all(taskId, Math.max(1, count))) {
        if (count < MAX_PREVIEW_TASK_ASSETS && total + asset.bytes.length <= MAX_PREVIEW_TASK_BYTES) break;
        dropPreviewAsset.run(spare.id);
        count -= 1;
        total -= Number(spare.bytes);
      }
    }
    if (count >= MAX_PREVIEW_TASK_ASSETS) throw bad(429, 'This Task already holds the maximum number of preview images; attach or discard one first.');
    if (total + asset.bytes.length > MAX_PREVIEW_TASK_BYTES) throw bad(429, 'This Task already holds the maximum preview image bytes; attach or discard one first.');
    const id = newId();
    addPreviewAsset.run(id, taskId, asset.mime, asset.width, asset.height, asset.bytes.length, asset.bytes, iso(now), attachedItemId);
    return { assetId: id, mime: asset.mime, width: asset.width, height: asset.height, bytes: asset.bytes.length };
  }
  // The sidebar's two Task counts are aggregates over the whole scope, never a length of a bounded page. `running` is work
  // the ledger holds as genuinely active; a running Task with a `blocked_reason` is waiting on something outside the owner
  // (a restored workspace, a profile, a file), so it is paused and is deliberately *not* counted as running too.
  const countTasks = db.prepare(`SELECT
    COALESCE(SUM(CASE WHEN status='running' AND blocked_reason IS NULL THEN 1 ELSE 0 END), 0) AS running,
    COALESCE(SUM(CASE WHEN status='waiting' OR (status='running' AND blocked_reason IS NOT NULL) THEN 1 ELSE 0 END), 0) AS paused
    FROM task_ledger WHERE scope=?`);
  const countOpenItems = db.prepare(`SELECT i.kind AS kind, count(*) AS count FROM task_inbox_items i
    JOIN task_ledger t ON t.id=i.task_id WHERE t.scope=? AND i.status='open' GROUP BY i.kind`);
  const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
  const rowPiTurn = "NULLIF(t.pi_turn, ''), t.client_id";
  // A migrated claim names the store's key, not necessarily Pi's ID. Use the same turn row as authority repair,
  // without overwriting the claim's NULL pi_turn, which marks the legacy receipt format.
  function noticeClaimTurnLookup() {
    return hasTable.get('turns')
      ? { id: `COALESCE(c.pi_turn, ${rowPiTurn}, c.turn)`, join: 'LEFT JOIN turns t ON t.id = c.turn AND c.pi_turn IS NULL' }
      : { id: 'COALESCE(c.pi_turn, c.turn)', join: '' };
  }

  // What a list row says about its place in the tree, derived from the ledger's own columns and never from a title or a
  // turn (design A1, bounded to what a page of rows can verify):
  //
  //   - `isOrchestrator` is the *pinned* Blueprint snapshot's flag, the same one that decides who may create a child, and it
  //     is sent only when true - absence means the ordinary Task, exactly like `requiresPullRequest`;
  //   - `parentTaskId`/`parentTaskTitle` name the parent Task only when this row's `parent_session_id` resolves in the same
  //     scope, owner and agent, and to a different row - the identity fence `create` applies to a child. An unresolved
  //     session id is unknown lineage, not a root, so nothing is sent for it;
  //   - `childCount`/`activeChildCount` are the direct children that same fence admits (active = queued, running or waiting).
  //     A self-link and another owner's same-scope row are edges this ledger could not have written, so they are counted for
  //     neither side: the parent's tally excludes them and the child names no parent. A known zero travels for a pinned
  //     orchestrator; for any other row the fields appear only once a child exists, so a page never claims a count it did
  //     not measure.
  //
  // The ledger's `waitReason` is not part of this: it is a live execution fact (`src/task-wait.mjs`), not a column of the
  // row, so the list keeps saying "Waiting" rather than naming a reason it cannot prove.
  const lineage = (task, page) => {
    const orchestrator = pinnedSnapshot(task.blueprint_snapshot)?.orchestrator === true;
    const parent = task.parent_session_id ? page.parents.get(task.parent_session_id) : undefined;
    const verified = parent && parent.id !== task.id && parent.scope === task.scope &&
      parent.owner === task.owner && parent.agent === task.agent ? parent : undefined;
    const tally = task.task_session_id ? page.tallies.get(task.task_session_id) : undefined;
    const total = Number(tally?.total ?? 0);
    return {
      ...(orchestrator && { isOrchestrator: true }),
      ...(verified && { parentTaskId: verified.id, parentTaskTitle: verified.title }),
      ...((orchestrator || total > 0) && { childCount: total, activeChildCount: Number(tally?.active ?? 0) }),
    };
  };

  // One page of rows, projected by the page's batched reads: a list costs the same handful of statements whether it carries
  // one row or a hundred.
  const project = (tasks, now, opts) => {
    const viewer = opts?.viewer;
    const page = pageReads(tasks);
    // One read of the reservations for the whole page, not one per row: the count is a pod-wide fact and the page's rows
    // all share the same instant.
    const usage = capacityUsage();
    return tasks.map(task => {
      const rawLast = page.items.get(task.id);
      const last = rawLast && (viewer === undefined || effectiveAudience(rawLast, task.owner).includes(viewer))
        ? rawLast : undefined;
      const note = page.progress.get(task.id);
      const waiting = waitingFor(task, usage, now);
      return {
        ...taskView(task, now),
        ...(note && { progress: note }),
        // A Task row's own newest item gets the same projection a detail's item does: its title and status, never its body.
        ...(last && { inboxItem: { id: last.id, kind: last.kind, title: last.title, status: last.status } }),
        ...lineage(task, page),
        ...(waiting && { waiting }),
      };
    });
  };

  // `order` is a code literal, never caller input. `before` is a rowid keyset for History paging.
  function taskQuery(scope, { status, blueprint, text, limit = MAX_LIST, before, order = 'rowid DESC' }) {
    const filters = ['scope=?'];
    const values = [scope];
    if (status === 'active') filters.push(`status IN ('queued','running','waiting')`);
    else if (status === 'history') filters.push(`status IN ('done','failed','cancelled')`);
    else if (TASK_STATUSES.includes(status)) { filters.push('status=?'); values.push(status); }
    if (blueprint) { filters.push('blueprint_id=?'); values.push(blueprint); }
    if (text) { filters.push('(title LIKE ? OR input LIKE ?)'); values.push(`%${text}%`, `%${text}%`); }
    if (before !== undefined) { filters.push('rowid<?'); values.push(before); }
    return {
      sql: `SELECT *, rowid AS seqrowid FROM task_ledger WHERE ${filters.join(' AND ')} ORDER BY ${order} LIMIT ?`,
      values: [...values, Math.min(Math.max(limit, 1), MAX_LIST)],
    };
  }

  function receipt(key, taskId, kind) {
    const stored = operation.get(key);
    if (!stored) return undefined;
    if (stored.task_id !== taskId || stored.kind !== kind) throw bad(409, 'Operation key already used');
    return JSON.parse(stored.receipt);
  }

  function remember(key, taskId, kind, value, now) {
    addOperation.run(key, taskId, kind, JSON.stringify(value), iso(now));
    return value;
  }

  // The receipt a replay answers, readable on its own so a caller can ask *before* it resolves anything live. `create` uses
  // it for the same decision, so a replayed operation key is answered identically wherever it is asked: a receipt belongs
  // to the lineage it recorded, and the same key under another parent is a different Task.
  function createReceipt(key, parentSession, parentExecution) {
    if (!key) return undefined;
    const stored = operation.get(key);
    if (!stored) return undefined;
    if (stored.kind !== 'create') throw bad(409, 'Operation key already used');
    const recorded = JSON.parse(stored.receipt);
    if (sessionIdentity(recorded.parentSessionId) !== parentSession) throw bad(409, 'Operation key already used');
    if (parentExecution !== undefined) {
      const recordedParent = parentSession === undefined ? undefined : taskBySession.get(parentSession);
      if (!recordedParent || recordedParent.id !== parentExecution?.taskId) throw bad(409, 'Operation key already used');
    }
    return recorded;
  }

  // The current execution is the only writer allowed to change a non-terminal Task. `allowQueued` is for a settle that
  // legitimately lands while a response is queued for the same execution, before the loop claims it again.
  function fenced(taskId, executionId, { allowQueued = false } = {}) {
    const task = row.get(taskId);
    if (!task) throw bad(404, 'Task not found');
    if (TERMINAL.has(task.status)) throw bad(409, 'Task is already terminal');
    if (task.execution_id !== executionId) throw bad(409, 'Execution is no longer current');
    if (task.status === 'running') return task;
    if (allowQueued && task.status === 'queued') return task;
    throw bad(409, 'Execution is not running');
  }

  // The fence, in one place and exact (design §11 D1). The ledger owns the identity of the submission it admitted, and every
  // fenced write must name exactly that one: a named identity must equal the recorded one, and silence is never agreement.
  // Three states refuse instead of passing:
  //
  //   - `admission_withdrawn` - the submission existed and ended, so nothing may speak for this execution until a newer one
  //     is recorded;
  //   - `admission_pending` - an admission is in flight and the identity of the submission it will place is not known yet,
  //     so no report can be attributed to it;
  //   - NULL with neither flag - the window a claim opens, before anything was admitted. This is the only "fence with no
  //     opinion" state, and it still refuses: a caller that cannot name its submission is not the execution's writer.
  //
  // There is therefore no unnamed path through the fence at all. `settle`, `park`, `acceptFinish` and `progress` all require
  // the exact identity, and a receipt replay is answered by the identity the receipt itself recorded rather than by re-reading
  // a row that may since have moved on. `progress` is the fourth fenced write: a note is not exempt from attribution just
  // because it is only a liveness signal, and its lease renewal is the same write's - so a renewal can only ever extend a
  // lease for an admission this ledger has already recorded, never keep an admission in flight alive.
  function submissionFence(task, submissionId) {
    // A withdrawn admission is not "no admission yet": the submission existed and ended, so nothing may speak for this
    // execution until a newer one is recorded. This is what separates a retirement from a claim's empty window.
    if ((task.admission_withdrawn ?? 0) === 1) throw bad(409, 'This execution has no admission to settle');
    // An admission is between its authorisation and its recording. Fail closed rather than treating the cleared identity as
    // "no submission yet": the caller could be reporting for the submission this one replaces.
    if ((task.admission_pending ?? 0) === 1) throw bad(409, 'An admission is in progress for this execution');
    const admitted = submissionIdentity(task.admitted_submission_id);
    if (admitted === undefined) throw bad(409, 'This execution has not admitted a submission yet');
    // The identity is stored as text, so it is compared as text: Pi's own ids are opaque, and some storages hand them back
    // as numbers, which a TEXT column would round-trip as `12.0`.
    if (submissionIdentity(submissionId) !== admitted) {
      throw bad(409, 'This settlement does not name the submission this execution admitted');
    }
    return admitted;
  }

  // --- steering ------------------------------------------------------------------------------------------------

  // One row, read as the caller sees it: what the tool answers with, and what a test reads back. Nothing here is derived
  // from the text - who asked is the ledger's own caller columns.
  const steerView = row => row && {
    id: row.id, taskId: row.task_id, seq: row.seq, text: row.text, state: row.state,
    callerKind: row.caller_kind,
    ...(row.caller_task_id && { callerTaskId: row.caller_task_id }),
    ...(row.caller_session_id && { callerSessionId: row.caller_session_id }),
    priority: row.priority, dedupeKey: row.dedupe_key,
    ...(row.reason && { reason: row.reason }),
    createdAt: row.created_at,
    ...(row.applied_at && { appliedAt: row.applied_at }),
    ...(row.applied_turn && { appliedTurn: row.applied_turn }),
  };

  // One steer's own ledger event. The row's state is the source of truth; this is the same fact written where every other
  // thing that happened to a Task is written, so a steer's life is auditable beside the Task's own. It is audit, not a
  // notice: the notice partition excludes both kinds, so a Conversation is never prompted with one.
  function steerEvent(task, kind, text, now) {
    addEvent.run(task.id, task.scope, kind, plain(text, MAX_NOTE), iso(now));
  }

  // A steer's own progress note. It is not a report from the Task's execution - a steer may arrive for a Task that never
  // started - so it is not fenced like `progress` is: it carries the row's execution id when there is one, and the empty
  // string when there is not (the column is NOT NULL and never read). It is the one visible trace of queueing and applying.
  function steerNote(task, text, now) {
    db.prepare('INSERT INTO task_progress(task_id,execution_id,note,created_at) VALUES(?,?,?,?)')
      .run(task.id, sessionIdentity(task.execution_id) ?? '', plain(text, MAX_NOTE), iso(now));
    publisher.bump(task.owner, TASKS_TOPIC);
  }

  // Every steer still pending when a Task reaches a terminal state becomes expired with one final note, and the count is
  // returned so the caller can put "N steer(s) not applied" in the finish record. Nothing is deleted: the rows keep their
  // text and the reason, which is what makes a steer nobody applied answerable afterwards.
  function expireSteers(task, now) {
    const pending = db.prepare("SELECT id, seq, text, caller_kind FROM task_steers WHERE task_id=? AND state='pending' ORDER BY seq").all(task.id);
    if (pending.length === 0) return 0;
    const expire = db.prepare("UPDATE task_steers SET state='expired', reason=?, reserved_turn=NULL WHERE id=? AND state='pending'");
    const reason = 'The Task ended before a turn carried this steer.';
    for (const steer of pending) {
      if (expire.run(reason, steer.id).changes !== 1) continue;
      steerEvent(task, 'steer_expired', `Steer from ${steerSource(steer.caller_kind)} was not applied: ${steer.text}`, now);
    }
    steerNote(task, `${pending.length} steer(s) were not applied: the Task ended before a turn could carry them.`, now);
    return pending.length;
  }

  // A failure code is a token this codebase wrote, never free text. An unrecognised shape is refused rather than stored: a
  // typo would otherwise become a category nobody queries, and a silent NULL would hide that it was written at all.
  function failureCodeIn(value) {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string' || !FAILURE_CODE.test(value)) throw bad(400, 'A failure code must be a lower-case token');
    return value;
  }

  // The roll-up of a parent that ended without its children: one JSON record in `task_ledger.rollup`, written in the same
  // transaction as the outcome it describes, carrying counts and child ids and nothing else - no title, summary or failure
  // text. It is a column rather than an event because every `task_events` row is a chat line to whoever reads that table,
  // and a record of state must not become one - in this build or in the one a rollback restores. It cancels nothing: a
  // child that is nearly done may still be the deliverable, and making a failed parent stop it would be a change to what
  // cancellation means. What was missing before was not a stop but a *record* - nothing said what a failed parent had
  // delivered, or what it left running.
  function writeRollup(task, reason) {
    const session = sessionIdentity(task.task_session_id);
    // A row never bound to a conversation cannot have children, so it has nothing to roll up.
    if (session === undefined) return undefined;
    const counts = {};
    let children = 0;
    for (const row of rollupCounts.all(task.scope, session)) {
      counts[row.status] = row.count;
      children += row.count;
    }
    if (children === 0) return undefined;
    const live = Number(rollupLiveCount.get(task.scope, session)?.count ?? 0);
    const recorded = {
      parent: reason,
      children,
      counts,
      delivered: counts.done ?? 0,
      live,
      left: rollupLive.all(task.scope, session, ROLLUP_IDS),
      ...(live > ROLLUP_IDS && { more: live - ROLLUP_IDS }),
    };
    // Conditional on the column being NULL: the first path to reach the terminal state writes the record, and a second
    // one in the same transaction leaves it alone.
    return writeRollupRow.run(JSON.stringify(recorded), task.id).changes === 1 ? recorded : undefined;
  }

  // A refused review leaves no row - a duplicate request must not become a run - so the only place the ledger can show the
  // decision is a `review` record on the source Task whose commit was refused. It is written after the refusing
  // transaction rolled back, in its own transaction, and it is best effort: the refusal is already the caller's answer, and
  // failing to write the record must never turn into a different error than the one the caller earned. The text is one
  // bounded sentence: the commit, the Task that already holds the key, and the reason - no titles, no review prose.
  function recordReviewRefusal(decision, now) {
    try {
      transaction(() => {
        const source = scoped.get(decision.sourceTaskId, decision.scope);
        if (!source) return;
        const existing = decision.existingVerdict !== undefined && decision.existingVerdict !== REVIEW_VERDICT_UNSTATED
          ? ` with the verdict ${decision.existingVerdict}` : '';
        const text = decision.reason === 'in_flight'
          ? `A second review of ${decision.commit} was refused: Task ${decision.existingTaskId} is ${decision.existingStatus} and already reviews that commit.`
          : `A second review of ${decision.commit} was refused: Task ${decision.existingTaskId} already reviewed that commit${existing}. A re-review must be asked for explicitly.`;
        addEvent.run(source.id, decision.scope, 'review', text, iso(now));
      });
    } catch { /* the refusal stands whether or not its record could be written */ }
  }

  function settleIn({ taskId, executionId, outcome, summary, deliveredItems = [], key, submissionId, now, settledBy, failureCode, cooldown, probe }) {
    const task = row.get(taskId);
    // Delivery is recorded only from the child's own durable receipt for that item. A settle can land while the answer is
    // still queued, so the settle alone proves nothing about delivery; the outcome is recorded either way, and the two
    // facts never collapse into one. The accepted finish may already have cleared the resume slot, so the receipt is
    // matched against this Task's items, not only the current resume slot. It answers how many rows it actually stamped: a
    // call that moved nothing changed nothing, and the feed is told about rows that moved, never about a call that was made.
    const stampDeliveries = () => {
      if (!task || task.execution_id !== executionId) return 0;
      let stamped = 0;
      for (const itemId of deliveredItems) {
        stamped += db.prepare(`UPDATE task_inbox_items SET delivered_at=? WHERE id=? AND task_id=? AND delivered_at IS NULL`)
          .run(iso(now), itemId, taskId).changes ?? 0;
      }
      return stamped;
    };
    const previous = receipt(key, taskId, 'settle');
    if (previous) {
      // A replay repeats no outward effect and is answered by its own receipt, never by the row: the row the first attempt
      // produced is terminal, and the identity that produced it is the one the receipt recorded. The two refusals a fresh
      // write makes still apply - an admission in flight cannot be attributed to anything, and a settlement that does not
      // name the recorded submission is not this settlement, however far the row has moved since.
      if (!task) throw bad(404, 'Task not found');
      if ((task.admission_pending ?? 0) === 1) throw bad(409, 'An admission is in progress for this execution');
      const recorded = submissionIdentity(previous.submissionId);
      if (recorded === undefined || submissionIdentity(submissionId) !== recorded) {
        throw bad(409, 'This settlement does not name the submission that produced its receipt');
      }
      // Evidence that arrives with a retried settle is still recorded, but only for the submission the receipt says settled.
      // A stamp here is a *visible* change even though the settle is a replay - the detail stops saying "delivery not
      // confirmed" and the item's delivery moves - so it moves `tasks` and `inbox` in this same commit. A replay that
      // stamps nothing (the usual case: the item was already delivered) announces nothing, which is what keeps a no-op
      // replay a no-op on the feed too.
      if (deliveredItems.length > 0 && stampDeliveries() > 0) {
        publisher.bump(task.owner, [TASKS_TOPIC, INBOX_TOPIC]);
      }
      return previous;
    }
    const fencedTask = fenced(taskId, executionId, { allowQueued: true });
    if (!['done', 'failed'].includes(outcome)) throw bad(400, 'Invalid outcome');
    const settledSubmission = submissionFence(fencedTask, submissionId);
    // Only after the fence has spoken: a report from a submission this execution never admitted stamps nothing.
    stampDeliveries();
    // A bare final turn is success only for a genuinely legacy assignment: a row that records no pinned snapshot, no
    // profile, no review binding, and no pull-request requirement. Anything structured succeeds only through an
    // accepted finish, whose evidence this ledger validated. This is independent of `finish_required`, so a migrated or
    // hand-edited row can never bare-settle its way around a required pull request or a pinned assignment.
    const legacyBareFinal = fencedTask.finish_required === 0 && fencedTask.requires_pr !== 1 &&
      !fencedTask.blueprint_snapshot && !fencedTask.profile_snapshot && !fencedTask.review_snapshot;
    if (outcome === 'done' && !fencedTask.finish_accepted_at && !legacyBareFinal) {
      throw bad(409, 'Finish is required before a Task can succeed');
    }
    // An accepted finish is a one-way terminal boundary. A later failure report cannot downgrade it; the child must retry
    // the done settle instead.
    if (outcome !== 'done' && fencedTask.finish_accepted_at) {
      throw bad(409, 'Finish was accepted; this Task cannot be recorded as failed');
    }
    // A terminal row holds no lease and no fence: the claim it recorded was the claim that just ended.
    // A steer still pending at that instant can no longer be carried by any turn, so it expires here, in the same
    // transaction, and the count is stated in the outcome the owner reads: a steer is never dropped silently.
    const unappliedSteers = expireSteers(fencedTask, now);
    const finalSummary = unappliedSteers > 0 ? `${summary}\n\n${unappliedSteers} steer(s) not applied.` : summary;
    // The failure's category is written in the same UPDATE as its sentence, so a row can never hold one without the other,
    // and a success carries no code at all.
    const code = outcome === 'failed' ? failureCodeIn(failureCode) : null;
    db.prepare(`UPDATE task_ledger SET status=?, outcome=?, failure=?, failure_code=?, execution_kind='start', resume_item_id=NULL, context=NULL,
      hold_code=NULL, hold_reason=NULL, hold_at=NULL, hold_failure_class=NULL, hold_attempts=NULL,
      admission_pending=0, slot_held=0, claim_at=NULL, claim_expires=NULL, next_at=0, blocked_reason=NULL, updated_at=? WHERE id=?`)
      .run(outcome, outcome === 'done' ? plain(finalSummary, MAX_SUMMARY) : null,
        outcome === 'failed' ? plain(finalSummary, MAX_SUMMARY) : null, code, iso(now), taskId);
    // Freeze exactly one delivery path at production. Even an older worker treats plan_handoff
    // as a normal notice: owner inspection now, submission-bound consumption on the next turn.
    const advance = reconcilePlanForTaskInTransaction(taskId, now);
    const handoff = outcome === 'done' && !unappliedSteers && !fencedTask.review_snapshot
      && advance?.released.length === 1 && advance.blocked.length === 0
      && piConversationId(fencedTask.parent_session_id) !== undefined && !taskBySession.get(fencedTask.parent_session_id)
      && approvedHandoff.get(advance.released[0].taskId, taskId, fencedTask.scope, fencedTask.parent_session_id);
    const message = outcome === 'done' ? `Task “${fencedTask.title}” finished.` : `Task “${fencedTask.title}” failed.`;
    addEvent.run(taskId, fencedTask.scope, handoff ? 'plan_handoff' : 'outcome',
      handoff ? `Task ${taskId} finished. Review queued for the recorded handoff.` : message, iso(now));
    // A parent that failed leaves the work it started behind, so it records what it left: in this same transaction, and only
    // when it has children. Nothing is cancelled and nothing is re-driven.
    if (outcome === 'failed') writeRollup(fencedTask, 'failed');
    // The cooldown a confirmed capacity failure implies is written in the *same* transaction as the failure it came from: one
    // commit, so a crash cannot leave a failed Task behind a profile the breaker still believes is open, and a replayed
    // settle (answered by its receipt above) cannot extend a deadline it already set. The cooldown is the smaller fact of the
    // two, so it is written inside a savepoint: a table somebody dropped or a value nobody can store costs the cooldown and
    // never the Task's own failure record.
    if (outcome === 'failed' && cooldown) {
      withSavepoint(db, 'profile_cooldown', () => profiles.recordWithinTransaction({ ...cooldown, now }));
    }
    // And the answer of the one probe this Task held, if it held one: a `done` Task closes the profile's window for
    // everybody, and any other outcome hands the single probe on so the breaker cannot stay half-open with nobody probing
    // it. It is guarded by the holder inside `profile_health`, so a lease this Task lost to expiry is not its to release.
    // Same savepoint rule as the cooldown: a probe bookkeeping miss may never cost the Task's own outcome.
    if (probe) {
      withSavepoint(db, 'profile_probe', () => profiles.settleProbeWithinTransaction({ profileId: probe, taskId, outcome, now }));
    }
    // The terminal outcome moves the Task from Active to History and the counts with it; an item this settle proved was
    // delivered moves the Inbox too. A replayed settle returned its receipt above, so it never reaches this line. The slot
    // this row held is free now, so every other owner's capacity note is re-read as well.
    publisher.bump(fencedTask.owner, deliveredItems.length > 0 ? [TASKS_TOPIC, INBOX_TOPIC] : TASKS_TOPIC);
    announceWaiting(fencedTask.owner);
    return remember(key, taskId, 'settle', { status: outcome, submissionId: settledSubmission, ...(settledBy && { settledBy }) }, now);
  }

  // The authorisation of one admission, in one ledger read (the closure form, so `beginAdmission` below cannot be called
  // with a different receiver). The tombstone is the ledger's own fact, so a dispatch that races a cancellation is refused
  // here - before anything is asked of Pi, and never by consulting Pi's document, which the abort debt updates later
  // (design §4 T6).
  // Pre-dispatch shared receipts have no execution authorization. Never
  // fall through to the private queue, including after a downgrade/upgrade.
  const boardLink = db.prepare(`SELECT b.root, b.decision FROM (SELECT ? AS id) t
    LEFT JOIN board_dispatch b ON b.task_id=t.id
    LEFT JOIN shared_plan_links l ON l.task_id=t.id
    WHERE b.task_id IS NOT NULL OR l.task_id IS NOT NULL`);
  function journalBoardStop(task, code, itemId = null, revision = null) {
    const link = boardLink.get(task.id);
    if (!link || !boardQueue?.()?.assignments.some(g => !g.localStops && g.root === link.root)) return;
    const { lease } = db.prepare('SELECT lease FROM board_dispatch WHERE task_id=?').get(task.id);
    db.prepare(`INSERT INTO board_hold(task_id,epoch,execution_id,submission_id,hold_epoch,code,item_id,revision)
      VALUES(?,?,?,?,?,?,?,?)`).run(task.id, JSON.parse(lease).epoch, task.execution_id, task.admitted_submission_id,
      task.hold_epoch, code, itemId, revision);
  }
  function admissionTarget(taskId, executionId) {
    const task = row.get(taskId);
    if (!task) return { allowed: false, reason: 'missing' };
    if (task.status === 'cancelled') return { allowed: false, reason: 'cancelled' };
    if (task.status !== 'running' || task.execution_id !== executionId) return { allowed: false, reason: 'not_current' };
    if (task.finish_accepted_at) return { allowed: false, reason: 'finished' };
    // A restart loses the live Board observation, never the obligation.
    // Reattachment and exact-submission settlement do not call this gate.
    if (!boardAllows(task)) return { allowed: false, reason: 'board' };
    return { allowed: true, task };
  }

  // Compare the exact submission after a Pi probe, inside the ledger write. An execution can still own a newer
  // submission (or an admission in flight) without changing execution_id.
  const matchesAdmission = (task, expected) =>
    expected === undefined || (task.admission_pending === 0 && task.admitted_submission_id === expected);

  // The tombstone one row earns, which the single cancellation and the lineage cascade share. A Task that never had an
  // execution owes no abort; one that has an execution leaves the debt and names no lease, because the claim it recorded
  // is the claim the tombstone ended. A row that held an open Inbox item closes it here, so the caller has to announce the
  // Inbox too: the card leaves the Inbox in the same commit that empties its badge, never one topic behind it.
  function cancelRow(task, now) {
    const open = openItem.get(task.id);
    if (open) db.prepare(`UPDATE task_inbox_items SET status='cancelled', responded_at=? WHERE id=?`).run(iso(now), open.id);
    const owed = task.execution_id === null || task.execution_id === undefined ? 0 : 1;
    // A cancelled Task will never take another turn, so every steer still pending for it expires with the tombstone. The
    // note is written for the row itself, so a parent's cancellation and each descendant each state their own count.
    expireSteers(task, now);
    db.prepare(`UPDATE task_ledger SET status='cancelled', execution_kind='start', resume_item_id=NULL, context=NULL,
      hold_code=NULL, hold_reason=NULL, hold_at=NULL, hold_failure_class=NULL, hold_attempts=NULL,
      admission_pending=0, claim_at=NULL, claim_expires=NULL, next_at=0, blocked_reason=NULL,
      abort_pending=?, updated_at=? WHERE id=?`).run(owed, iso(now), task.id);
    return {
      owed,
      closedItem: open !== undefined,
      closedAudience: open ? effectiveAudience(open, task.owner) : [],
    };
  }

  // Cancelling a parent cancels the work it started, in the same transaction that writes its own tombstone: a child left
  // queued would run after its parent was stopped. The walk follows the session links the ledger recorded - the parent's
  // `task_session_id` is what its children name as `parent_session_id` - is bounded to one scope, defends against a cycle
  // a hand-edited row could describe, and leaves terminal descendants exactly as they are: a child that already finished
  // does not become cancelled, and its outcome and debt are neither rewritten nor re-opened.
  function cancelDescendants(task, now) {
    const cancelled = [];
    const seen = new Set([task.id]);
    const queue = [task];
    let closedItem = false;
    const closedAudience = new Set();
    while (queue.length > 0) {
      const current = queue.shift();
      const session = sessionIdentity(current.task_session_id);
      if (session === undefined) continue;
      for (const child of childRows.all(current.scope, session)) {
        if (seen.has(child.id)) continue;
        seen.add(child.id);
        if (TERMINAL.has(child.status)) continue;
        // A descendant can hold the owner's Inbox turn just as the cancelled Task can: its item closes with the tombstone.
        const childTombstone = cancelRow(child, now);
        if (childTombstone.closedItem) {
          closedItem = true;
          for (const member of childTombstone.closedAudience) closedAudience.add(member);
        }
        addEvent.run(child.id, child.scope, 'outcome',
          `Task “${child.title}” was cancelled with its parent Task.`, iso(now));
        cancelled.push(child.id);
        queue.push(child);
      }
    }
    return { cancelled, closedItem, closedAudience: [...closedAudience] };
  }

  // The parent-outcome boundary: the child terminal an Orchestrator yields for, read through the ledger's own lineage and
  // consumed by the admission of the wake that received it. It is read-only from the `parentEvents` surface - there is no
  // `acknowledge` method here on purpose, because the wait tool discovers a transport by `pending` + `acknowledge` and this
  // slice does not implement the wake dispatch. The acknowledgement is the `recordAdmission` write below, which commits the
  // receipt, the Pi submission fence and the cleared frozen wake together.
  const asEventSeq = value => {
    const number = typeof value === 'number' ? value
      : (typeof value === 'string' && /^[0-9]+$/.test(value) ? Number(value) : NaN);
    return Number.isSafeInteger(number) && number > 0 ? number : undefined;
  };
  // The receiver, by the owner's scope. An execution id is optional but, when named, must be the row's current execution - a
  // stale run cannot read a newer run's events or acknowledge them.
  function parentReceiver(taskId, scope, executionId) {
    if (typeof taskId !== 'string' || taskId.length === 0 || typeof scope !== 'string') {
      throw bad(400, 'A Task and its scope are required');
    }
    const task = scoped.get(taskId, scope);
    if (!task) throw bad(404, 'Task not found');
    if (executionId !== undefined && executionId !== null && task.execution_id !== executionId) {
      throw bad(409, 'Execution is no longer current');
    }
    return task;
  }

  // One child terminal event, validated against the parent that claims it. The receipt is the replay record: an event that
  // already has one is answerable only for the same parent and the same admitted submission, and is never inserted twice.
  // A first acknowledgement must name the wake the row froze. `delivered_at` is not touched here, so the owner's own chat
  // notice stays exactly as the notice pipeline left it.
  function acknowledgeParentOutcome(task, admitted, seqValue, now) {
    const seq = asEventSeq(seqValue);
    if (seq === undefined) throw bad(400, 'A parent event sequence is required');
    if (pinnedSnapshot(task.blueprint_snapshot)?.orchestrator !== true) {
      throw bad(409, 'Only an orchestrator Task receives child events');
    }
    const session = sessionIdentity(task.task_session_id);
    if (session === undefined) throw bad(409, 'This Task is not bound to a Task session');
    const event = parentOutcomeEvent.get(seq);
    if (!event || event.kind !== 'outcome') throw bad(409, 'No child outcome is owed for this event');
    if (event.child_scope !== task.scope || event.child_owner !== task.owner || event.child_agent !== task.agent
      || sessionIdentity(event.parent_session_id) !== session || !TERMINAL.has(event.child_status)) {
      throw bad(409, 'This child event does not belong to this Task');
    }
    const previous = parentReceipt.get(seq);
    if (previous) {
      // A replay repeats nothing; it is answered only by the receipt it already wrote, for the same submission.
      if (previous.parent_task_id !== task.id || submissionIdentity(previous.submission_id) !== admitted) {
        throw bad(409, 'This child event was already received for another submission');
      }
      return seq;
    }
    // The frozen wake is the durable identity of the first acknowledgement. Anything else is a different wake, and a wake
    // that has since been replaced by a newer one may not consume this event.
    if (submissionIdentity(task.workflow_wake_seq) !== String(seq)) {
      throw bad(409, 'This child event is not the wake this execution froze');
    }
    addParentReceipt.run(seq, task.id, event.child_task_id, admitted, iso(now));
    return seq;
  }

  const parentEvents = {
    // The FIFO head of the child outcomes this parent has not received, or nothing when it has none.
    pending({ taskId, scope, executionId } = {}) {
      const task = parentReceiver(taskId, scope, executionId);
      const event = pendingParentEvent.get(task.id, task.scope);
      return event ? { seq: Number(event.seq) } : undefined;
    },

    // The immutable terminal of exactly that event, scoped to the receiver. It is readable before and after the
    // acknowledgement, so a retried wake can rebuild the same material from the same sequence.
    read({ taskId, scope, executionId, seq } = {}) {
      const task = parentReceiver(taskId, scope, executionId);
      const wanted = asEventSeq(seq);
      if (wanted === undefined) throw bad(400, 'A parent event sequence is required');
      const child = parentOutcomeChild.get(task.id, task.scope, wanted);
      if (!child) throw bad(404, 'Parent event not found');
      return {
        seq: wanted,
        taskId: child.id,
        status: child.status,
        title: child.title,
        summary: child.outcome ?? child.failure ?? child.finish_summary ?? null,
        review: pinnedSnapshot(child.review_snapshot) ?? null,
        handoff: pinnedSnapshot(child.handoff_evidence) ?? null,
      };
    },
  };

  // The child-wait boundary beside the ledger (the Orchestrator's yield on work it started). It shares this handle and its
  // writes are immediate transactions on the same file; the event lookup is injected because the parent-event API is a
  // separate slice.
  const waits = createChildWaits({ db, pendingEvent, publisher });

  // The admission holders this handle is carrying right now, per Task. A reservation is a promise to one carrier, so this is
  // what keeps the promise binding: while this handle carries an admission its rows are out of every other carrier's reach,
  // and when the carrier ends - it applied its rows, gave them back, or the handle died with it - they are not. It is per
  // handle on purpose: a reservation left in the file by a process that is gone is stranded by definition, because no carrier
  // remains to apply it, so a handle reopened on that file starts empty and the next turn takes what the dead one left.
  const carrying = new Map();
  const carried = taskId => carrying.get(taskId) ?? new Set();
  const carry = (taskId, holder) => carrying.set(taskId, new Set([...carried(taskId), holder]));
  const drop = (taskId, holder) => {
    const held = carrying.get(taskId);
    if (!held) return;
    held.delete(holder);
    if (held.size === 0) carrying.delete(taskId);
  };

  // Which model profiles are cooling down, and until when (the quota circuit breaker's state). It sits beside the
  // ledger rather than inside a Task row because the fact is one per *profile*, shared by every Task that would use
  // it: a failure one worker observed skips the next dispatch from any worker. Nothing here changes a Task status -
  // an admission a cooldown refuses is a recoverable block like any other, recorded on the Task's own row.
  const profiles = createProfileHealth({ db, ...(quotaCooldownMs !== undefined && { cooldownMs: quotaCooldownMs }) });

  return {
    db,
    waits,
    profiles,
    parentEvents,
    // The fan-out cap this store enforces, so the tool that can refuse a create names the same number the ledger applied.
    maxActiveChildren,
    // The execution-slot policy this store enforces, so a caller can name the same numbers the claim applied. Both are
    // absent when the boundary asked for neither, which is the legacy behaviour: a claim selects the head row.
    maxRunningTasks: capacity.maxRunningTasks,
    maxRunningTasksByProfile: capacity.profileLimits,

    // Do not acquire a remote claim behind private work or a full profile.
    // The local claim repeats the slot decision in its own transaction.
    boardCapacity(profileId, now) {
      return this.boardRoom(profileId, now) && !nextClaim(now);
    },
    boardRoom(profileId, now) {
      return capacity.maxRunningTasks !== undefined && !profiles.cooling(profileId, now)
        && !waitingFor({ status: 'queued', resolved_profile: profileId }, capacityUsage(), now);
    },

    // The terminal root outcomes a Conversation may be told about, oldest first (design §6). This is the read half of a
    // Conversation's Task updates: it reuses the outcome row every terminal path already writes, and adds nothing to the
    // producer. The batch is bounded but returned whole, so a root whose Conversation cannot receive it is one entry the
    // receiver skips rather than a head that hides the roots queued behind it.
    dueConversationOutcomes(now = Date.now(), limit = 8) {
      return dueConversationEvent.all(now, Math.min(Math.max(limit, 1), 32)).flatMap(event => {
        const conversationId = piConversationId(event.parent_session_id);
        // The statement already refuses an ill-formed id; reading it again is the last check before the value crosses the
        // boundary, and a row that fails it is skipped rather than returned half-formed.
        if (conversationId === undefined) return [];
        const summary = plain(event.outcome ?? event.failure ?? event.finish_summary ?? '', MAX_SUMMARY);
        return [{
          seq: Number(event.seq),
          sessionId: event.scope,
          conversationId,
          eventId: conversationOutcomeEventId(Number(event.seq)),
          outcome: {
            taskId: event.task_id,
            status: event.status,
            title: plain(event.title, MAX_TITLE),
            ...(summary.length > 0 && { summary }),
          },
        }];
      });
    },

    // The Conversation's own receipt. It is written only when a receiver names the Pi submission that accepted the update,
    // so a receipt means the Conversation holds it and nothing weaker; a replay is answered by the receipt it already
    // wrote, for the same Conversation and the same submission, and a conflicting one is refused. A call that cannot name
    // a submission is not a receipt at all: it records that this root is still owed, behind a local backoff, which is what
    // keeps an unavailable or not-task-enabled Conversation from being offered forever at the head of the queue.
    recordConversationOutcome({ seq, sessionId, conversationId, submissionId, now = Date.now() } = {}) {
      return transaction(() => {
        const wanted = asEventSeq(seq);
        if (wanted === undefined) throw bad(400, 'An outcome event sequence is required');
        const submission = submissionIdentity(submissionId);
        const conversation = piConversationId(conversationId);
        const receipt = conversationReceipt.get(wanted);
        const accepted = receipt && receipt.submission_id !== null && receipt.submission_id !== undefined;
        // A replay repeats no outward effect and is answered by its own receipt, never by re-reading a row that may since
        // have moved on. Both facts the receipt recorded are checked, so a retry cannot be attributed to another
        // Conversation or another submission.
        if (accepted) {
          if (receipt.scope !== sessionId || piConversationId(receipt.conversation_id) !== conversation
            || submissionIdentity(receipt.submission_id) !== submission) {
            throw bad(409, 'This outcome was already received by another Conversation or submission');
          }
          return {
            seq: wanted, sessionId: receipt.scope, conversationId: Number(receipt.conversation_id),
            eventId: conversationOutcomeEventId(wanted), accepted: true, replay: true, submissionId: submission,
          };
        }
        // A first receipt, or a deferral, must name a root outcome this ledger actually owes. A legacy row, a descendant,
        // a row that is live again and an identifier that is not a Pi id are all refused here, before anything is stored.
        const event = conversationEvent.get(wanted);
        if (!event) throw bad(409, 'No root Task outcome is owed for this event');
        if (typeof sessionId !== 'string' || event.scope !== sessionId) {
          throw bad(409, 'This outcome does not belong to this session');
        }
        if (conversation === undefined || conversation !== piConversationId(event.parent_session_id)) {
          throw bad(409, 'This outcome is not owed to this Conversation');
        }
        if (submission === undefined) {
          const attempts = (receipt?.attempts ?? 0) + 1;
          const nextAt = now + delay(attempts);
          if (receipt) deferConversationReceipt.run(attempts, nextAt, wanted);
          else addConversationReceipt.run(wanted, event.scope, String(conversation), event.task_id, null, attempts, nextAt, iso(now));
          return {
            seq: wanted, sessionId: event.scope, conversationId: conversation,
            eventId: conversationOutcomeEventId(wanted), accepted: false, attempts, nextAt,
          };
        }
        // The acceptance. A deferral row is completed rather than duplicated, so one event keeps one row for its whole life.
        if (receipt) acceptConversationReceipt.run(submission, iso(now), wanted);
        else addConversationReceipt.run(wanted, event.scope, String(conversation), event.task_id, submission, 0, 0, iso(now));
        return {
          seq: wanted, sessionId: event.scope, conversationId: conversation,
          eventId: conversationOutcomeEventId(wanted), accepted: true, submissionId: submission,
        };
      });
    },

    // The committed receipt of a `create` this process already made, read before any live resolution. A replay has to answer
    // what the operation recorded even when the Blueprint, the profile or the parent row it used have moved on since; a new
    // operation gets `undefined` and resolves what it needs.
    createReceipt({ key, parentSessionId, parentExecution } = {}) {
      return createReceipt(key, sessionIdentity(parentSessionId), parentExecution);
    },

    // `parentSessionId` is the session this Task was created from - the owner's Conversation, or a parent Task's own Pi
    // conversation. `parentExecution` is internal: the runtime passes it, the model never does, and the ledger verifies it
    // against the parent row rather than believing it. `blueprint.catalogRevision` is optional answer metadata: it records
    // the catalog revision the create validated, and only ever decorates the view this call commits as its receipt.
    create({ owner, agent, scope, originTurnId, title, input, blueprint, blueprintSnapshot, profile, review, boardDecision, boardQueueEntry,
      requiresPr = false, finishRequired = true, notBefore = 0, key, now = Date.now(), parentSessionId, parentExecution }) {
      // A refused review is still a decision the ledger should be able to show, and the refusal itself rolls back the
      // transaction that made it: nothing was written, which is the point - a duplicate must not become a run. The fields
      // to record are captured here and written by one more transaction in the catch below, so the *rule* and the *record
      // of the rule firing* both live in this method instead of depending on a caller to remember.
      let refusal;
      try {
        return transaction(() => {
          const parentSession = sessionIdentity(parentSessionId);
          if (parentSessionId !== undefined && parentSessionId !== null && parentSession === undefined) {
            throw bad(400, 'A parent session id cannot be empty');
          }
          if (boardDecision !== undefined && (key || parentExecution || !this.boardCapacity(profile?.id, now))) {
            throw bad(409, 'Board capacity unavailable');
          }
          const replayed = createReceipt(key, parentSession, parentExecution);
          if (replayed) return replayed;

          if (parentExecution !== undefined) {
            const parentTaskId = typeof parentExecution === 'object' && parentExecution !== null && typeof parentExecution.taskId === 'string'
              ? parentExecution.taskId : undefined;
            if (!parentTaskId) throw bad(400, 'A parent execution requires the parent Task id');
            if (parentSession === undefined) throw bad(409, 'A child Task requires the session of its parent Task');
            // The session is the relation; the supplied task id only names the row that relation must already have.
            const parent = taskBySession.get(parentSession);
            if (!parent || parent.id !== parentTaskId) throw bad(409, 'The parent Task execution is not current');
            if (parent.scope !== scope || parent.owner !== owner || parent.agent !== agent) {
              throw bad(409, 'The parent Task belongs to a different owner or scope');
            }
            // The exact fence: the named execution must be the running one, it must still be the submission it admitted, and
            // a finishing or finished parent may not start new work.
            let fencedParent;
            try { fencedParent = fenced(parent.id, parentExecution.executionId); }
            catch { throw bad(409, 'The parent Task execution is not current'); }
            try { submissionFence(fencedParent, parentExecution.submissionId); }
            catch { throw bad(409, 'The parent Task execution is not current'); }
            if (fencedParent.finish_accepted_at) throw bad(409, 'The parent Task has already finished');
            // Only a Task whose pinned Blueprint is the orchestrator may start another Task, and an orchestrator is never the
            // child: delegation cannot deepen into a chain nobody asked for.
            if (pinnedSnapshot(fencedParent.blueprint_snapshot)?.orchestrator !== true) {
              throw bad(409, 'Only an orchestrator Task can create a child Task');
            }
            if (blueprintSnapshot?.orchestrator === true) throw bad(409, 'A Task cannot create another orchestrator Task');
            // The child's recorded origin is the parent's, not whatever the caller supplied: the origin is a ledger fact.
            originTurnId = fencedParent.origin_turn_id;
          } else if (parentSession !== undefined && taskBySession.get(parentSession)) {
            // A Task's own conversation is not a Conversation: creating from it without its execution identity is exactly the
            // spoof this refuses.
            throw bad(409, 'A session that belongs to a Task can only create a child Task with its execution identity');
          }
          // The fan-out cap, checked inside this transaction so two creates in one turn cannot both pass it: BEGIN IMMEDIATE
          // is held from before the count to after the insert. It applies to a *child* (a verified parent execution), never to
          // a root Task of a Conversation - a Conversation's own Tasks are not one Task's fan-out - and it counts only
          // `queued|running` children, so a child parked on a person's answer does not hold the parent's room.
          if (parentExecution !== undefined) {
            const active = Number(activeChildren.get(scope, parentSession)?.count ?? 0);
            if (active >= maxActiveChildren) {
              throw Object.assign(
                bad(409, `This Task already has ${active} child Task${active === 1 ? '' : 's'} queued or running, and the fan-out limit is ${maxActiveChildren}`),
                { code: 'fan_out_cap', active, limit: maxActiveChildren },
              );
            }
          }
          // The review's identity, keyed on (source Task, commit), and the dedupe that uses it. It sits here, inside the
          // transaction that would write the row, and not only in the tool that asks: the ledger is the single writer, so a
          // rule kept here cannot be bypassed by another caller, and two creates that race are serialised by the immediate
          // transaction - the second sees the first row and is refused, so one (source, commit) yields one live run.
          //
          // Three outcomes, and no fourth: an in-flight review of the key refuses a second request always (the first has
          // not answered yet, so a second reviewer would duplicate work and report), a finished review refuses it unless
          // the caller asked for an explicit re-review, which is a distinct and named intent and is stamped on the row with
          // the review it supersedes, and a key whose earlier reviews all ended `failed` or `cancelled` is free to run
          // again - a mechanical failure is not an opinion about the commit, and most of the measured re-runs were exactly
          // that (`PROPOSAL.md` F4).
          const identity = reviewKey(review);
          let rereviewOf;
          if (identity !== undefined) {
            const existing = existingReviews.all(scope, identity.sourceTaskId, identity.commit);
            const inFlight = existing.find(row => !TERMINAL.has(row.status));
            if (inFlight) {
              refusal = {
                scope, sourceTaskId: identity.sourceTaskId, commit: identity.commit, decision: 'refused',
                reason: 'in_flight', existingTaskId: inFlight.id, existingStatus: inFlight.status,
              };
              throw Object.assign(
                bad(409, `Task ${inFlight.id} is already reviewing that commit and has not finished`),
                { code: 'review_exists', reason: 'in_flight', existing: inFlight.id, existingStatus: inFlight.status },
              );
            }
            // The finished review whose verdict stands: the *latest* one, never the first. A key that was re-reviewed has
            // more than one `done` row and every earlier one is superseded, so quoting the oldest would refuse a third
            // request with a verdict the commit no longer carries - a merge-direction error, `go` told over a `no_go`.
            // The same row is what an explicit re-review below is stamped as superseding.
            const decided = existing.find(row => row.status === 'done');
            if (decided && review?.rereview !== true) {
              const verdict = decided.review_verdict ? reviewVerdict(decided.review_verdict) : undefined;
              refusal = {
                scope, sourceTaskId: identity.sourceTaskId, commit: identity.commit, decision: 'refused',
                reason: 'reviewed', existingTaskId: decided.id, existingStatus: decided.status, existingVerdict: verdict,
              };
              throw Object.assign(
                bad(409, `Task ${decided.id} already reviewed that commit${verdict !== undefined && verdict !== REVIEW_VERDICT_UNSTATED ? ` with the verdict ${verdict}` : ''}`),
                { code: 'review_exists', reason: 'reviewed', existing: decided.id, existingStatus: decided.status, existingVerdict: verdict },
              );
            }
            // An explicit re-review is stamped with the review it supersedes - by the ledger, from the row it found, never
            // by the caller - so a re-review can never be mistaken for a first review of that commit.
            if (decided) rereviewOf = decided.id;
          }
          const id = newId();
          const createdAt = iso(now);
          db.prepare(`INSERT INTO task_ledger(id,scope,owner,agent,origin_turn_id,title,input,parent_session_id,blueprint_id,blueprint_revision,
            blueprint_snapshot,profile_snapshot,review_snapshot,review_source_id,review_commit,requires_pr,status,finish_required,not_before,execution_kind,created_at,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'queued', ?, ?, 'start', ?, ?)`)
            .run(id, scope, owner, agent, originTurnId, plain(title, MAX_TITLE), plain(input, MAX_INPUT), parentSession ?? null,
              blueprint?.id ?? null, blueprint?.revision ?? null,
              blueprintSnapshot === undefined ? null : JSON.stringify(blueprintSnapshot),
              profile === undefined ? null : JSON.stringify(profile),
              review === undefined ? null : JSON.stringify(rereviewOf === undefined ? review : { ...review, rereviewOf }),
              identity?.sourceTaskId ?? null, identity?.commit ?? null, requiresPr ? 1 : 0,
              finishRequired ? 1 : 0, notBefore, createdAt, createdAt);
          if (boardQueueEntry !== undefined) {
            const { root, grantHash, decision, approvalHash } = boardQueueEntry;
            if (key || parentExecution || boardDecision !== undefined || capacity.maxRunningTasks === undefined
              || !boardQueue?.()?.assignments.some(g => g.root === root && g.grantHash === grantHash)) {
              throw bad(409, 'Board assignment is not current');
            }
            db.prepare(`INSERT INTO board_dispatch(root,grant_hash,decision,approval_hash,snapshot,task_id,state)
              VALUES(?,?,?,?,?,?,'linked')`).run(root, grantHash, decision, approvalHash, JSON.stringify(blueprintSnapshot), id);
          }
          if (boardDecision !== undefined) {
            const linked = db.prepare(`UPDATE board_dispatch SET task_id=?, state='linked'
              WHERE decision=? AND state='claiming' AND task_id IS NULL AND lease IS NOT NULL`).run(id, boardDecision);
            if (linked.changes !== 1) throw bad(409, 'Board assignment is not current');
          }
          // A re-review is a decision about the *source* Task's commit, so it is recorded on the source row, in the same
          // transaction as the run it authorised: a `review` ledger record, never a notice (see `reviewRecord`). A first
          // review of a commit needs no such row - the review's own Task row is the record.
          if (rereviewOf !== undefined) {
            addEvent.run(identity.sourceTaskId, scope, 'review',
              `A deliberate re-review of ${identity.commit} was created as Task ${id}, superseding Task ${rereviewOf}.`, createdAt);
          }
          const view = taskView(row.get(id), now);
          // A create may report the catalog revision it validated beside the resolved snapshot digest. It is not a column:
          // the row already carries that revision inside its sealed snapshot, so this is answer metadata, and it is added
          // to the view *before* the receipt is remembered. A replay then answers the identical answer - the value cannot
          // drift after publication - and no schema migration is owed. A caller that passes none, including every legacy
          // path, keeps the pre-existing view and receipt byte for byte.
          if (blueprint?.catalogRevision !== undefined && view.blueprint !== undefined) {
            view.blueprint.catalogRevision = blueprint.catalogRevision;
          }
          // A new Task is a visible change of the owner's list and counts, whether it is a root or a child. `create` is the
          // only place a row appears, so it is the only place this topic moves on creation - a replayed operation key returned
          // above and bumps nothing.
          publisher.bump(owner, TASKS_TOPIC);
          if (key) remember(key, id, 'create', view, now);
          return view;
        });
      } catch (error) {
        if (refusal !== undefined) recordReviewRefusal(refusal, now);
        throw error;
      }
    },

    // The create a replayed tool call already made. A model tool marked `replay: 'safe'` runs again after a restart with the
    // same arguments under the same operation key, and that rerun is the *same* create - so a caller that refuses a new one
    // (the quota breaker's own admission check) must be able to see that this key already has an answer, instead of refusing
    // to repeat the answer it gave. The lineage rules are `create`'s own: a key is one kind, and one parent session.
    replayedCreate(key, parentSessionId) {
      if (typeof key !== 'string' || key.length === 0) return undefined;
      const stored = operation.get(key);
      if (!stored || stored.kind !== 'create') return undefined;
      const recorded = JSON.parse(stored.receipt);
      if (sessionIdentity(recorded.parentSessionId) !== sessionIdentity(parentSessionId)) return undefined;
      return recorded;
    },

    // The Orchestrator's own read. The web view uses active() and history() so terminal traffic can never crowd out
    // active work and History can page without loading everything.
    list(scope, { status, blueprint, text, limit = MAX_LIST, viewer, activeOwners } = {}, now = Date.now()) {
      if (viewer !== undefined) assertActiveMember(viewer, activeOwners);
      const query = taskQuery(scope, { status, blueprint, text, limit, order: 'created_at DESC, rowid DESC' });
      return project(db.prepare(query.sql).all(...query.values), now, { viewer });
    },

    active(scope, now = Date.now(), opts) {
      const viewer = opts?.viewer;
      if (viewer !== undefined) assertActiveMember(viewer, opts?.activeOwners);
      const query = taskQuery(scope, { status: 'active', limit: ACTIVE_LIMIT, order: 'rowid DESC' });
      return project(db.prepare(query.sql).all(...query.values), now, { viewer });
    },

    history(scope, { status = 'history', blueprint, text, cursor, limit = HISTORY_PAGE, viewer, activeOwners } = {}, now = Date.now()) {
      if (viewer !== undefined) assertActiveMember(viewer, activeOwners);
      const before = typeof cursor === 'string' && /^[0-9]{1,16}$/.test(cursor) ? Number(cursor) : undefined;
      const query = taskQuery(scope, { status, blueprint, text, limit, before, order: 'rowid DESC' });
      const rows = db.prepare(query.sql).all(...query.values);
      const last = rows.at(-1)?.seqrowid;
      return {
        tasks: project(rows, now, { viewer }),
        ...(rows.length === Math.min(Math.max(limit, 1), MAX_LIST) && last !== undefined ? { nextCursor: String(last) } : {}),
      };
    },

    // The direct children of one session, in the owner's scope only and bounded to one page: a session that started an
    // unbounded number of Tasks answers with a page of them, never with all of them. The relation is the recorded column, so
    // this answer is the same before and after any turn, a session of another scope names nothing here, and an edge the
    // create-time fence refuses (another owner's row, a row naming itself) is not a child.
    //
    // A parent's totals are on the list projection (`childCount`/`activeChildCount`), which counts every child of the page's
    // parents whatever the page carries, and the exact membership question is `isChild` - so a bounded page never changes
    // what a count says and never hides a child from the question that asks about one.
    children(scope, parentSessionId, { limit = MAX_LIST, now = Date.now() } = {}) {
      const parentSession = sessionIdentity(parentSessionId);
      if (parentSession === undefined) return [];
      return project(db.prepare(`${childPageSql} LIMIT ?`)
        .all(scope, parentSession, Math.min(Math.max(limit, 1), MAX_LIST)), now);
    },

    // Whether one Task is a direct child of the Task bound to this session: the same fence, asked about one row. It is what
    // a caller that must not be wrong about one child uses, so bounding a child page cannot change its answer.
    isChild(scope, parentSessionId, childTaskId) {
      const parentSession = sessionIdentity(parentSessionId);
      const child = typeof childTaskId === 'string' ? childTaskId : undefined;
      if (parentSession === undefined || child === undefined) return false;
      return db.prepare(`SELECT 1 AS found FROM task_ledger c
        LEFT JOIN task_ledger p ON p.task_session_id = c.parent_session_id
        WHERE c.scope=? AND c.parent_session_id=? AND c.id=?
          AND (p.id IS NULL OR (p.scope = c.scope AND p.owner = c.owner AND p.agent = c.agent AND p.id <> c.id))
        LIMIT 1`).get(scope, parentSession, child) !== undefined;
    },

    // The Tasks a parent left behind: a child still non-terminal while its parent ended `failed` or `cancelled`. It is a
    // read - nothing here fails, cancels, re-drives or rewrites a Task - and it separates the two facts the ledger can
    // tell apart: *why* the parent ended (`parentFailureCode`; `missing_finish`, `finish_rejected`, `worker_lost`, ...) and
    // whether the child has now outlived it past `deadlineMs`. A child inside that deadline is reported with
    // `pastDeadline: false`: still live under a parent that has ended is the orphan state, and how long is the only
    // difference between the two. A parent that ended `done` has no orphans. A row that never bound a conversation cannot
    // be anyone's parent, so nothing here reads it as one.
    orphans(scope, { now = Date.now(), deadlineMs = ORPHAN_DEADLINE_MS } = {}) {
      const bound = Math.max(0, Number.isFinite(deadlineMs) ? deadlineMs : ORPHAN_DEADLINE_MS);
      return orphanRows.all(scope).map(orphan => {
        const since = Date.parse(orphan.parent_outcome_at ?? orphan.parent_updated_at);
        const orphanedForMs = Number.isFinite(since) ? Math.max(0, now - since) : 0;
        return {
          taskId: orphan.id, status: orphan.status,
          parentTaskId: orphan.parent_id, parentStatus: orphan.parent_status,
          ...(orphan.parent_failure_code && { parentFailureCode: orphan.parent_failure_code }),
          orphanedForMs, pastDeadline: orphanedForMs > bound,
        };
      });
    },

    blueprints(scope) {
      return db.prepare(`SELECT DISTINCT blueprint_id FROM task_ledger WHERE scope=? AND blueprint_id IS NOT NULL
        ORDER BY blueprint_id LIMIT 32`).all(scope).map(row => row.blueprint_id);
    },

    get(scope, id, now = Date.now(), opts) {
      if (typeof now === 'object' && now !== null && opts === undefined) {
        opts = now;
        now = Date.now();
      }
      const viewer = opts?.viewer;
      if (viewer !== undefined) assertActiveMember(viewer, opts?.activeOwners);
      const task = scoped.get(id, scope);
      if (!task) return undefined;
      const allItems = itemList.all(id, MAX_ITEMS);
      const visibleItems = viewer === undefined
        ? allItems.filter(isDefaultUnrestrictedRow)
        : allItems.filter(entry => effectiveAudience(entry, task.owner).includes(viewer));
      const receiptsById = new Map(
        db.prepare('SELECT * FROM task_inbox_receipts WHERE task_id=?').all(id).map(entry => [entry.receipt_id, entry]),
      );
      const planInfo = planForTaskView(scope, id);
      const view = detailView(task, visibleItems, progressList.all(id, MAX_PROGRESS), now, receiptsById, planInfo);
      // The detail carries the same waiting derivation a list row does, from the same policy and the same instant: the
      // owner reads one reason for a wait, not a list's reason and a detail's silence.
      const waiting = waitingFor(task, capacityUsage(), now);
      return { ...view, ...(waiting && { waiting }) };
    },

    // Open Inbox items visible to the authenticated viewer. Only items in the caller's scope or explicitly addressed to
    // the caller's principal via `offer_audience` are visible, and the Markdown body never travels with the list.
    openItems(scope, opts) {
      const viewer = opts?.viewer;
      if (viewer !== undefined) assertActiveMember(viewer, opts?.activeOwners);
      const rows = viewer === undefined
        ? db.prepare(`SELECT i.id, i.task_id, i.kind, i.title, i.created_at, i.choices_json, i.offer_revision, i.offer_author,
            i.offer_audience, t.title AS task_title, t.scope AS task_scope, t.owner AS task_owner FROM task_inbox_items i
            JOIN task_ledger t ON t.id=i.task_id WHERE t.scope=? AND i.status='open' ORDER BY i.rowid DESC`)
            .all(scope)
            .filter(isDefaultUnrestrictedRow)
            .slice(0, MAX_ITEMS)
        : db.prepare(`SELECT i.id, i.task_id, i.kind, i.title, i.created_at, i.choices_json, i.offer_revision, i.offer_author,
            i.offer_audience, t.title AS task_title, t.scope AS task_scope, t.owner AS task_owner FROM task_inbox_items i
            JOIN task_ledger t ON t.id=i.task_id WHERE (t.scope=? OR i.offer_audience IS NOT NULL) AND i.status='open'
            ORDER BY i.rowid DESC`)
            .all(scope)
            .filter(entry => isViewerAllowedInScope(entry, entry.task_scope, entry.task_owner, scope, viewer))
            .slice(0, MAX_ITEMS);
      return rows.map(item => {
        const choices = parseJsonArray(item.choices_json);
        const offerAudience = parseAudienceColumn(item.offer_audience);
        return {
          id: item.id, taskId: item.task_id, taskTitle: item.task_title, kind: item.kind, title: item.title,
          createdAt: item.created_at,
          ...(choices && { choices }),
          ...(item.offer_revision && { offerRevision: item.offer_revision }),
          ...(item.offer_author && { offerAuthor: item.offer_author }),
          ...(Array.isArray(offerAudience) && offerAudience.length > 0 && { offerAudience }),
        };
      });
    },

    // The Inbox's closed half: the items visible to this viewer that have already been answered, declined, fenced or cancelled.
    resolvedItems(scope, opts) {
      const viewer = opts?.viewer;
      if (viewer !== undefined) assertActiveMember(viewer, opts?.activeOwners);
      const rows = viewer === undefined
        ? db.prepare(`SELECT i.id, i.task_id, i.kind, i.title, i.status, i.created_at, i.responded_at,
            i.choices_json, i.offer_revision, i.offer_author, i.offer_audience, i.choice_id, i.responder_actor, i.responder_kind,
            i.receipt_id, i.superseded_by, r.execution_id AS receipt_execution_id,
            t.title AS task_title, t.scope AS task_scope, t.owner AS task_owner FROM task_inbox_items i
            JOIN task_ledger t ON t.id=i.task_id
            LEFT JOIN task_inbox_receipts r ON r.receipt_id=i.receipt_id
            WHERE t.scope=? AND i.status<>'open'
            ORDER BY COALESCE(i.responded_at, i.created_at) DESC, i.rowid DESC`)
            .all(scope)
            .filter(isDefaultUnrestrictedRow)
            .slice(0, MAX_RESOLVED_ITEMS)
        : db.prepare(`SELECT i.id, i.task_id, i.kind, i.title, i.status, i.created_at, i.responded_at,
            i.choices_json, i.offer_revision, i.offer_author, i.offer_audience, i.choice_id, i.responder_actor, i.responder_kind,
            i.receipt_id, i.superseded_by, r.execution_id AS receipt_execution_id,
            t.title AS task_title, t.scope AS task_scope, t.owner AS task_owner FROM task_inbox_items i
            JOIN task_ledger t ON t.id=i.task_id
            LEFT JOIN task_inbox_receipts r ON r.receipt_id=i.receipt_id
            WHERE (t.scope=? OR i.offer_audience IS NOT NULL) AND i.status<>'open'
            ORDER BY COALESCE(i.responded_at, i.created_at) DESC, i.rowid DESC`)
            .all(scope)
            .filter(entry => isViewerAllowedInScope(entry, entry.task_scope, entry.task_owner, scope, viewer))
            .slice(0, MAX_RESOLVED_ITEMS);
      return rows.map(item => {
        const choices = parseJsonArray(item.choices_json);
        const offerAudience = parseAudienceColumn(item.offer_audience);
        const decision = itemDecision(item, item.receipt_execution_id ? { execution_id: item.receipt_execution_id } : undefined);
        return {
          id: item.id, taskId: item.task_id, taskTitle: item.task_title, kind: item.kind, title: item.title,
          status: item.status, createdAt: item.created_at, respondedAt: item.responded_at,
          ...(choices && { choices }),
          ...(item.offer_revision && { offerRevision: item.offer_revision }),
          ...(item.offer_author && { offerAuthor: item.offer_author }),
          ...(Array.isArray(offerAudience) && offerAudience.length > 0 && { offerAudience }),
          ...(item.superseded_by && { supersededBy: item.superseded_by }),
          ...(decision && { decision }),
        };
      });
    },

    // One item's Markdown body, under the three-way reference of scope/viewer, Task and item.
    // Fails closed with 403 when the item exists in scope or has an explicit non-default audience that excludes the viewer.
    inboxBody(scope, taskId, itemId, opts) {
      const viewer = opts?.viewer;
      if (viewer !== undefined) assertActiveMember(viewer, opts?.activeOwners);
      if (typeof taskId !== 'string' || typeof itemId !== 'string') return undefined;
      const found = ownedBody.get(taskId, itemId);
      if (!found) return undefined;
      if (!assertItemAudienceAccess({
        scope, itemRow: found, taskScope: found.task_scope, taskOwner: found.task_owner, viewer, activeOwners: opts?.activeOwners,
      })) {
        return undefined;
      }
      return storedInboxBody(found.body);
    },

    // One picture of one item's body, as bytes, enforcing audience and active membership before reading the asset.
    inboxAsset(scope, taskId, itemId, assetId, { now = Date.now(), viewer, activeOwners } = {}) {
      if (viewer !== undefined) assertActiveMember(viewer, activeOwners);
      if (typeof taskId !== 'string' || typeof itemId !== 'string' || !validPreviewAssetId(assetId)) return undefined;
      const found = ownedBody.get(taskId, itemId);
      if (!found) return undefined;
      if (!assertItemAudienceAccess({
        scope, itemRow: found, taskScope: found.task_scope, taskOwner: found.task_owner, viewer, activeOwners,
      })) {
        return undefined;
      }
      const body = storedInboxBody(found.body);
      if (body === undefined || !inboxBodyImageRefs(body).includes(assetId)) return undefined;
      // A read is also where an idle pod notices that its volume should shrink: at most once an hour, never per request.
      sweepPreviewAssets(now);
      const assetRow = ownedAsset.get(taskId, assetId, iso(now - PREVIEW_ASSET_TTL_MS));
      if (!assetRow) return undefined;
      return { mime: assetRow.mime, width: Number(assetRow.width), height: Number(assetRow.height), data: Buffer.from(assetRow.data) };
    },

    // Whether this Task holds that picture at all. A Task child that named another Task's asset is told to name its own, and
    // nothing about the other Task's item is disclosed.
    assetOwner(taskId, assetId) {
      if (typeof taskId !== 'string' || !validPreviewAssetId(assetId)) return false;
      return Boolean(assetAttachment.get(assetId, taskId));
    },

    // Retention, as one operation: the startup pass calls it, and a read calls the same statement at most once an hour
    // (`sweepPreviewAssets`). Nothing here reads an item's payload, so a row that is dropped is dropped by age or by its Task
    // being gone - never because a preview happened to be unreadable.
    prunePreviewAssets({ now = Date.now() } = {}) {
      previewAssetsSweptAt = now;
      return transaction(() => expirePreviewAssets.run(
        iso(now - PREVIEW_ASSET_UNATTACHED_TTL_MS), iso(now - PREVIEW_ASSET_TTL_MS)));
    },

    // The sidebar's Task counts, as one aggregate over this scope: `running` is actively running work, `paused` is work
    // waiting for the owner plus the running work the ledger recorded a block for. A Task is in exactly one of the two
    // (the SQL predicates are disjoint), and queued/scheduled work is in neither: it is not paused on a person.
    counts(scope, opts) {
      if (opts?.viewer !== undefined) assertActiveMember(opts.viewer, opts?.activeOwners);
      const counts = countTasks.get(scope);
      return { running: Number(counts?.running ?? 0), paused: Number(counts?.paused ?? 0) };
    },

    // The open Inbox items of this scope/viewer by kind - questions and reports - as the Inbox sidebar counts them. History
    // (answered, declined, cancelled, fenced) and the agent notes the relay still holds are not part of it.
    openItemCounts(scope, opts) {
      const viewer = opts?.viewer;
      if (viewer !== undefined) assertActiveMember(viewer, opts?.activeOwners);
      const counts = { questions: 0, reports: 0 };
      if (viewer === undefined) {
        const rows = db.prepare(`SELECT i.kind, i.offer_audience
          FROM task_inbox_items i JOIN task_ledger t ON t.id=i.task_id
          WHERE t.scope=? AND i.status='open'`).all(scope);
        for (const row of rows) {
          if (!isDefaultUnrestrictedRow(row)) continue;
          if (row.kind === 'question' || row.kind === 'report') counts[`${row.kind}s`] += 1;
        }
        return counts;
      }
      const rows = db.prepare(`SELECT i.kind, i.offer_audience, t.scope AS task_scope, t.owner AS task_owner
        FROM task_inbox_items i JOIN task_ledger t ON t.id=i.task_id
        WHERE (t.scope=? OR i.offer_audience IS NOT NULL) AND i.status='open'`).all(scope);
      for (const row of rows) {
        if (!isViewerAllowedInScope(row, row.task_scope, row.task_owner, scope, viewer)) continue;
        if (row.kind === 'question' || row.kind === 'report') counts[`${row.kind}s`] += 1;
      }
      return counts;
    },

    // The one place a Task becomes eligible for execution. The claim, the execution identity and the execution slot land
    // together, and so does the *obligation*: `admitted_submission_id` is cleared here, before anything is admitted, so the
    // fence fails closed for the whole window, and `next_at=0` makes the row due for `dueIntents` in the same transaction. A
    // crash after this commit therefore leaves a running row owing one admission under an identity that is already recorded -
    // never a lost claim and never a second execution. The slot is taken in this same UPDATE, so a claim that won the
    // capacity check is a reservation every other handle sees.
    claim(now) {
      const queue = boardQueue?.();
      let prepare;
      const claimed = transaction(() => {
        const choice = queue && joinedClaim(queue, now);
        if (choice?.prepare) {
          // A slow or unreachable Board must yield its turn even if its
          // backoff expires before the next tick (or the worker restarts).
          advanceLane.run(choice.lane);
          prepare = choice.prepare;
          return;
        }
        const next = queue ? choice?.task : nextClaim(now);
        if (!next) return undefined;
        // A retry of a resume keeps its execution identity, so the same child is continued instead of a second one being
        // started. Only a Task without one mints a new ID - and a new execution is a new run, so its restart count starts
        // over and the fence it inherits is none.
        const executionId = next.execution_id ?? newId();
        const fresh = next.execution_id == null;
        const changed = db.prepare(`UPDATE task_ledger SET status='running', execution_id=?, claim_at=?, claim_expires=?,
          admitted_submission_id=NULL, slot_held=1, next_at=0, attempts=?, updated_at=?
          WHERE id=? AND status='queued' AND hold_code IS NULL AND not_before<=?`)
          .run(executionId, now, now + CLAIM_LEASE_MS, fresh ? 0 : (next.attempts ?? 0), iso(now), next.id, now);
        if (changed.changes !== 1) return undefined;
        // Queued -> running is what the Active list and the running count show, and it is the row's own recorded owner whose
        // topic moves: the scheduler runs for every owner in this pod. The slot this claim took is worker-wide, though, so
        // every other owner whose queued row now has a bound to explain is announced too.
        if (choice) advanceLane.run(choice.lane);
        publisher.bump(next.owner, TASKS_TOPIC);
        announceWaiting(next.owner);
        return row.get(next.id);
      });
      // No HTTP inside SQLite or on the scheduler's awaited path. Neither
      // execution nor slot exists until a later claim repeats every check.
      if (prepare) queue.prepare(prepare);
      return claimed;
    },

    // A branch reservation (issue #99, second slice) taken *before* Pi is asked to place the request. A branch is not a
    // Task: it holds one of the same worker slots from `branch_reservations`, so a full worker refuses it exactly as it
    // refuses a Task claim, and a branch that holds the last slot refuses the next Task claim. The key is the stable branch
    // execution plus the exact Pi request identity the submit will use, so a replay of the same request finds its own row
    // instead of launching a second run, and either half colliding with a different identity is refused. Capacity is checked
    // in the same `BEGIN IMMEDIATE` transaction that writes the row, over the Task rows and the other branches alike.
    reserveBranch({ branchExecutionId, requestId, profileId, now = Date.now() } = {}) {
      const execution = submissionIdentity(branchExecutionId);
      const request = submissionIdentity(requestId);
      if (execution === undefined || request === undefined) {
        throw bad(400, 'A branch reservation needs a branch execution and a request identity');
      }
      const profile = profileId === undefined || profileId === null || profileId === '' ? undefined : String(profileId);
      return transaction(() => {
        // A key already on file is answered from the file. The same pair is the same request, so it is a replay and never a
        // second admission; a different pair sharing either half is a conflicting identity, refused because one slot cannot
        // belong to two executions and one request identity cannot name two submissions.
        const existing = branchByExecution.get(execution) ?? branchByRequest.get(request);
        if (existing) {
          if (existing.branch_execution_id !== execution) {
            return { admitted: false, reason: 'conflict', field: 'execution', reservation: branchView(existing) };
          }
          if (existing.request_id !== request) {
            return { admitted: false, reason: 'conflict', field: 'request', reservation: branchView(existing) };
          }
          // The same request cannot be admitted under a different profile: the slot it holds is charged to the profile it
          // was reserved for, and letting a duplicate move it would silently move another reader's waiting note.
          if ((existing.resolved_profile ?? null) !== (profile ?? null)) {
            return { admitted: false, reason: 'conflict', field: 'profile', reservation: branchView(existing) };
          }
          // A settled reservation has already spent its request. It is never admitted again - otherwise a settled
          // `not_admitted` replay would launch a submission while holding no slot at all - so the caller is told the row is
          // settled and must not submit.
          if (existing.settled_at !== null) {
            return { admitted: false, reason: 'settled', replay: true, submit: false, reservation: branchView(existing) };
          }
          // A live duplicate returns the row that already holds the slot and never submits. A bound one carries the receipt
          // Pi gave the first admission; a pending one has no submission yet, so the caller reconciles that exact request
          // with Pi and binds the original instead of launching a second run.
          return {
            admitted: true, replay: true, submit: false, ...(existing.submission_id === null && { reason: 'pending' }),
            reservation: branchView(existing),
          };
        }
        // The bound `claim` applies, in the same order: the worker total first, then the reservation's own profile bucket,
        // over every durable holder of a slot. A refusal writes nothing, so it is a deferral and not an answer.
        if (!capacity.off) {
          const reserved = capacityHolders();
          if (capacity.maxRunningTasks !== undefined && reserved.length >= capacity.maxRunningTasks) {
            return { admitted: false, reason: 'capacity', used: reserved.length, limit: capacity.maxRunningTasks };
          }
          const limits = capacity.profileLimits;
          if (limits !== undefined) {
            const bucket = capacityBucket({ resolved_profile: profile }, limits);
            const limit = limits[bucket];
            const used = reserved.reduce((count, other) => count + (capacityBucket(other, limits) === bucket ? 1 : 0), 0);
            if (limit !== undefined && used >= limit) {
              return { admitted: false, reason: 'profile', profile: bucket, used, limit };
            }
          }
        }
        addBranchReservation.run(newId(), execution, request, profile ?? null, iso(now), iso(now));
        // A branch taking a slot is news to every owner whose row can carry a capacity note, exactly as a Task claim is.
        announceWaiting();
        return { admitted: true, replay: false, submit: true, reservation: branchView(branchByExecution.get(execution)) };
      });
    },

    // The exact submission Pi admitted for a reserved request, recorded once. The binding is what a settlement may name: an
    // unbound reservation is an unknown (the request may or may not have been placed) and can only be released by a
    // definite non-admission. A second, different submission for the same reservation is a conflict and is refused; the same
    // one is a replay. A submission already bound to *another* reservation is a conflict too, even after that reservation
    // settled: one Pi submission may hold one branch slot, and the durable unique index is the final authority. Every
    // conflict is answered before anything is written.
    bindBranchSubmission({ branchExecutionId, requestId, submissionId, now = Date.now() } = {}) {
      const execution = submissionIdentity(branchExecutionId);
      const request = submissionIdentity(requestId);
      if (execution === undefined || request === undefined) {
        throw bad(400, 'A branch binding needs a branch execution and a request identity');
      }
      const submission = submissionIdentity(submissionId);
      return transaction(() => {
        const existing = branchByExecution.get(execution);
        if (!existing || existing.request_id !== request) return { bound: false, reason: 'unknown' };
        if (existing.settled_at !== null) return { bound: false, reason: 'settled', reservation: branchView(existing) };
        // Silence is not an admission: an empty identity cannot be bound and must not be turned into the text "undefined".
        if (submission === undefined) return { bound: false, reason: 'unknown', reservation: branchView(existing) };
        if (existing.submission_id !== null) {
          return existing.submission_id === submission
            ? { bound: true, replay: true, reservation: branchView(existing) }
            : { bound: false, reason: 'conflict', field: 'submission', reservation: branchView(existing) };
        }
        // The same identity already on another row is not this reservation's submission, whichever state that row is in.
        const owner = branchBySubmission.get(submission);
        if (owner && owner.id !== existing.id) {
          return { bound: false, reason: 'conflict', field: 'submission', reservation: branchView(existing) };
        }
        try {
          db.prepare('UPDATE branch_reservations SET submission_id=?, updated_at=? WHERE id=? AND submission_id IS NULL')
            .run(submission, iso(now), existing.id);
        } catch (error) {
          // The unique index is the final authority: a race between two bindings loses here as a typed conflict rather than
          // as a raw constraint error, and the losing row keeps no submission.
          if (/UNIQUE constraint failed/i.test(String(error?.message ?? ''))) {
            return { bound: false, reason: 'conflict', field: 'submission', reservation: branchView(existing) };
          }
          throw error;
        }
        return { bound: true, replay: false, reservation: branchView(branchByExecution.get(execution)) };
      });
    },

    // The only way a branch returns its slot. `evidence` is Pi's own answer about this exact reservation, never a local
    // assumption: a bound submission is released by a confirmed terminal status for that exact submission id, and an unbound
    // request is released only by a definite non-admission of that exact request. Everything else - no evidence, a different
    // submission, a live status, a local cancellation, an elapsed time - keeps the slot and reports why, so an uncertain
    // execution never becomes free room. This is not a scheduler and it writes no Task: the row stays readable for the
    // restart reconciliation.
    settleBranchReservation({ branchExecutionId, requestId, evidence, now = Date.now() } = {}) {
      const execution = submissionIdentity(branchExecutionId);
      const request = submissionIdentity(requestId);
      if (execution === undefined || request === undefined) {
        throw bad(400, 'A branch settlement needs a branch execution and a request identity');
      }
      return transaction(() => {
        const existing = branchByExecution.get(execution);
        if (!existing || existing.request_id !== request) return { released: false, reason: 'unknown' };
        if (existing.settled_at !== null) return { released: false, reason: 'settled', reservation: branchView(existing) };
        const record = branchView(existing);
        if (evidence === null || typeof evidence !== 'object') return { released: false, reason: 'unknown', reservation: record };
        if (evidence.kind === 'not_admitted') {
          // Only the request identity can speak for an unbound reservation. A bound one names a submission, and Pi saying the
          // request never landed cannot describe a submission this row recorded as placed.
          if (existing.submission_id !== null) return { released: false, reason: 'bound', reservation: record };
          if (submissionIdentity(evidence.requestId) !== request) return { released: false, reason: 'mismatch', reservation: record };
          db.prepare(`UPDATE branch_reservations SET settled_at=?, settle_reason='not_admitted', updated_at=?
            WHERE id=? AND settled_at IS NULL`).run(iso(now), iso(now), existing.id);
          announceWaiting();
          return { released: true, reservation: branchView(branchByExecution.get(execution)) };
        }
        if (evidence.kind !== 'submission') return { released: false, reason: 'unknown', reservation: record };
        // Nothing may be settled against a submission this reservation never bound: the submission it names could be some
        // other execution's.
        if (existing.submission_id === null) return { released: false, reason: 'unbound', reservation: record };
        if (submissionIdentity(evidence.submissionId) !== existing.submission_id) {
          return { released: false, reason: 'mismatch', reservation: record };
        }
        if (!TERMINAL_PI_SUBMISSION.has(evidence.status)) {
          return { released: false, reason: 'not_terminal', reservation: record };
        }
        db.prepare(`UPDATE branch_reservations SET settled_at=?, settle_reason=?, updated_at=?
          WHERE id=? AND settled_at IS NULL`).run(iso(now), plain(String(evidence.status), MAX_NOTE), iso(now), existing.id);
        announceWaiting();
        return { released: true, reservation: branchView(branchByExecution.get(execution)) };
      });
    },

    // Every reservation nobody has released - pending (no submission bound) and bound (a submission Pi has not confirmed
    // ended). They are the restart reconciliation's input: the caller asks Pi about the exact request or the exact
    // submission before deciding anything, and the slot stays held meanwhile. The read is bounded by what this pod's
    // branches owe; it authorises no admission and launches nothing.
    pendingBranchReservations() {
      return branchUnsettled.all().map(branchView);
    },

    // One reservation by its branch execution, for a caller that already knows the branch. Store-only: no route and no
    // tool reads it.
    branchReservation(branchExecutionId) {
      const execution = submissionIdentity(branchExecutionId);
      return execution === undefined ? undefined : branchView(branchByExecution.get(execution));
    },

    // A Task's own Pi conversation, bound to it once. The runtime calls this after the claim and before the admission, so
    // every child that names this conversation as its parent can be resolved back to this row. The write is idempotent for
    // the same session under the current execution, and fails closed for everything else: a different execution is not the
    // writer, a second session is a rebinding (the column is immutable), and a session already bound elsewhere is a
    // duplicate the partial unique index refuses. A Task created before this slice simply has no session until one is bound.
    bindTaskSession({ taskId, executionId, sessionId, now = Date.now() }) {
      const session = sessionIdentity(sessionId);
      if (session === undefined) throw bad(400, 'A session id is required to bind a Task');
      return transaction(() => {
        const task = row.get(taskId);
        if (!task) throw bad(404, 'Task not found');
        const bound = sessionIdentity(task.task_session_id);
        if (bound !== undefined && bound !== session) throw bad(409, 'This Task is already bound to another session');
        // The binding is a write of one execution, so only the execution the row records may make it (or repeat it).
        if (task.status !== 'running' || task.execution_id !== executionId) return false;
        if (bound === session) return true;
        const other = taskBySession.get(session);
        if (other && other.id !== taskId) throw bad(409, 'This session is already bound to another Task');
        let changed;
        try {
          changed = db.prepare(`UPDATE task_ledger SET task_session_id=?, updated_at=?
            WHERE id=? AND task_session_id IS NULL AND execution_id=? AND status='running'`)
            .run(session, iso(now), taskId, executionId);
        } catch (error) {
          // The unique index is the final authority: a race between two claims loses here rather than leaving two rows.
          if (/UNIQUE constraint failed/i.test(String(error?.message ?? ''))) throw bad(409, 'This session is already bound to another Task');
          throw error;
        }
        return changed.changes === 1;
      });
    },

    // The admissions this ledger owes: a running row with no recorded submission. That is the durable start/resume intent
    // (design §4 T1, T3) - the column the relay's `dispatch_pending`/`dispatch_epoch` pair existed to simulate across a wire
    // that no longer exists. `next_at` is local backoff, so a transient refusal is retried without replacing the execution.
    dueIntents(now, limit = 8) {
      return db.prepare(`SELECT * FROM task_ledger WHERE status='running' AND admitted_submission_id IS NULL AND next_at<=?
        ORDER BY claim_at, rowid LIMIT ?`).all(now, Math.min(Math.max(limit, 1), 32));
    },

    admissionTarget({ taskId, executionId }) {
      return admissionTarget(taskId, executionId);
    },

    // Atomic slot reacquisition for a retry or a resolved legacy assignment. The `profileId` is the one the dispatch resolved
    // for the row (its pin, its Blueprint's profile, or the worker default); it is recorded on the row even when the
    // acquisition is refused, so `claim` charges that bucket from then on and an unresolvable legacy assignment is never
    // silently read as `default` after its first dispatch. A refusal releases the row's slot, if any, and sets its retry
    // horizon.
    acquireSlot({ taskId, executionId, profileId, now = Date.now() } = {}) {
      return transaction(() => acquireSlotIn({ taskId, executionId, profileId, now }));
    },

    // Opening the admission window. The clear-first transaction of design §11 D1 happens here, together with the read that
    // authorises it: the old identity is gone before Pi commits, so nothing stale can settle against the new submission,
    // and `admission_pending` makes the window refuse instead of reading as "no admission yet".
    //
    // The window also reacquires the execution slot atomically: every admission path opens it, including a retry after a
    // confirmed withdrawal (a cooling profile, an aborted submission) whose slot was handed back. A refusal therefore leaves
    // the window closed and the row deferred rather than admitting over the bound - the slot check cannot be skipped by a
    // path that does not go through `claim`. `profileId` is the profile the dispatch resolved, so a legacy assignment is
    // charged to it and the resolution is durable for the next claim.
    beginAdmission({ taskId, executionId, profileId, now = Date.now() }) {
      return transaction(() => {
        const target = admissionTarget(taskId, executionId);
        if (!target.allowed) return target;
        const slot = acquireSlotIn({ taskId, executionId, profileId, now });
        if (!slot.held) return { allowed: false, reason: 'capacity' };
        db.prepare(`UPDATE task_ledger SET admitted_submission_id=NULL, admission_pending=1, admission_withdrawn=0,
          updated_at=? WHERE id=?`).run(iso(now), taskId);
        return { allowed: true };
      });
    },

    // An admission that landed, in this process, under this execution. The identity is recorded *after* the admission and is
    // the only value a settlement may name from then on (design §11 D1). `itemId` is the answer a resume delivered: its
    // receipt and the cleared resume slot are the durable proof, and they commit here with the identity. `clearBlock`
    // is passed by a continuation, which is what a visible block was waiting for.
    //
    // `workflowWakeSeq` is the wake this admission received: one frozen child outcome. The receipt, the Pi submission fence
    // and the cleared `workflow_wake_seq` are one write, so a crash cannot leave an event received by a wake that was never
    // admitted, or an admitted wake whose event is still owed. A replay of the same admission is answered by its receipt;
    // a different submission, a different wake, a stale execution or a cancelled row is refused.
    recordAdmission({ taskId, executionId, submissionId, itemId, clearBlock = false, expectedSubmissionId, workflowWakeSeq, now = Date.now() }) {
      return transaction(() => {
        const task = row.get(taskId);
        if (!task || task.status !== 'running' || task.execution_id !== executionId || !matchesAdmission(task, expectedSubmissionId)) return false;
        // An admission records the identity Pi gave it. Nothing is recorded from silence: `undefined` is not a submission,
        // and turning it into the text "undefined" would fabricate one.
        const admitted = submissionIdentity(submissionId);
        if (admitted === undefined) return false;
        const receivedWake = workflowWakeSeq === undefined || workflowWakeSeq === null
          ? undefined : acknowledgeParentOutcome(task, admitted, workflowWakeSeq, now);
        db.prepare(`UPDATE task_ledger SET admitted_submission_id=?, admission_withdrawn=0, admission_pending=0, claim_expires=?,
          slot_held=1, next_at=0, blocked_reason=CASE WHEN ? THEN NULL ELSE blocked_reason END, updated_at=? WHERE id=?`)
          .run(admitted, now + CLAIM_LEASE_MS, clearBlock ? 1 : 0, iso(now), taskId);
        // The wake the receipt belongs to is spent with it. A newer freeze is not this acknowledgement's, so it is left for
        // its own admission.
        if (receivedWake !== undefined) {
          db.prepare('UPDATE task_ledger SET workflow_wake_seq=NULL WHERE id=? AND workflow_wake_seq=?').run(taskId, receivedWake);
        }
        if (itemId) {
          db.prepare(`UPDATE task_inbox_items SET delivered_at=? WHERE id=? AND task_id=? AND delivered_at IS NULL`)
            .run(iso(now), itemId, taskId);
          // Clearing the resume slot also returns the Task to a plain start, so a later recovery reattaches to the same
          // admitted execution instead of scheduling an empty resume with no item left to deliver.
          db.prepare(`UPDATE task_ledger SET resume_item_id=NULL, execution_kind='start' WHERE id=? AND resume_item_id=?`)
            .run(taskId, itemId);
        }
        // The admission is visible twice: the Task's own detail moves (a block cleared, an admission recorded) and, when it
        // delivered an Inbox answer, that item's `deliveredAt` is stamped and the Inbox list changes with it.
        publisher.bump(task.owner, itemId ? [TASKS_TOPIC, INBOX_TOPIC] : TASKS_TOPIC);
        return true;
      });
    },

    // A restart lost the process-local waiters, not the claims. Scan fresh admissions once in
    // short pages, without holding a SQLite cursor across Pi calls or changing any lease.
    *liveWatches(now, limit = 8) {
      const page = db.prepare(`SELECT rowid, id, execution_id, admitted_submission_id FROM task_ledger
        WHERE rowid>? AND status='running' AND admitted_submission_id IS NOT NULL AND admission_pending=0
        AND claim_expires>? ORDER BY rowid LIMIT ?`);
      let cursor = 0;
      for (;;) {
        const batch = page.all(cursor, now, Math.min(Math.max(limit, 1), 32));
        if (!batch.length) return;
        cursor = batch.at(-1).rowid;
        yield* batch;
      }
    },

    // Every live execution whose lease has run out. The tick reads each one back from Pi: this is a question, never a
    // verdict (design §11 D5).
    dueLease(now, limit = 8) {
      return db.prepare(`SELECT * FROM task_ledger WHERE status='running' AND admitted_submission_id IS NOT NULL
        AND (claim_expires IS NULL OR claim_expires<=?) ORDER BY claim_expires, rowid LIMIT ?`)
        .all(now, Math.min(Math.max(limit, 1), 32));
    },

    // Pi still holds the submission: renew the lease the claim recorded. This is the replacement for the deleted heartbeat
    // loop - a renewal site that is the scheduler's, not the child's - and it is the only thing a lease expiry may lead to
    // when the child is alive.
    reclaimReattach({ taskId, executionId, expectedSubmissionId, now = Date.now() }) {
      const changed = db.prepare(`UPDATE task_ledger SET claim_expires=?, updated_at=? WHERE id=? AND execution_id=? AND status='running'
        AND (? IS NULL OR (admission_pending=0 AND admitted_submission_id=?))`)
        .run(now + CLAIM_LEASE_MS, iso(now), taskId, executionId, expectedSubmissionId ?? null, expectedSubmissionId ?? null);
      return changed.changes === 1;
    },

    // Pi answered `aborted`: the submission was withdrawn before it was ever placed, so nothing ran and nothing was
    // delivered. The *initial* requestId is spent, so a new submission is only ever admitted under a restart requestId
    // derived from this count (design §4 T4). The obligation is re-opened and the fence cleared; a settlement from the
    // submission that never ran is refused from that instant.
    reclaimResubmit({ taskId, executionId, expectedSubmissionId, now = Date.now() }) {
      return transaction(() => {
        const task = row.get(taskId);
        if (!task || task.status !== 'running' || task.execution_id !== executionId || !matchesAdmission(task, expectedSubmissionId)) return false;
        const attempts = (task.attempts ?? 0) + 1;
        // A withdrawn submission is not a settlement's business until the restart admission lands.
        // Pi answered that the submission never landed, so there is no live execution to reserve: the slot goes back and the
        // retry reacquires it atomically just before its own admission.
        db.prepare(`UPDATE task_ledger SET admitted_submission_id=NULL, admission_withdrawn=1, admission_pending=0, slot_held=0, attempts=?,
          claim_expires=NULL, next_at=?, updated_at=? WHERE id=?`).run(attempts, now + delay(attempts), iso(now), taskId);
        // The row's own note changes (its horizon), and the slot it handed back is every waiting reader's news: a bound
        // that is no longer full must stop saying it is.
        publisher.bump(task.owner, TASKS_TOPIC);
        announceWaiting(task.owner);
        return true;
      });
    },

    // A record that is genuinely gone. The Task ends with that reason; nothing is replaced by a fresh execution, because a
    // new child would be a different run of work nobody can prove the state of (design §5 "When Pi cannot answer").
    // `failureCode` says *which kind* of loss it was; the default is that the execution this row recorded is not this
    // worker's any more, and a caller with a more exact answer (a start refusal's own code) passes it.
    reclaimLost({ taskId, executionId, reason, expectedSubmissionId, now = Date.now(), failureCode = FAILURE_CODES.workerLost }) {
      return transaction(() => {
        const task = row.get(taskId);
        if (!task || task.status !== 'running' || task.execution_id !== executionId || !matchesAdmission(task, expectedSubmissionId)) return false;
        expireSteers(task, now);
        const code = failureCodeIn(failureCode);
        db.prepare(`UPDATE task_ledger SET status='failed', outcome=NULL, failure=?, failure_code=?, execution_kind='start', resume_item_id=NULL,
          hold_code=NULL, hold_reason=NULL, hold_at=NULL, hold_failure_class=NULL, hold_attempts=NULL,
          admission_pending=0, slot_held=0, context=NULL, claim_at=NULL, claim_expires=NULL, next_at=0, blocked_reason=NULL, updated_at=? WHERE id=?`)
          .run(plain(reason, MAX_NOTE), code, iso(now), taskId);
        addEvent.run(taskId, task.scope, 'outcome', `Task “${task.title}” failed: ${plain(reason, MAX_NOTE)}`, iso(now));
        // The children a dead execution started are left exactly as they are; the roll-up is the record that they existed.
        writeRollup(task, 'failed');
        reconcilePlanForTaskInTransaction(taskId, now);
        publisher.bump(task.owner, TASKS_TOPIC);
        announceWaiting(task.owner);
        return true;
      });
    },

    // An obligation that is owed but not yet due: a resume whose child has not parked, a pre-admission refusal that has to
    // wait for a workspace. It is not a block - nothing is wrong with the Task that the owner should read - so it records no
    // reason; only the retry horizon moves, which the waiting note on an unadmitted execution holding no slot states.
    deferIntent({ taskId, executionId, ms = 1_000, now = Date.now() }) {
      const task = row.get(taskId);
      const changed = db.prepare(`UPDATE task_ledger SET next_at=?, updated_at=?
        WHERE id=? AND execution_id=? AND status='running' AND admitted_submission_id IS NULL`)
        .run(now + Math.min(Math.max(ms, 100), 300_000), iso(now), taskId, executionId);
      if (changed.changes !== 1) return false;
      // The horizon is a visible fact only on a row that can carry the note: an unadmitted execution holding no slot and
      // naming no owner-facing block. Everywhere else it is the scheduler's own bookkeeping and announces nothing.
      if (task && task.slot_held === 0 && !task.blocked_reason) publisher.bump(task.owner, TASKS_TOPIC);
      return true;
    },

    // A recoverable refusal (an unavailable profile, a lost worktree, a workspace that moved) keeps the Task running with a
    // visible reason. `withdraw` is the worker's own distinction between a retirement and an observation: a submission that
    // has ended is withdrawn - its identity cleared, which refuses any settlement still in flight from it, and the intent
    // re-opened so the same execution is continued after the backoff - while a temporary condition on a live submission is
    // only recorded, leaving that submission the authority to finish.
    //
    // `eventKind` names the one event a *new* reason writes. It is `blocked` unless the caller is saying something the
    // ledger wants counted separately: the quota breaker passes `profile`, so "dispatches skipped because a profile was
    // cooling" is one `SELECT count(*) FROM task_events WHERE kind='profile'`. A repeated reason still writes nothing, so a
    // cooldown that spans many ticks is one event and not one per tick.
    block({ taskId, executionId, reason, now = Date.now(), retryAfterMs = 60_000, withdraw = false, expectedSubmissionId, eventKind = 'blocked' }) {
      return transaction(() => {
        const task = row.get(taskId);
        if (!task || task.status !== 'running' || task.execution_id !== executionId || task.finish_accepted_at ||
            !matchesAdmission(task, expectedSubmissionId)) return false;
        const first = task.blocked_reason !== reason;
        const backoff = Math.min(Math.max(retryAfterMs, 1_000), 300_000);
        db.prepare(`UPDATE task_ledger SET blocked_reason=?, next_at=CASE WHEN ? THEN ? ELSE next_at END,
          admitted_submission_id=CASE WHEN ? THEN NULL ELSE admitted_submission_id END,
          admission_withdrawn=CASE WHEN ? THEN 1 ELSE admission_withdrawn END,
          admission_pending=CASE WHEN ? THEN 0 ELSE admission_pending END,
          slot_held=CASE WHEN ? THEN 0 ELSE slot_held END,
          claim_expires=CASE WHEN ? THEN NULL ELSE claim_expires END, updated_at=? WHERE id=?`)
          .run(plain(reason, MAX_NOTE), withdraw ? 1 : 0, now + backoff, withdraw ? 1 : 0, withdraw ? 1 : 0, withdraw ? 1 : 0,
            withdraw ? 1 : 0, withdraw ? 1 : 0, iso(now), taskId);
        if (first) addEvent.run(taskId, task.scope, eventKind, `Task “${task.title}” is blocked: ${plain(reason, MAX_NOTE)}`, iso(now));
        // A block the owner can read is a visible change; repeating the same reason only moves a local retry horizon (the
        // scheduler's own bookkeeping) and is not announced, so a retrying block cannot become a per-tick frame. A
        // withdrawal is the exception that matters here: it hands a reservation back, which moves every waiting note.
        if (first || withdraw) publisher.bump(task.owner, TASKS_TOPIC);
        if (withdraw && task.slot_held === 1) announceWaiting(task.owner);
        return true;
      });
    },

    // An item's two fields are its `title` and its Markdown `body`, and both are mandatory. The title is validated here as
    // well as by the tool because the ledger is the last place that decides what may become a row: an over-long or empty
    // title refuses the park rather than being stored trimmed. `readImage` is the pod's bounded reader for one of the
    // pictures the body names.
    //
    // The body gate is the ledger's own too, and the reader is invoked *here*, after the operation receipt, the execution
    // fence, the submission fence and the open-item check have all passed, and only for a park that is actually going to
    // write - so a replayed receipt never re-reads a file that has since changed or been deleted, and no read happens for a
    // park the ledger is about to refuse. Every read, every raster gate and the whole picture budget are checked before the
    // item row exists, and the row, its assets and its body are one transaction: a body that is refused leaves no item and
    // no picture behind.
    park({ taskId, executionId, kind, title, body, choices, audience, author, readImage, key, submissionId, now = Date.now() }) {
      return transaction(() => {
        const previous = receipt(key, taskId, 'inbox');
        if (previous) return previous;
        const task = fenced(taskId, executionId);
        // An Inbox item suspends the Task, so it belongs to exactly one admission: a park from a submission a retirement
        // withdrew must not suspend the one that replaced it (§11 D1).
        submissionFence(task, submissionId);
        if (task.finish_accepted_at) throw bad(409, 'Finish was accepted; this execution cannot open another Inbox item');
        if (openItem.get(taskId)) throw bad(409, 'This task already has an open Inbox item');
        // The title is a plain, single-line item: the ledger applies its own bound and invisible-character policy, and a
        // blank or over-long value is refused whole rather than trimmed into something the child did not write.
        if (typeof title !== 'string') throw bad(400, 'title must be text');
        const storedTitle = title.toWellFormed().replace(unsafe, '');
        if (storedTitle.trim().length === 0) throw bad(400, 'title must not be empty');
        if (storedTitle.length > MAX_TITLE) throw bad(400, `title must be ${MAX_TITLE} characters or fewer`);
        let normalizedChoices;
        if (choices !== undefined) {
          const check = validateInboxChoices(choices);
          if (!check.ok) throw bad(400, check.error);
          normalizedChoices = check.choices;
        }
        const audCheck = validateOfferAudience(audience, task.owner);
        if (!audCheck.ok) throw bad(400, audCheck.error);
        const normalizedAudience = audCheck.audience;
        const offerAuthor = typeof author === 'string' && author.trim().length > 0 ? author.trim() : task.agent;
        const id = newId();
        // The Markdown body, re-validated here as the ledger's own gate and mandatory for every new item. Its pictures are
        // read now, once each, from this Task's own workspace through the reader the caller injected; the results are the
        // ledger's assets, so what the owner reads later is what the file contained at the moment the item was parked, not
        // whatever the path holds afterwards.
        const bodyText = typeof body === 'string' ? body : body?.markdown;
        if (bodyText === undefined) throw bad(400, 'body is required.');
        const preparedBody = normaliseInboxBody(bodyText);
        const bodyImages = [];
        for (const image of preparedBody.images) {
          if (typeof readImage !== 'function') throw bad(400, 'An image in body could not be read from this Task workspace.');
          // The reader may hand back the bytes or the asset shape it already validated; either way the ledger's own gate is
          // what decides, so a reader that skipped a check cannot widen what is stored. The item id is bound at insert, so
          // the budget below can only ever drop a capture, never a reference this park is about to store.
          const read = readImage(image.source);
          const bytes = Buffer.isBuffer(read) ? read : read?.bytes;
          const asset = normalisePreviewAsset({ bytes });
          const storedAsset = insertPreviewAsset({ taskId, asset, now, attachedItemId: id });
          bodyImages.push({ source: image.source, asset: storedAsset.assetId });
        }
        const storedBody = JSON.stringify({
          version: INBOX_BODY_VERSION, markdown: preparedBody.markdown, images: bodyImages,
        });
        if (Buffer.byteLength(storedBody, 'utf8') > MAX_INBOX_BODY_PAYLOAD) {
          throw bad(400, `body is larger than the ${MAX_INBOX_BODY_PAYLOAD}-byte body payload limit once its images are stored.`);
        }
        const bodyDigest = createHash('sha256').update(storedBody, 'utf8').digest('hex');
        const offerRevision = computeOfferRevision({
          taskId,
          itemId: id,
          executionId,
          kind,
          title: storedTitle,
          bodyDigest,
          choices: normalizedChoices ?? null,
          audience: normalizedAudience,
          author: offerAuthor,
        });
        db.prepare(`INSERT INTO task_inbox_items(id,task_id,kind,title,status,created_at,body,choices_json,offer_revision,offer_author,offer_audience)
          VALUES(?,?,?,?, 'open', ?,?,?,?,?,?)`)
          .run(id, taskId, kind, storedTitle, iso(now), storedBody,
            normalizedChoices ? JSON.stringify(normalizedChoices) : null,
            offerRevision, offerAuthor, JSON.stringify(normalizedAudience));
        journalBoardStop(task, null, id, offerRevision);
        // The body is now the item's, so its pictures survive the unattached retention pass until the review window ends:
        // each was bound to this item at insert, before the row exists, and the whole thing is one transaction.
        // A parked Task is waiting for a person, and a person may take a day: the lease is released rather than allowed to
        // expire on work nobody is running (design §4 T2).
        db.prepare(`UPDATE task_ledger SET status='waiting', execution_kind='resume', resume_item_id=?, context=?, claim_at=NULL,
          claim_expires=NULL, slot_held=0, next_at=0, updated_at=? WHERE id=?`)
          .run(id, null, iso(now), taskId);
        // The notice carries the title only: the body is owner-facing prose, read through its own scoped route, and an
        // event is a routine read of the conversation.
        const text = kind === 'question'
          ? `Task “${task.title}” is waiting for input: ${storedTitle.slice(0, MAX_NOTE)}`
          : `Task “${task.title}” submitted a report for review: ${storedTitle.slice(0, MAX_NOTE)}`;
        addInboxEvent.run(taskId, task.scope, 'inbox', text, iso(now), id);
        // One parked item is two visible things: the Task left the running list for "waiting for input", and the Inbox gained
        // an open item with a badge count. The question also leaves the slot free, which every waiting reader can see.
        publisher.bump(task.owner, [TASKS_TOPIC, INBOX_TOPIC]);
        for (const member of normalizedAudience) {
          if (member !== task.owner) publisher.bump(member, INBOX_TOPIC);
        }
        announceWaiting(task.owner);
        return remember(key, taskId, 'inbox', {
          itemId: id,
          status: 'open',
          offerRevision,
          ...(normalizedChoices && { choices: normalizedChoices }),
        }, now);
      });
    },

    // Explicitly withdraw or supersede an open offer so stale responses against its offerRevision are refused 409.
    withdrawOffer(scopeOrOpts, itemIdArg, nowArg = Date.now(), optsArg) {
      const argObj = typeof scopeOrOpts === 'object' && scopeOrOpts !== null ? scopeOrOpts : undefined;
      const scope = argObj ? argObj.scope : scopeOrOpts;
      const itemId = argObj ? argObj.itemId : itemIdArg;
      const taskId = argObj ? argObj.taskId : optsArg?.taskId;
      const supersededBy = argObj ? argObj.supersededBy : optsArg?.supersededBy;
      const reason = argObj ? argObj.reason : optsArg?.reason;
      const actorArg = argObj ? argObj.actor : optsArg?.actor;
      const actorKindArg = argObj ? argObj.actorKind : optsArg?.actorKind;
      const now = argObj ? (argObj.now ?? Date.now()) : (typeof nowArg === 'number' ? nowArg : Date.now());
      return transaction(() => {
        const record = item.get(itemId);
        if (!record) throw bad(404, 'Inbox item not found');
        const task = scope !== undefined ? scoped.get(record.task_id, scope) : row.get(record.task_id);
        if (!task || (taskId !== undefined && task.id !== taskId)) throw bad(404, 'Inbox item not found');
        if (record.status === 'fenced') {
          if (!supersededBy || record.superseded_by === supersededBy) {
            return {
              itemId,
              taskId: task.id,
              status: 'fenced',
              ...(record.offer_revision && { offerRevision: record.offer_revision }),
              ...(record.superseded_by && { supersededBy: record.superseded_by }),
              ...(record.receipt_id && { receiptId: record.receipt_id }),
            };
          }
          throw Object.assign(bad(409, 'This offer has already been superseded'), { code: 'offer_superseded' });
        }
        if (record.status !== 'open') throw bad(409, 'This Inbox item is already resolved');
        const marker = typeof supersededBy === 'string' && supersededBy.length > 0 ? supersededBy : WITHDRAWN_OFFER;
        const receiptId = newId();
        const withdrawnAt = iso(now);
        const actor = typeof actorArg === 'string' && actorArg.trim().length > 0
          ? actorArg.trim()
          : (record.offer_author ?? task.agent);
        const actorKind = actorKindArg === 'human' || actorKindArg === 'agent' ? actorKindArg : 'agent';
        const note = typeof reason === 'string' && reason.trim().length > 0 ? plain(reason, MAX_NOTE) : null;
        db.prepare(`UPDATE task_inbox_items SET status='fenced', superseded_by=?, receipt_id=?, responder_actor=?, responder_kind=?,
          responded_at=? WHERE id=? AND status='open'`)
          .run(marker, receiptId, actor, actorKind, withdrawnAt, itemId);
        db.prepare(`INSERT INTO task_inbox_receipts(receipt_id, item_id, task_id, execution_id, offer_revision, status, choice_id,
          response, actor, actor_kind, approval_digest, created_at) VALUES(?,?,?,?,?, 'fenced', NULL, ?, ?, ?, NULL, ?)`)
          .run(receiptId, itemId, task.id, task.execution_id ?? null, record.offer_revision ?? null, note, actor, actorKind, withdrawnAt);
        db.prepare(`UPDATE task_ledger SET resume_item_id = CASE WHEN resume_item_id=? THEN NULL ELSE resume_item_id END,
          updated_at=? WHERE id=?`).run(itemId, withdrawnAt, task.id);
        publisher.bump(task.owner, [TASKS_TOPIC, INBOX_TOPIC]);
        for (const member of effectiveAudience(record, task.owner)) {
          if (member !== task.owner) publisher.bump(member, INBOX_TOPIC);
        }
        return {
          itemId,
          taskId: task.id,
          status: 'fenced',
          ...(record.offer_revision && { offerRevision: record.offer_revision }),
          supersededBy: marker,
          receiptId,
        };
      });
    },

    // Atomically replace an open offer with a fresh one: a new row, a new item id and a new immutable `offerRevision`, so
    // nothing an earlier offer recorded is ever rewritten. A decision that names the replaced item - with its revision,
    // with a stale one, or with none at all because a free-text client omits it - is refused 409 `offer_superseded`
    // because that row is fenced, not because a digest happened to disagree. The row it replaces keeps every word it had:
    // its status, its decision or withdrawal receipt and its body.
    //
    // What does not move is the **wait**: the item id the parked child's durable signal sleeps on, and every replacement of
    // one wait inherits it as `wait_item_id` (NULL means "this row is the anchor"). The ledger's `resume_item_id` names the
    // *current* offer, which is what a response resolves and what a delivery is receipted against; `src/task-tools.mjs`
    // translates between the two at the one boundary where Pi is signalled.
    //
    // A replacement is not a decision: it neither answers nor declines the Task, never cancels it, and never queues it, so
    // the Task is still waiting for the owner. A withdrawn wait is the one non-open row this may reopen - as a fresh row,
    // leaving the withdrawal and its receipt exactly as they were written.
    supersedeOffer({ scope, taskId, itemId, executionId, submissionId, kind, title, body, choices, audience, author, readImage, key, now = Date.now() }) {
      return transaction(() => {
        if (key) {
          const previous = receipt(key, taskId, 'supersede-offer');
          if (previous) return previous;
        }
        // A replacement is a scoped write: it is the owner's scope or it is no Task at all, never an unscoped row.
        const task = scope === undefined ? undefined : scoped.get(taskId, scope);
        if (!task) throw bad(404, 'Task not found');
        if (TERMINAL.has(task.status)) throw bad(409, 'Task is already terminal');
        if (executionId !== undefined && task.execution_id !== executionId) throw bad(409, 'Execution is no longer current');
        if (submissionId !== undefined) submissionFence(task, submissionId);
        if (task.finish_accepted_at) throw bad(409, 'Finish was accepted; this execution cannot open another Inbox item');
        const prior = item.get(itemId);
        if (!prior || prior.task_id !== task.id) throw bad(404, 'Inbox item not found');
        // A withdrawn offer is the one non-open row a replacement may reopen; any other closed row is a decision or an
        // earlier replacement, and neither is replaced.
        const recovering = prior.status === 'fenced' && prior.superseded_by === WITHDRAWN_OFFER;
        if (prior.status === 'fenced' && !recovering) {
          throw Object.assign(bad(409, 'This offer has already been superseded'), { code: 'offer_superseded' });
        }
        if (prior.status !== 'open' && !recovering) throw Object.assign(bad(409, 'This offer is no longer open'), { code: 'offer_superseded' });
        if (recovering) {
          // One replacement, and only for the exact withdrawn wait of this execution: the Task is still waiting on it,
          // the wait anchor is free (a withdrawal clears `resume_item_id`), nothing newer was offered, and no other open
          // item competes for the one-open-item rule.
          if (task.status !== 'waiting' || task.execution_kind !== 'resume' || task.hold_code) {
            throw Object.assign(bad(409, 'This withdrawn offer no longer owns the Task’s wait'), { code: 'offer_superseded' });
          }
          if (task.resume_item_id !== null && task.resume_item_id !== prior.id) {
            throw Object.assign(bad(409, 'This withdrawn offer no longer owns the Task’s wait'), { code: 'offer_superseded' });
          }
          if (openItem.get(task.id)) throw Object.assign(bad(409, 'This task already has an open Inbox item'), { code: 'offer_superseded' });
          const newest = db.prepare('SELECT id FROM task_inbox_items WHERE task_id=? ORDER BY rowid DESC LIMIT 1').get(task.id);
          if (newest?.id !== prior.id) throw Object.assign(bad(409, 'A newer Inbox item exists for this Task'), { code: 'offer_superseded' });
        }
        if (kind !== 'question' && kind !== 'report') throw bad(400, 'kind must be question or report');
        if (typeof title !== 'string') throw bad(400, 'title must be text');
        const storedTitle = title.toWellFormed().replace(unsafe, '');
        if (storedTitle.trim().length === 0) throw bad(400, 'title must not be empty');
        if (storedTitle.length > MAX_TITLE) throw bad(400, `title must be ${MAX_TITLE} characters or fewer`);
        let normalizedChoices;
        if (choices !== undefined) {
          const check = validateInboxChoices(choices);
          if (!check.ok) throw bad(400, check.error);
          normalizedChoices = check.choices;
        }
        const audCheck = validateOfferAudience(audience, task.owner);
        if (!audCheck.ok) throw bad(400, audCheck.error);
        const normalizedAudience = audCheck.audience;
        const offerAuthor = typeof author === 'string' && author.trim().length > 0 ? author.trim() : task.agent;
        // The wait this offer belongs to: inherited from the offer it replaces, so a chain A -> B -> C is one wait with one
        // anchor (A), and a first offer is its own anchor (NULL).
        const waitItemId = prior.wait_item_id ?? prior.id;
        const newItemId = newId();
        const bodyText = typeof body === 'string' ? body : body?.markdown;
        if (bodyText === undefined) throw bad(400, 'body is required.');
        const preparedBody = normaliseInboxBody(bodyText);
        const bodyImages = [];
        for (const image of preparedBody.images) {
          if (typeof readImage !== 'function') throw bad(400, 'An image in body could not be read from this Task workspace.');
          const read = readImage(image.source);
          const bytes = Buffer.isBuffer(read) ? read : read?.bytes;
          const asset = normalisePreviewAsset({ bytes });
          const storedAsset = insertPreviewAsset({ taskId, asset, now, attachedItemId: newItemId });
          bodyImages.push({ source: image.source, asset: storedAsset.assetId });
        }
        const storedBody = JSON.stringify({
          version: INBOX_BODY_VERSION, markdown: preparedBody.markdown, images: bodyImages,
        });
        if (Buffer.byteLength(storedBody, 'utf8') > MAX_INBOX_BODY_PAYLOAD) {
          throw bad(400, `body is larger than the ${MAX_INBOX_BODY_PAYLOAD}-byte body payload limit once its images are stored.`);
        }
        const bodyDigest = createHash('sha256').update(storedBody, 'utf8').digest('hex');
        const offerRevision = computeOfferRevision({
          taskId,
          itemId: newItemId,
          executionId: task.execution_id ?? executionId ?? null,
          kind,
          title: storedTitle,
          bodyDigest,
          choices: normalizedChoices ?? null,
          audience: normalizedAudience,
          author: offerAuthor,
        });
        const at = iso(now);
        // Only an open offer is fenced by this call. A withdrawn one already holds its immutable receipt: that row is not
        // written again, so the record of the withdrawal survives the replacement.
        if (!recovering) {
          const fenceReceiptId = newId();
          const fenceActor = prior.offer_author ?? task.agent;
          const fenced = db.prepare(`UPDATE task_inbox_items SET status='fenced', superseded_by=?, receipt_id=?, responder_actor=?,
            responder_kind=?, responded_at=? WHERE id=? AND status='open'`)
            .run(newItemId, fenceReceiptId, fenceActor, 'agent', at, prior.id);
          if (fenced.changes !== 1) throw Object.assign(bad(409, 'This offer is no longer open'), { code: 'offer_superseded' });
          db.prepare(`INSERT INTO task_inbox_receipts(receipt_id, item_id, task_id, execution_id, offer_revision, status, choice_id,
            response, actor, actor_kind, approval_digest, created_at) VALUES(?,?,?,?,?, 'fenced', NULL, NULL, ?, 'agent', NULL, ?)`)
            .run(fenceReceiptId, prior.id, task.id, task.execution_id ?? null, prior.offer_revision ?? null, fenceActor, at);
        }
        db.prepare(`INSERT INTO task_inbox_items(id,task_id,kind,title,status,created_at,body,choices_json,offer_revision,offer_author,offer_audience,wait_item_id)
          VALUES(?,?,?,?, 'open', ?,?,?,?,?,?,?)`)
          .run(newItemId, taskId, kind, storedTitle, at, storedBody,
            normalizedChoices ? JSON.stringify(normalizedChoices) : null,
            offerRevision, offerAuthor, JSON.stringify(normalizedAudience), waitItemId);
        db.prepare(`UPDATE task_ledger SET status='waiting', execution_kind='resume', resume_item_id=?, context=NULL, claim_at=NULL,
          claim_expires=NULL, slot_held=0, next_at=0, updated_at=? WHERE id=?`)
          .run(newItemId, at, taskId);
        const text = kind === 'question'
          ? `Task “${task.title}” is waiting for input: ${storedTitle.slice(0, MAX_NOTE)}`
          : `Task “${task.title}” submitted a report for review: ${storedTitle.slice(0, MAX_NOTE)}`;
        addInboxEvent.run(taskId, task.scope, 'inbox', text, at, newItemId);
        publisher.bump(task.owner, [TASKS_TOPIC, INBOX_TOPIC]);
        for (const member of new Set([...effectiveAudience(prior, task.owner), ...normalizedAudience])) {
          if (member !== task.owner) publisher.bump(member, INBOX_TOPIC);
        }
        announceWaiting(task.owner);
        const out = {
          itemId: newItemId,
          status: 'open',
          offerRevision,
          supersededItemId: prior.id,
          ...(recovering && { recoveredFrom: WITHDRAWN_OFFER }),
          ...(normalizedChoices && { choices: normalizedChoices }),
        };
        return key ? remember(key, taskId, 'supersede-offer', out, now) : out;
      });
    },

    // --- steering ----------------------------------------------------------------------------------------------

    // The durable steer queue for one Task. It is the source of truth for a `steer_task` call: the caller records the
    // intent here first, a live delivery or a fresh turn is only how the *text* reaches a model, and a row's state says
    // forever what became of it. Every bound is the ledger's, not the tool's, so a second writer cannot widen one.
    steers: {
      // Queue one steer. Returns the row (or the row a previous identical call wrote), or a refusal the tool maps to one
      // of its reason codes. The insert, the per-Task sequence and the supersede pass are one transaction, so a
      // concurrent pair can neither share a `seq` nor both win a supersede.
      enqueue({ taskId, scope, callerKind, callerTaskId, callerSessionId, text, dedupeKey, priority = 'normal', now = Date.now() }) {
        if (typeof taskId !== 'string' || taskId.length === 0 || typeof text !== 'string' || text.length === 0) {
          throw bad(400, 'A Task and a steer text are required');
        }
        return transaction(() => {
          const task = row.get(taskId);
          // A Task of another scope is not one this caller can name: it answers exactly as a missing one, so a caller
          // cannot learn which Tasks exist outside its own scope.
          if (!task || task.scope !== scope) return { refused: 'not_found' };
          if (TERMINAL.has(task.status)) return { refused: 'terminal' };
          const key = plain(dedupeKey, 128);
          const previous = db.prepare('SELECT * FROM task_steers WHERE task_id=? AND dedupe_key=?').get(taskId, key);
          if (previous) return { duplicate: steerView(previous) };
          const caller = [callerKind, sessionIdentity(callerTaskId) ?? '', sessionIdentity(callerSessionId) ?? ''];
          const recent = db.prepare(`SELECT count(*) AS count FROM task_steers WHERE caller_kind=?
            AND COALESCE(caller_task_id,'')=? AND COALESCE(caller_session_id,'')=? AND created_at>?`)
            .get(caller[0], caller[1], caller[2], iso(now - 60_000));
          if (Number(recent?.count ?? 0) >= MAX_STEERS_PER_MINUTE) return { refused: 'rate_limited' };
          const pending = db.prepare("SELECT count(*) AS count FROM task_steers WHERE task_id=? AND state='pending'").get(taskId);
          if (Number(pending?.count ?? 0) >= MAX_PENDING_STEERS) return { refused: 'queue_full' };
          const seq = Number(db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM task_steers WHERE task_id=?').get(taskId)?.seq ?? 0) + 1;
          // A later steer from the owner replaces what a *parent* asked for while that is still pending: the owner's
          // instruction is the newer one and outranks it. The row is kept and reported, never deleted, so the record still
          // says what the parent asked for and that it did not reach the Task.
          const superseded = callerKind === 'conversation'
            ? db.prepare("SELECT id, seq FROM task_steers WHERE task_id=? AND state='pending' AND caller_kind='task' ORDER BY seq").all(taskId)
            : [];
          const supersede = db.prepare("UPDATE task_steers SET state='superseded', reason=?, reserved_turn=NULL WHERE id=? AND state='pending'");
          for (const row of superseded) supersede.run('A later steer from the owner replaced this one.', row.id);
          const id = newId();
          db.prepare(`INSERT INTO task_steers(id,task_id,caller_kind,caller_task_id,caller_session_id,seq,text,dedupe_key,
            priority,state,created_at) VALUES(?,?,?,?,?,?,?,?,?, 'pending', ?)`)
            .run(id, taskId, callerKind, sessionIdentity(callerTaskId) ?? null, sessionIdentity(callerSessionId) ?? null,
              seq, plain(text, MAX_STEER_TEXT), key, priority, iso(now));
          steerNote(task, `Steering queued from ${callerKind === 'conversation' ? 'the owner' : 'the parent Task'}: ${plain(text, 240)}`, now);
          if (superseded.length > 0) {
            steerNote(task, `${superseded.length} pending steer(s) from the parent Task were superseded by this one.`, now);
          }
          return { steer: steerView(db.prepare('SELECT * FROM task_steers WHERE id=?').get(id)), superseded: superseded.map(entry => entry.id) };
        });
      },

      // What a turn may carry: every pending steer, in the order the model should read them. The owner's steers come first,
      // then a high-priority one, then arrival - the same ranking a single delivery would give them.
      pending(taskId) {
        return db.prepare(`SELECT * FROM task_steers WHERE task_id=? AND state='pending'
          ORDER BY CASE caller_kind WHEN 'conversation' THEN 0 ELSE 1 END, CASE priority WHEN 'high' THEN 0 ELSE 1 END, seq`)
          .all(taskId).map(steerView);
      },

      // Reserve the steers one submission is being composed with, in the same commit that admits it. Reservation is what
      // keeps one row from travelling twice: a live delivery holds the steer's own request id, never this holder, so a row
      // a turn is carrying is out of its reach. Nothing is applied here - the text is not read until Pi holds the
      // submission - and a row another holder already took, or one that left `pending` first, is simply not reserved, so a
      // caller composes its text from what this call actually took rather than from an earlier read.
      //
      // The holder is the exact request id the admission is made under, so a re-drive of the same admission takes its own
      // rows again and a different one takes nothing.
      // ...and a row is takeable when no carrier of this handle is holding it. That is the staleness bound: a reservation
      // belongs to the turn that took it, so a turn that ended without applying its rows - the death between the admitting
      // commit and the claim, a claim that could not be written - leaves them takeable, and the next turn re-reserves them
      // rather than letting them wait for the Task to end. The take is one conditional UPDATE per row, in this transaction,
      // so two carriers racing never both win a row and a row that left `pending` is not reserved at all.
      reserve({ taskId, seqs, holder, now = Date.now() }) {
        if (!Array.isArray(seqs) || seqs.length === 0) return [];
        if (typeof holder !== 'string' || holder.length === 0) return [];
        return transaction(() => {
          const held = [...carried(taskId)].filter(entry => entry !== holder);
          const take = db.prepare(`UPDATE task_steers SET reserved_turn=? WHERE task_id=? AND seq=? AND state='pending'
            ${held.length === 0 ? '' : `AND (reserved_turn IS NULL OR reserved_turn=? OR reserved_turn NOT IN (${held.map(() => '?').join(',')}))`}`);
          const reserved = [];
          for (const seq of seqs) {
            const args = held.length === 0 ? [holder, taskId, seq] : [holder, taskId, seq, holder, ...held];
            if (take.run(...args).changes !== 1) continue;
            reserved.push(steerView(db.prepare('SELECT * FROM task_steers WHERE task_id=? AND seq=?').get(taskId, seq)));
          }
          if (reserved.length > 0) carry(taskId, holder);
          return reserved;
        });
      },

      // A reservation belongs to an admission that actually happened. One that placed nothing gives it back, so the rows
      // are pending again for the next turn instead of waiting for a submission that was never admitted.
      release({ taskId, holder }) {
        if (typeof holder !== 'string' || holder.length === 0) return 0;
        return transaction(() => {
          drop(taskId, holder);
          return db.prepare("UPDATE task_steers SET reserved_turn=NULL WHERE task_id=? AND reserved_turn=? AND state='pending'")
            .run(taskId, holder).changes;
        });
      },

      // Mark exactly the steers a submission actually carried as applied, under that submission's own identity. What it
      // carried is what its holder reserved: one holder is one admission, so the rows reserved under it are exactly the
      // text of that submission and nothing else. A row another path carried, one superseded in between, or one expired by
      // a terminal was never reserved by this holder and is not claimed - `applied` keeps its one meaning, a request was
      // prompted with it, and no row is ever applied twice.
      //
      // A claim ends its carrier either way. What it applied is applied; what it could not write is no longer in this handle's
      // hands, so the next turn may take it instead of the row waiting for the Task to expire. `retain` is the live
      // delivery's answer to exactly that: the input it admitted may already have been read by the run, so a claim it could
      // not write leaves its rows held out of reach rather than risking a second injection of the same text.
      claim({ taskId, turn, holder, retain = false, now = Date.now() }) {
        if (typeof turn !== 'string' || turn.length === 0) return [];
        if (typeof holder !== 'string' || holder.length === 0) return [];
        try {
          const claimed = transaction(() => {
            const task = row.get(taskId);
            if (!task) return [];
            const held = db.prepare(`SELECT id FROM task_steers WHERE task_id=? AND state='pending' AND reserved_turn=?
              ORDER BY seq`).all(taskId, holder);
            const applied = db.prepare(`UPDATE task_steers SET state='applied', applied_at=?, applied_turn=?, reserved_turn=NULL
              WHERE id=? AND state='pending' AND reserved_turn=?`);
            const rows = [];
            for (const entry of held) {
              if (applied.run(iso(now), turn, entry.id, holder).changes !== 1) continue;
              rows.push(steerView(db.prepare('SELECT * FROM task_steers WHERE id=?').get(entry.id)));
            }
            for (const steer of rows) {
              const from = steerSource(steer.callerKind);
              steerNote(task, `Steer applied from ${from}: ${plain(steer.text, 240)}`, now);
              steerEvent(task, 'steer_applied', `Steer applied from ${from}: ${steer.text}`, now);
            }
            return rows;
          });
          drop(taskId, holder);
          return claimed;
        } catch (error) {
          if (!retain) drop(taskId, holder);
          throw error;
        }
      },

      // Every steer of one Task, newest last, for a test or a repair read. The detail projection shows the notes, not this.
      list(taskId, limit = 50) {
        return db.prepare('SELECT * FROM task_steers WHERE task_id=? ORDER BY seq LIMIT ?')
          .all(taskId, Math.min(Math.max(limit, 1), 200)).map(steerView);
      },

      // Expire what a terminal transition left pending. `cancel`, `settle`, `reclaimLost` and `resumeUnavailable` already
      // call the ledger's own `expireSteers`; this is the same write for a caller that reached a terminal row another way.
      expire({ taskId, now = Date.now() }) {
        return transaction(() => {
          const task = row.get(taskId);
          return task ? expireSteers(task, now) : 0;
        });
      },
    },

    // A progress note is a report from one submission, so it is fenced exactly like every other write: an unnamed note is
    // refused, and so is one from the submission an admission is in the middle of replacing. The lease renewal below is the
    // same write's, which is why it cannot be used to keep an admission alive: by the time it runs, the admission this note
    // names is already recorded, never in flight.
    progress({ taskId, executionId, note, key, submissionId, now = Date.now() }) {
      return transaction(() => {
        const previous = receipt(key, taskId, 'progress');
        if (previous) return previous;
        const task = fenced(taskId, executionId);
        submissionFence(task, submissionId);
        if (task.finish_accepted_at) throw bad(409, 'Finish was accepted; this execution can no longer report progress');
        db.prepare('INSERT INTO task_progress(task_id,execution_id,note,created_at) VALUES(?,?,?,?)')
          .run(taskId, executionId, plain(note, MAX_NOTE), iso(now));
        // A report from the execution itself is a liveness signal, so it renews the lease. The tick is the other renewal
        // site and the only one that runs when the child says nothing.
        db.prepare('UPDATE task_ledger SET claim_expires=?, updated_at=? WHERE id=? AND status=\'running\'')
          .run(now + CLAIM_LEASE_MS, iso(now), taskId);
        // A progress note is part of the Task's detail; the lease renewal above is not. The owner does see the note, so
        // this is a visible change.
        publisher.bump(task.owner, TASKS_TOPIC);
        return remember(key, taskId, 'progress', { ok: true }, now);
      });
    },

    // The child's explicit finish, recorded before it reports the outcome. Replaying the same finish returns the same
    // receipt; a finish from an older or stale execution is refused. Acceptance does not settle the Task: the child's final
    // turn still has to end, and only `settle` records the terminal outcome.
    acceptFinish({ taskId, executionId, summary, evidence, verdict, key, submissionId, now = Date.now() }) {
      return transaction(() => {
        const previous = receipt(key, taskId, 'finish');
        if (previous) return previous;
        const task = fenced(taskId, executionId, { allowQueued: true });
        if (task.status !== 'running') throw bad(409, 'Execution is not running');
        // Acceptance is the durable terminal boundary, so it belongs to exactly one submission: a finish from a submission a
        // retirement withdrew must not mark the continuation complete (§11 D1).
        submissionFence(task, submissionId);
        // Acceptance is the durable terminal boundary. A repeated finish from the same execution is a replay even with a
        // different operation key, so a lost acknowledgement is recoverable from authoritative state.
        if (task.finish_accepted_at) {
          return { accepted: true, replay: true, summary: task.finish_summary ?? null,
            ...(task.review_verdict && { verdict: reviewVerdict(task.review_verdict) }),
            ...(task.handoff_evidence && { evidence: JSON.parse(task.handoff_evidence) }) };
        }
        // A Task is not finished while work it started is still running: the parent's summary would otherwise describe an
        // outcome its children have not reached. Children are read through the session the parent is bound to, so a legacy
        // Task (never bound) has none and is unaffected.
        const parentSession = sessionIdentity(task.task_session_id);
        const pendingChildren = parentSession === undefined ? 0 : Number(unfinishedChildren.get(task.scope, parentSession)?.count ?? 0);
        if (pendingChildren > 0) {
          // The one refusal a caller can act on is named as such: it is not a stale fence, and the caller's other legal move
          // is the yield. `children_pending` is what the finish tool reports instead of its generic reconciliation message.
          throw Object.assign(
            bad(409, `This Task still has ${pendingChildren} unfinished child Task${pendingChildren === 1 ? '' : 's'}`),
            { code: 'children_pending', children: pendingChildren },
          );
        }
        // A pull request is mandatory evidence for this Task, whatever the rollout mode says about finish enforcement.
        if (task.requires_pr === 1) {
          const commit = evidence?.commit;
          if (commit === undefined) throw bad(409, 'A pull request and its Task commit are required for this Task');
          try {
            const repository = task.blueprint_snapshot ? JSON.parse(task.blueprint_snapshot)?.repository : undefined;
            validatePullRequestEvidence({
              url: evidence?.pullRequest?.url, commit: evidence?.pullRequest?.commit, expectedCommit: commit,
              destination: githubRepository(repository?.remote),
            });
          } catch (error) {
            throw bad(409, error.message);
          }
        }
        // The reviewer's verdict, when this Task is a review: recorded from the finish's own evidence, from the closed set
        // above, and `unstated` when none was stated. A review that finished before this column existed is not retro-
        // reviewed and not refused: it simply reads `unstated`, which is why the value is a fallback rather than a gate.
        // Only a row that carries a review binding has a verdict at all - a Task that is not a review leaves the column
        // NULL whatever its finish said.
        const reviewed = pinnedSnapshot(task.review_snapshot) !== undefined;
        const recordedVerdict = reviewed ? (verdictIn(verdict) ?? REVIEW_VERDICT_UNSTATED) : null;
        db.prepare(`UPDATE task_ledger SET finish_accepted_at=?, finish_summary=?, handoff_evidence=?, review_verdict=COALESCE(?, review_verdict),
          blocked_reason=NULL, next_at=0, execution_kind='start', resume_item_id=NULL, updated_at=? WHERE id=?`)
          .run(iso(now), plain(summary, MAX_SUMMARY), evidence === undefined ? null : JSON.stringify(evidence), recordedVerdict, iso(now), taskId);
        // The accepted finish is a visible boundary of the Task's own state (a replay returned above, and bumps nothing).
        publisher.bump(task.owner, TASKS_TOPIC);
        return remember(key, taskId, 'finish',
          { accepted: true, ...(recordedVerdict && { verdict: recordedVerdict }), ...(evidence && { evidence }) }, now);
      });
    },

    settle({ taskId, executionId, outcome, summary, deliveredItems = [], key, submissionId, now = Date.now(), failureCode, cooldown, probe }) {
      return transaction(() => settleIn({ taskId, executionId, outcome, summary, deliveredItems, key, submissionId, now, failureCode, cooldown, probe }));
    },

    // Durable hold (#96): pause an execution after its bounded recovery ladder exhausts without cancelling it,
    // failing it, or holding a #99 execution slot. Only an explicit `releaseHold` or `cancel` leaves this state.
    hold({ taskId, executionId, submissionId, code, reason, failureClass, attempts = 1, key, now = Date.now() } = {}) {
      return transaction(() => {
        if (key) {
          const previous = receipt(key, taskId, 'hold');
          if (previous) return previous;
        }
        const task = fenced(taskId, executionId);
        submissionFence(task, submissionId);
        if (task.finish_accepted_at) throw bad(409, 'Finish was accepted; this execution cannot be held');
        if (typeof code !== 'string' || !VALID_HOLD_CODES.has(code)) {
          throw bad(400, 'Invalid hold code');
        }
        const failureCode = failureCodeIn(failureClass ?? 'unknown');
        const count = Number.isSafeInteger(attempts) && attempts >= 0 ? attempts : 0;
        const holdReason = plain(reason ?? 'Task held after bounded recovery attempts.', MAX_NOTE);
        const holdAt = iso(now);
        journalBoardStop(task, code);
        db.prepare(`UPDATE task_ledger SET status='waiting', hold_code=?, hold_reason=?, hold_at=?, hold_failure_class=?,
          hold_attempts=?, execution_kind='start', resume_item_id=NULL, context=NULL,
          admitted_submission_id=NULL, admission_withdrawn=1, admission_pending=0, slot_held=0,
          claim_at=NULL, claim_expires=NULL, next_at=0, blocked_reason=NULL, updated_at=? WHERE id=?`)
          .run(code, holdReason, holdAt, failureCode, count, holdAt, taskId);
        addEvent.run(taskId, task.scope, 'blocked', `Task “${task.title}” is held (${code}): ${holdReason}`, holdAt);
        db.prepare('INSERT INTO task_progress(task_id,execution_id,note,created_at) VALUES(?,?,?,?)')
          .run(taskId, executionId, plain(`Held (${code}): ${holdReason}`, MAX_NOTE), holdAt);
        publisher.bump(task.owner, TASKS_TOPIC);
        if (task.slot_held === 1) announceWaiting(task.owner);
        const result = { status: 'waiting', hold: holdView(row.get(taskId)) };
        return key ? remember(key, taskId, 'hold', result, now) : result;
      });
    },

    // Explicit owner recovery action: move a held Task back to `queued` with `slot_held=0` so re-admission obeys #99
    // capacity limits, increment `hold_epoch` so the runtime resets its bounded recovery counters for the next attempt,
    // and preserve execution identity, bound conversation, durable history, and receipts.
    releaseHold({ taskId, scope, holdEpoch, now = Date.now() } = {}) {
      if (typeof taskId !== 'string' || taskId.length === 0 || typeof scope !== 'string' || scope.length === 0) {
        throw bad(400, 'A Task and its scope are required');
      }
      return transaction(() => {
        const task = scoped.get(taskId, scope);
        if (!task) throw bad(404, 'Task not found');
        if (task.status !== 'waiting' || !task.hold_code) {
          throw Object.assign(bad(409, 'This Task is not currently held'), { code: 'not_held' });
        }
        // Compare the generation the owner actually saw, not a fresh read by the relay.
        if (!Number.isSafeInteger(holdEpoch) || holdEpoch < 0 || holdEpoch !== task.hold_epoch) {
          throw Object.assign(bad(409, 'Review the current hold before releasing'), { code: 'stale_hold' });
        }
        const releasedAt = iso(now);
        db.prepare(`UPDATE board_hold SET released_at=? WHERE task_id=? AND execution_id=?
          AND code=? AND hold_epoch=? AND released_at IS NULL`)
          .run(releasedAt, taskId, task.execution_id, task.hold_code, task.hold_epoch);
        db.prepare(`UPDATE task_ledger SET status='queued', hold_code=NULL, hold_reason=NULL, hold_at=NULL,
          hold_failure_class=NULL, hold_attempts=NULL, hold_epoch=COALESCE(hold_epoch, 0) + 1,
          execution_kind='start', resume_item_id=NULL, context=NULL,
          admitted_submission_id=NULL, admission_withdrawn=1, admission_pending=0, slot_held=0,
          claim_at=NULL, claim_expires=NULL, next_at=0, not_before=0, blocked_reason=NULL, updated_at=? WHERE id=?`)
          .run(releasedAt, taskId);
        db.prepare('INSERT INTO task_progress(task_id,execution_id,note,created_at) VALUES(?,?,?,?)')
          .run(taskId, sessionIdentity(task.execution_id) ?? '', 'Hold released by owner; Task queued to resume.', releasedAt);
        addEvent.run(taskId, task.scope, 'response', `Task “${task.title}” hold was released and is queued to resume.`, releasedAt);
        publisher.bump(task.owner, TASKS_TOPIC);
        announceWaiting(task.owner);
        const updated = row.get(taskId);
        return { task: taskView(updated, now), holdEpoch: Number(updated.hold_epoch ?? 0) };
      });
    },

    // A response is the one authoritative transition from waiting to eligible. It closes the item, queues the SAME Task
    // for a resume of the SAME child execution, and records the notice + append-only receipt in one SQLite transaction. It
    // never inserts a chat turn. An identical retry returns the recorded receipt; a conflicting one is refused.
    respond(scope, itemId, answer, now = Date.now(), opts) {
      if (typeof now === 'object' && now !== null && opts === undefined) {
        opts = now;
        now = Date.now();
      }
      return transaction(() => {
        const record = item.get(itemId);
        if (!record) throw bad(404, 'Inbox item not found');
        const task = row.get(record.task_id);
        if (!task) throw bad(404, 'Inbox item not found');

        const hasOpts = opts !== undefined;
        const choices = parseJsonArray(record.choices_json);
        const hasChoices = Boolean(choices);
        const actor = opts?.actor ?? task.owner;
        const actorKind = opts?.actorKind ?? 'human';
        if (actorKind !== 'human' && actorKind !== 'agent') throw bad(400, 'Invalid responder kind');
        if (typeof actor !== 'string' || actor.trim().length === 0) {
          throw Object.assign(bad(403, 'Unauthorized responder'), { code: 'unauthorized_actor' });
        }
        // NEVER allow agent or Blueprint self-approval — a different Blueprint is not an independent approver.
        if (actorKind === 'agent') {
          throw Object.assign(bad(403, 'An agent or Blueprint cannot approve an offer; human approval is required'), {
            code: 'self_approval_forbidden',
          });
        }
        if (opts?.activeOwners !== undefined) {
          const active = opts.activeOwners instanceof Set ? opts.activeOwners : new Set(opts.activeOwners);
          if (!active.has(actor)) {
            throw Object.assign(bad(403, 'Responder membership has been revoked'), { code: 'membership_revoked' });
          }
        }
        if (!assertItemAudienceAccess({
          scope,
          itemRow: record,
          taskScope: task.scope,
          taskOwner: task.owner,
          viewer: actor,
          activeOwners: opts?.activeOwners,
        })) {
          throw bad(404, 'Inbox item not found');
        }
        const audience = effectiveAudience(record, task.owner);

        const requestedChoiceId = opts?.choiceId;
        if (opts?.decline === true && requestedChoiceId !== undefined) {
          throw bad(400, 'Cannot combine decline with choiceId');
        }
        const status = opts?.decline === true
          ? 'declined'
          : requestedChoiceId !== undefined
            ? 'answered'
            : answer === null
              ? 'declined'
              : 'answered';

        if (record.status === 'fenced' || record.superseded_by !== null) {
          throw Object.assign(bad(409, 'This offer has been superseded or withdrawn'), { code: 'offer_superseded' });
        }
        if (hasChoices && record.offer_revision !== null) {
          if (opts?.offerRevision !== record.offer_revision) {
            throw Object.assign(bad(409, 'Offer revision mismatch'), { code: 'offer_revision_mismatch' });
          }
        } else if (opts?.offerRevision !== undefined && record.offer_revision !== opts.offerRevision) {
          throw Object.assign(bad(409, 'Offer revision mismatch'), { code: 'offer_revision_mismatch' });
        }

        let chosenChoice;
        let response;
        if (status === 'declined') {
          if (requestedChoiceId !== undefined) throw bad(400, 'Cannot combine decline with choiceId');
          response = null;
        } else if (hasChoices) {
          if (typeof requestedChoiceId !== 'string' || requestedChoiceId.length === 0) {
            throw bad(400, 'A valid choiceId is required for this item');
          }
          chosenChoice = choices.find(entry => entry.id === requestedChoiceId);
          if (!chosenChoice) throw bad(400, 'Unknown choiceId for this offer');
          response = answer === undefined || answer === null || String(answer).trim().length === 0
            ? null
            : plain(answer, MAX_INPUT);
        } else {
          if (requestedChoiceId !== undefined) throw bad(400, 'Choices are not offered on this item');
          if (typeof answer !== 'string' || answer.trim().length === 0) {
            throw bad(400, 'A non-empty answer is required');
          }
          response = plain(answer, MAX_INPUT);
        }

        const receiptFor = (receiptId, respondedAt) => (hasChoices || hasOpts
          ? {
            itemId,
            taskId: task.id,
            status,
            taskStatus: 'queued',
            receiptId,
            ...(record.offer_revision && { offerRevision: record.offer_revision }),
            ...(requestedChoiceId !== undefined && { choiceId: requestedChoiceId }),
            actor,
            actorKind,
            respondedAt,
          }
          : { itemId, taskId: task.id, status, taskStatus: 'queued' });

        if (record.status !== 'open') {
          const recordedActor = record.responder_actor ?? task.owner;
          const recordedKind = record.responder_kind ?? 'human';
          const recordedChoice = record.choice_id ?? undefined;
          if (
            record.status === status &&
            record.response === response &&
            recordedChoice === requestedChoiceId &&
            recordedActor === actor &&
            recordedKind === actorKind
          ) {
            return receiptFor(record.receipt_id, record.responded_at);
          }
          throw bad(409, 'This Inbox item is already resolved');
        }
        if (task.finish_accepted_at) throw bad(409, 'Finish was accepted; this Inbox item can no longer advance the Task');
        if (task.status !== 'waiting' || task.hold_code || task.resume_item_id !== itemId) throw bad(409, 'This Inbox item is not open for response');
        // The fan-out cap is a rule about how many of a parent's children are *active*, and an answer queues a child that
        // was parked, so this is the same increase a create would be - checked here, inside the transaction that would
        // make it, before the item is closed. A parent that has ended is not fanning out any more (its children are its
        // orphans, which `orphans()` reports), so its room is no longer limited. When the cap is full the item stays open
        // and nothing moves: the answer is not lost, and sending it again once a child has finished is the retry.
        const parentSession = sessionIdentity(task.parent_session_id);
        const parent = parentSession === undefined ? undefined : taskBySession.get(parentSession);
        if (parent && !TERMINAL.has(parent.status)) {
          const active = Number(activeChildren.get(parent.scope, parentSession)?.count ?? 0);
          if (active >= maxActiveChildren) {
            throw Object.assign(
              bad(409, `This Task’s parent already has ${active} child Task${active === 1 ? '' : 's'} queued or running, and the fan-out limit is ${maxActiveChildren}. The answer was not saved: send it again once one of them has finished.`),
              { code: 'fan_out_cap', active, limit: maxActiveChildren },
            );
          }
        }
        const receiptId = newId();
        const respondedAt = iso(now);
        const approvalDigest = typeof opts?.approvalDigest === 'string' && opts.approvalDigest.length > 0
          ? opts.approvalDigest : null;
        const changed = db.prepare(`UPDATE task_inbox_items SET status=?, response=?, choice_id=?, responder_actor=?,
          responder_kind=?, receipt_id=?, responded_at=? WHERE id=? AND status='open'`)
          .run(status, response, requestedChoiceId ?? null, actor, actorKind, receiptId, respondedAt, itemId);
        if (changed.changes !== 1) throw bad(409, 'This Inbox item is already resolved');
        db.prepare(`INSERT INTO task_inbox_receipts(receipt_id, item_id, task_id, execution_id, offer_revision, status, choice_id,
          response, actor, actor_kind, approval_digest, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(receiptId, itemId, task.id, task.execution_id ?? null, record.offer_revision ?? null, status,
            requestedChoiceId ?? null, response, actor, actorKind, approvalDigest, respondedAt);
        db.prepare(`UPDATE board_hold SET receipt_id=? WHERE task_id=? AND execution_id=?
          AND item_id=? AND revision=? AND receipt_id IS NULL`)
          .run(receiptId, task.id, task.execution_id, itemId, record.offer_revision);
        let context;
        if (status === 'declined') {
          context = `The owner declined the ${record.kind} “${record.title}”. Continue without that input, or finish and explain what is blocked.`;
        } else if (chosenChoice) {
          context = response === null
            ? `The owner selected choice "${chosenChoice.label}" (${chosenChoice.id}) for the ${record.kind} “${record.title}”.`
            : `The owner selected choice "${chosenChoice.label}" (${chosenChoice.id}) for the ${record.kind} “${record.title}”:\n${response}`;
        } else {
          context = `The owner answered the ${record.kind} “${record.title}”:\n${response}`;
        }
        db.prepare(`UPDATE task_ledger SET status='queued', execution_kind='resume', resume_item_id=?, context=?, next_at=0,
          slot_held=0, updated_at=? WHERE id=?`).run(itemId, plain(context, MAX_CONTEXT), respondedAt, task.id);
        addEvent.run(task.id, task.scope, 'response',
          `Task “${task.title}” received your ${status === 'declined' ? 'decline' : 'answer'} and is queued to resume.`, respondedAt);
        // The item closed (Inbox) and the Task is queued to resume on the same execution (Tasks). Both are visible, and a
        // conflicting or repeated response returned above without reaching this line.
        publisher.bump(task.owner, [TASKS_TOPIC, INBOX_TOPIC]);
        for (const member of audience) {
          if (member !== task.owner) publisher.bump(member, INBOX_TOPIC);
        }
        return receiptFor(receiptId, respondedAt);
      });
    },

    // The worker definitively reports that this execution can no longer receive the response (it was lost, wiped, or
    // already ended). No replacement child is launched for Inbox input: the Task ends failed with a clear reason and the
    // owner's response stays recorded on the item.
    resumeUnavailable({ taskId, executionId, itemId, reason, now = Date.now(), failureCode = FAILURE_CODES.executionLost }) {
      return transaction(() => {
        const task = row.get(taskId);
        if (!task || task.execution_id !== executionId || TERMINAL.has(task.status)) return false;
        const record = item.get(itemId);
        expireSteers(task, now);
        db.prepare(`UPDATE task_ledger SET status='failed', outcome=NULL, failure=?, failure_code=?, execution_kind='start', resume_item_id=NULL,
          hold_code=NULL, hold_reason=NULL, hold_at=NULL, hold_failure_class=NULL, hold_attempts=NULL,
          context=NULL, admission_pending=0, slot_held=0, claim_at=NULL, claim_expires=NULL, next_at=0, blocked_reason=NULL, updated_at=? WHERE id=?`)
          .run(plain(reason, MAX_NOTE), failureCodeIn(failureCode), iso(now), taskId);
        addEvent.run(taskId, task.scope, 'outcome',
          `Task “${task.title}” failed: its execution is no longer available.` +
          (record && record.response !== null ? ' Your response is saved in the Task.' : ''), iso(now));
        writeRollup(task, 'failed');
        reconcilePlanForTaskInTransaction(taskId, now);
        publisher.bump(task.owner, TASKS_TOPIC);
        announceWaiting(task.owner);
        return true;
      });
    },

    // Cancellation is a ledger decision, taken first by design (design §4 T6): the tombstone commits, and only then is the
    // durable conversation aborted. `abort_pending` is the debt it leaves behind, and it names the submission that has to
    // be stopped. A repeated cancellation is harmless and returns the same tombstone.
    cancel(scope, id, now = Date.now()) {
      return transaction(() => {
        const task = scoped.get(id, scope);
        if (!task) throw bad(404, 'Task not found');
        if (TERMINAL.has(task.status)) {
          if (task.status === 'cancelled') {
            return { task: taskView(task, now), executionId: task.execution_id ?? null, abortPending: task.abort_pending === 1 };
          }
          throw bad(409, 'Task is already terminal');
        }
        // A Task that never had an execution has nothing to abort, so it owes no debt. (The legacy `stop_pending` column is
        // not written again: `abort_pending` is the one fact this cancels, and nothing reads the other.) The claim lease
        // goes with the claim the cancellation ended: nothing may reclaim a row the owner has already stopped.
        const tombstone = cancelRow(task, now);
        addEvent.run(id, task.scope, 'outcome', `Task “${task.title}” was cancelled.`, iso(now));
        // The descendants commit with the parent's tombstone, so a child can never be started by a claim that reads a row
        // its parent has already stopped in the same file. The roll-up is written first, still inside this transaction, so
        // it records what the parent had delivered *before* the cascade runs rather than a row of cancellations it caused.
        writeRollup(task, 'cancelled');
        const descendants = cancelDescendants(task, now);
        reconcilePlanForTaskInTransaction(id, now);
        for (const childId of descendants.cancelled) {
          reconcilePlanForTaskInTransaction(childId, now);
        }
        // The tombstone is the visible terminal state of this Task and of every descendant it stopped; an Inbox item that
        // closed with a tombstone is the Inbox's own change. Both topics move in this commit or the card outlives its badge.
        publisher.bump(task.owner,
          tombstone.closedItem || descendants.closedItem ? [TASKS_TOPIC, INBOX_TOPIC] : TASKS_TOPIC);
        for (const member of new Set([...tombstone.closedAudience, ...descendants.closedAudience])) {
          if (member !== task.owner) publisher.bump(member, INBOX_TOPIC);
        }
        return {
          task: taskView(row.get(id), now), executionId: task.execution_id ?? null, abortPending: tombstone.owed === 1,
          ...(descendants.cancelled.length > 0 && { descendants: descendants.cancelled }),
        };
      });
    },

    // A cancelled Task whose abort is still owed. It is due for as long as the debt is recorded - there is no attempt
    // counter to exhaust, and no give-up that leaves the row silently looking stopped (design §11 D4).
    dueAbort(now, limit = 4) {
      return db.prepare(`SELECT * FROM task_ledger WHERE status='cancelled' AND abort_pending=1 AND next_at<=?
        ORDER BY rowid LIMIT ?`).all(now, Math.min(Math.max(limit, 1), 16));
    },

    // The debt is discharged by a reason, not by an exhausted ladder. `aborted`/`settled` are Pi's answers; `not_found` and
    // `no_execution` are the definitive ones that can never be met again; anything else stays owed and is retried with a
    // local backoff. A definitive not-found is only ever recorded from Pi's own answer, never inferred from a caught error.
    dischargeAbort({ taskId, reason, now = Date.now() }) {
      return transaction(() => {
        // Confirming the stop is also what returns a slot the cancellation kept for an execution that might still have been
        // live: before this write, nobody could say; after it, the execution is stopped and the room is free.
        const changed = db.prepare(`UPDATE task_ledger SET abort_pending=0, stop_confirmed_at=?, abort_reason=?, slot_held=0,
          updated_at=? WHERE id=? AND status='cancelled' AND abort_pending=1`)
          .run(iso(now), plain(reason, MAX_NOTE), iso(now), taskId);
        // Nothing was owed (a replay, or a row somebody else's discharge already confirmed): no write, no announcement.
        if (changed.changes !== 1) return false;
        // The detail the owner reads carries `abortPending` and `stopConfirmedAt`, so confirming the stop is a visible change
        // of that detail even though the Task's status does not move. The slot it returns is news to every waiting reader.
        const task = row.get(taskId);
        if (task) {
          publisher.bump(task.owner, TASKS_TOPIC);
          announceWaiting(task.owner);
        }
        return true;
      });
    },

    // An abort that could not be completed yet stays owed; the retry is behind a local backoff so a dead conversation is
    // not re-aborted in a hot loop.
    retryAbort({ taskId, now = Date.now() }) {
      return transaction(() => {
        const task = row.get(taskId);
        if (!task || task.status !== 'cancelled' || task.abort_pending !== 1) return false;
        // A retry of one debt, never of the execution: the restart count belongs to the submission fence, so the abort's
        // own backoff is counted apart from it.
        const attempts = (task.abort_attempts ?? 0) + 1;
        db.prepare('UPDATE task_ledger SET abort_attempts=?, next_at=?, updated_at=? WHERE id=?').run(attempts, now + delay(attempts), iso(now), taskId);
        return true;
      });
    },

    // Notices are the durable projection of Task events into the originating conversation. Undelivered ones ride along
    // with the next orchestrator turn; all recent ones stay visible in the chat as recorded events. The selection is the
    // model's, so it applies the partition (a root's terminal outcome travels by the Conversation steer, a descendant's
    // housekeeping is not the model's business) *before* the `LIMIT`: a filtered row can never consume a slot and starve an
    // older notice that genuinely belongs in the prompt.
    pendingNotices(scope, limitOrOpts = MAX_NOTICES, maybeOpts) {
      const opts = typeof limitOrOpts === 'object' && limitOrOpts !== null ? limitOrOpts : maybeOpts;
      const limit = typeof limitOrOpts === 'number' ? limitOrOpts : (opts?.limit ?? MAX_NOTICES);
      const viewer = opts?.viewer;
      if (viewer !== undefined) assertActiveMember(viewer, opts?.activeOwners);
      return db.prepare(`SELECT e.seq, e.task_id, e.kind, e.text, e.created_at, e.item_id,
        i.id AS matched_item_id, i.offer_audience, t.scope AS task_scope, t.owner AS task_owner
        FROM task_events e
        LEFT JOIN task_ledger t ON t.id = e.task_id
        LEFT JOIN task_inbox_items i ON i.id = e.item_id
        WHERE e.scope=? AND e.delivered_at IS NULL AND ${selectableNotice('e', 't')}
        ORDER BY e.seq`).all(scope)
        .filter(event => isNoticeVisibleToViewer(event, scope, viewer))
        .slice(0, limit)
        .map(event => ({
          seq: event.seq, task_id: event.task_id, kind: event.kind, text: event.text, created_at: event.created_at,
        }));
    },

    // The owner's own read - the Conversation's recorded notices. It keeps a root's terminal outcome (that is the notice
    // the chat already shows) and a descendant's Inbox question/report (the owner has to answer or review it), and hides
    // only the descendant's terminal/blocked/response housekeeping. The bound applies after the filter, so the newest
    // `limit` rows the owner can actually read are the ones returned.
    notices(scope, limitOrOpts = 20, maybeOpts) {
      const opts = typeof limitOrOpts === 'object' && limitOrOpts !== null ? limitOrOpts : maybeOpts;
      const limit = typeof limitOrOpts === 'number' ? limitOrOpts : (opts?.limit ?? 20);
      const viewer = opts?.viewer;
      if (viewer !== undefined) assertActiveMember(viewer, opts?.activeOwners);
      return db.prepare(`SELECT e.seq, e.task_id, e.kind, e.text, e.created_at, e.delivered_at, e.item_id,
        i.id AS matched_item_id, i.offer_audience, t.scope AS task_scope, t.owner AS task_owner
        FROM task_events e
        LEFT JOIN task_ledger t ON t.id = e.task_id
        LEFT JOIN task_inbox_items i ON i.id = e.item_id
        WHERE e.scope=? AND ${ownerNotice('e', 't')}
        ORDER BY e.seq DESC`).all(scope)
        .filter(event => isNoticeVisibleToViewer(event, scope, viewer))
        .slice(0, limit)
        .reverse()
        .map(event => ({
          taskId: event.task_id, kind: event.kind, text: event.text, createdAt: event.created_at,
        }));
    },

    // What one turn may carry, claimed in the same transaction that selects it (design §6). Selection alone was not enough:
    // two admissions of the same conversation could both read the same undelivered rows before either committed, and the
    // same sequence then reached two turns. The claim is the durable receipt that serialises them - a sequence one turn has
    // claimed is not offered to another - and it survives the gap between Pi admitting the turn and the turn row committing,
    // which is exactly where a stamp has nowhere to land yet.
    //
    // A claim is only sound for a turn Pi does not hold yet (`beforeAdmission`): that is the turn the prompt is being built
    // for, so the notices it selects are the notices that admission carries. A retry of a turn Pi already holds was never
    // prompted with anything this call selects, so it claims nothing - otherwise the claim it made here would outlive the
    // attempt and be read later as "the notices that turn carried", which the turn never carried.
    //
    // A turn's claim is frozen once it exists: the retry of that turn re-offers the set the first attempt selected (those are
    // the notices the turn Pi holds was prompted with) and never a notice that arrived afterwards, which belongs to the next
    // turn and was never in that prompt. Only a claim made before that admission is ever honoured (`noticeClaimsFor`,
    // `noticeClaims`), so an older turn's retry can never pick up a claim a later attempt made. That frozen set is returned
    // as it was recorded - the notice partition below is a rule about *new* selection, so a claim made before it existed is
    // still the receipt of what that prompt actually carried.
    claimNotices(scope, { turn, piTurn = null, beforeAdmission = false, limit = MAX_NOTICES, now = Date.now(), viewer, activeOwners } = {}) {
      if (typeof turn !== 'string' || turn.length === 0 || turn.length > 128) throw bad(400, 'A turn is required to claim notices');
      if (viewer !== undefined) assertActiveMember(viewer, activeOwners);
      // Pi already holds this turn: it carried what its own admission attached, so nothing selected now was ever in it.
      if (beforeAdmission !== true) return [];
      if (piTurn !== null && (typeof piTurn !== 'string' || piTurn.length === 0 || piTurn.length > 128)) {
        throw bad(400, 'Invalid Pi turn for notice claim');
      }
      const boundedLimit = Math.min(Math.max(limit, 1), MAX_NOTICES);
      return transaction(() => {
        const claimed = db.prepare(`SELECT e.seq, e.task_id, e.kind, e.text, e.created_at, e.item_id,
          i.id AS matched_item_id, i.offer_audience, t.scope AS task_scope, t.owner AS task_owner
          FROM task_notice_claims c
          JOIN task_events e ON e.seq = c.seq
          LEFT JOIN task_ledger t ON t.id = e.task_id
          LEFT JOIN task_inbox_items i ON i.id = e.item_id
          WHERE c.turn = ? AND (c.pi_turn IS NULL OR c.pi_turn = ?) AND c.before_admission = 1
            AND e.scope = ? AND e.delivered_at IS NULL ORDER BY e.seq`)
          .all(turn, piTurn, scope);
        if (claimed.length > 0) {
          return claimed
            .filter(event => isNoticeVisibleToViewer(event, scope, viewer))
            .slice(0, boundedLimit)
            .map(event => ({
              seq: event.seq, task_id: event.task_id, kind: event.kind, text: event.text, created_at: event.created_at,
            }));
        }
        const claim = db.prepare('INSERT OR IGNORE INTO task_notice_claims(seq, turn, created_at, before_admission, pi_turn) VALUES(?,?,?,1,?)');
        const offered = db.prepare(`SELECT e.seq, e.task_id, e.kind, e.text, e.created_at, e.item_id,
          i.id AS matched_item_id, i.offer_audience, t.scope AS task_scope, t.owner AS task_owner
          FROM task_events e
          LEFT JOIN task_ledger t ON t.id = e.task_id
          LEFT JOIN task_inbox_items i ON i.id = e.item_id
          WHERE e.scope=? AND e.delivered_at IS NULL AND ${selectableNotice('e', 't')}
            AND e.seq NOT IN (SELECT seq FROM task_notice_claims)
          ORDER BY e.seq`).all(scope)
          .filter(event => isNoticeVisibleToViewer(event, scope, viewer))
          .slice(0, boundedLimit);
        for (const event of offered) claim.run(event.seq, turn, iso(now), piTurn);
        return offered.map(event => ({
          seq: event.seq, task_id: event.task_id, kind: event.kind, text: event.text, created_at: event.created_at,
        }));
      });
    },

    // The sequences one turn has claimed: what a retry may stamp for it, and what a repair reads back. Only a claim made
    // before that turn was admitted names notices the turn carried; a claim made later belongs to no turn's prompt.
    noticeClaimsFor(turn, { legacyOnly = false } = {}) {
      return db.prepare(`SELECT seq FROM task_notice_claims WHERE turn=? AND before_admission=1
        AND (? = 0 OR pi_turn IS NULL) ORDER BY seq`).all(turn, Number(legacyOnly)).map(row => row.seq);
    },

    unclassifiedNoticeTurns() {
      const { id, join } = noticeClaimTurnLookup();
      return db.prepare(`SELECT DISTINCT c.turn, ${id} AS admission_turn FROM task_notice_claims c ${join}
        WHERE c.before_admission=-1 ORDER BY c.turn LIMIT 512`).all();
    },

    classifyNoticeTurn(turn, held) {
      db.prepare('UPDATE task_notice_claims SET before_admission=? WHERE turn=? AND before_admission=-1')
        .run(held ? 1 : 0, turn);
    },

    // Claims with no notice authority row: resolve Pi's ID again so repair can resume after a crash during classification.
    noticeClaims(after = null) {
      const { id, join } = noticeClaimTurnLookup();
      const authority = hasTable.get('turn_notices');
      return db.prepare(`SELECT c.seq, c.turn, c.created_at, c.before_admission, c.pi_turn, ${id} AS admission_turn
        FROM task_notice_claims c ${join} WHERE (? IS NULL OR c.seq > ?)
        ${authority ? 'AND NOT EXISTS (SELECT 1 FROM turn_notices n WHERE n.seq = c.seq)' : ''}
        ORDER BY c.seq LIMIT 512`).all(after, after);
    },

    // A claim a turn can no longer honour (it was never admitted and the retry never came) is released, so the notice is
    // offered again instead of being stranded. The caller decides that; this only records the decision.
    releaseNotices({ seqs, turn }) {
      if (!Array.isArray(seqs) || seqs.length === 0) return 0;
      const drop = db.prepare('DELETE FROM task_notice_claims WHERE seq=? AND turn=?');
      return transaction(() => seqs.reduce((count, seq) => count + drop.run(seq, turn).changes, 0));
    },

    // The delivery stamp, keyed by the admission that carried the notice. `turn_notices` is the authority - it is written
    // in the same transaction as the turn row - and this table is its projection, repaired from that authority at startup
    // (design §6, §11 D8). Only an undelivered row is stamped, so a replay stamps nothing twice, and the claim that
    // reserved the sequence for this turn is released with it.
    stampNotices({ seqs, submissionId, turnId, turn, now = Date.now() }) {
      if (!Array.isArray(seqs) || seqs.length === 0) return 0;
      // Pi's identity is normalised once, where it is written: the projection records the same text the fence compares.
      const submission = submissionIdentity(submissionId);
      if (submission === undefined) return 0;
      const update = db.prepare('UPDATE task_events SET delivered_at=?, turn_id=?, submission_id=? WHERE seq=? AND delivered_at IS NULL');
      const release = db.prepare('DELETE FROM task_notice_claims WHERE seq=? AND turn=?');
      return transaction(() => seqs.reduce((count, seq) => {
        const changed = update.run(iso(now), turnId, submission, seq).changes;
        if (typeof turn === 'string' && turn.length > 0) release.run(seq, turn);
        return count + changed;
      }, 0));
    },

    // Every notice the authority says an admitted turn carried but the projection has not recorded: the repair input for
    // startup. A ledger file without a turn store (a direct-store test) has no authority and therefore nothing to repair.
    unstampedNotices(after = null) {
      if (!hasTable.get('turn_notices')) return [];
      return db.prepare(`SELECT DISTINCT n.seq, n.turn, COALESCE(${rowPiTurn}, n.turn) AS pi_turn
        FROM turn_notices n LEFT JOIN turns t ON t.id = n.turn JOIN task_events e ON e.seq = n.seq
        WHERE e.delivered_at IS NULL AND (? IS NULL OR n.seq > ?) ORDER BY n.seq LIMIT 512`).all(after, after);
    },

    status(id) {
      return row.get(id)?.status;
    },

    // The raw row, for the two callers that must act on the *execution* the row records rather than on its projection: the
    // cancellation route and the scheduler hand this to the abort, which needs the identity exactly as the ledger holds it.
    task(id) {
      return row.get(id);
    },

    meta(id) {
      const task = row.get(id);
      return task && {
        id: task.id, agent: task.agent, scope: task.scope, status: task.status, executionId: task.execution_id,
        submissionId: task.admitted_submission_id ?? null, attempts: task.attempts ?? 0,
        finishAccepted: Boolean(task.finish_accepted_at), finishSummary: task.finish_summary ?? null,
        failureCode: task.failure_code ?? null,
        holdCode: task.status === 'waiting' ? (task.hold_code ?? null) : null,
        holdEpoch: Number(task.hold_epoch ?? 0),
        blocked: task.blocked_reason ?? null, handoff: task.handoff_evidence ? JSON.parse(task.handoff_evidence) : null,
        review: task.review_snapshot ? JSON.parse(task.review_snapshot) : null,
        requiresPullRequest: task.requires_pr === 1, finishRequired: task.finish_required === 1,
        repository: task.blueprint_snapshot ? (JSON.parse(task.blueprint_snapshot).repository ?? null) : null,
      };
    },

    inboxItem(itemId) {
      return item.get(itemId);
    },

    // The offer the ledger stands behind for one Pi-side wait: given any item id of a wait's chain - the anchor a parked
    // child sleeps on, or a replacement that inherited it - this is the newest row of that chain, which is the current
    // offer. A withdrawn wait with no replacement resolves to itself, so a caller can never be handed an id a decision
    // could not name. Store-only, like `supersedeOffer`: no route and no tool reads it.
    inboxWaitOffer(itemId) {
      const record = item.get(itemId);
      if (!record) return undefined;
      const anchor = record.wait_item_id ?? record.id;
      return db.prepare(`SELECT * FROM task_inbox_items WHERE task_id=? AND (id=? OR wait_item_id=?)
        ORDER BY rowid DESC LIMIT 1`).get(record.task_id, anchor, anchor) ?? record;
    },

    inboxReceipts(itemId) {
      return db.prepare('SELECT * FROM task_inbox_receipts WHERE item_id=? ORDER BY created_at, rowid').all(itemId);
    },

    // File a declarative plan atomically (#95): the shared pure preparation validates and resolves #98 pins before writing
    // anything, enforces idempotency per `(scope, idempotencyKey)`, creates root steps `queued` and dependent steps
    // `waiting` with structured `gate_state: 'waiting_dependencies'`. A plan is root-only: it is filed by a Conversation,
    // and a supplied parent execution or a session bound to a Task is refused before any write.
    filePlan(scope, declaration, options = {}) {
      if (options.sharedTarget) throw bad(403, 'Shared filing requires a signed decision');
      if (typeof scope !== 'string' || scope.length === 0) {
        throw bad(400, 'A scope is required to file a plan');
      }
      // The shared pure preparation validates the declaration and resolves the filing identities once, so the proposed
      // approval digest and this ledger hash the same inputs. Snapshot/profile/repository resolution stays lazy (below)
      // because a replay must still answer without resolving a catalog it does not need.
      const prepared = preparePlanFiling(declaration, options);
      if (!prepared.ok) {
        throw Object.assign(bad(prepared.statusCode ?? 400, `Plan validation failed: ${prepared.code}`), {
          code: prepared.code,
          refusal: prepared,
        });
      }
      const validated = prepared.validated;
      const now = options.now ?? Date.now();
      const owner = options.owner ?? options.access?.principal ?? declaration.agent ?? 'owner';
      const agent = options.agent ?? declaration.agent ?? options.access?.principal ?? 'agent';
      const originTurnId = options.originTurnId ?? 'plan';
      const parentSession = sessionIdentity(options.parentSessionId);
      if (options.parentSessionId !== undefined && options.parentSessionId !== null && parentSession === undefined) {
        throw bad(400, 'A parent session id cannot be empty');
      }

      // The declaration hash is the legacy bytes extracted to `planDeclarationDigest` unchanged (#95), so a receipt a
      // pre-extraction ledger recorded still replays; `planFilingDigest` binds the parent, identity, origin turn and pins
      // for an exact approval and is deliberately not consulted by this filing path.
      const declarationHash = planDeclarationDigest(validated);

      return transaction(() => filePlanInTransaction({
        scope, options, prepared, declarationHash, owner, agent, originTurnId, parentSession, now,
      }));
    },

    // Rebuild pending or already delivered reports without consuming Task notices.
    hasPlanReports(scope, originTurnId) {
      return Boolean(db.prepare(`SELECT 1 FROM task_plans p JOIN task_plan_steps s ON s.plan_id=p.plan_id
        WHERE p.scope=? AND p.origin_turn_id=? AND s.report_revision IS NOT NULL LIMIT 1`).get(scope, originTurnId));
    },

    // Bound a page by steps, not offers. Invalid or revoked candidates still advance
    // the cursor so that an older, unreadable page cannot starve the next one.
    reportPage(scope, originTurnId, after) {
      const rows = db.prepare(`SELECT d.offer_id, p.board, p.created_at, p.plan_id, s.step_order, s.report_revision
        FROM task_plans p JOIN task_plan_decisions d ON d.plan_id=p.plan_id
        JOIN task_plan_steps s ON s.plan_id=p.plan_id
        WHERE p.scope=? AND p.origin_turn_id=? AND d.decision='approve' AND s.report_revision IS NOT NULL
          AND (p.created_at,p.plan_id,s.step_order) > (?,?,?)
        ORDER BY p.created_at,p.plan_id,s.step_order LIMIT 101`)
        .all(scope, originTurnId, after?.created ?? '', after?.plan ?? '', after?.step ?? -1);
      const last = rows[99];
      const next = rows.length > 100 ? { created: last.created_at, plan: last.plan_id, step: last.step_order } : null;
      const offers = new Map();
      for (const row of rows.slice(0, 100)) {
        const { offer_id: offerId, board } = row;
        if (!offers.has(offerId)) offers.set(offerId, { offerId, board, revisions: new Set() });
        offers.get(offerId).revisions.add(row.report_revision);
      }
      return { next, offers: [...offers.values()] };
    },

    planReports({ scope, offerId, options }) {
      const authority = requirePlanAuthority(options);
      const offer = scopedOffer(authority, scope, offerId, options);
      const decision = planDecisionByOffer.get(offerId);
      if (decision?.decision !== 'approve' || decision.scope !== scope || decision.digest !== offer.digest ||
          decision.signer_owner !== authority.owner || decision.signer_agent !== authority.agent) return [];
      const plan = planByScope.get(decision.plan_id, scope);
      if (!plan || plan.owner !== authority.owner || plan.agent !== authority.agent ||
          plan.origin_turn_id !== offer.origin_turn_id || plan.board !== options.access.board) return [];
      const evaluation = revalidateOffer(offer, options);
      if (evaluation.declarationDigest !== plan.declaration_hash) return [];
      const steps = stepsByPlan.all(plan.plan_id);
      if (evaluation.shared) {
        const filing = sharedFiling.get(offerId);
        if (filing?.digest !== offer.digest || filing.scope !== scope || filing.request !== evaluation.shared.batch.request ||
            filing.instance !== evaluation.shared.target.instance || steps.length !== evaluation.shared.batch.tasks.length ||
            steps.some(s => s.linked_instance !== filing.instance || s.linked_approval !== filing.token_hash)) return [];
      }
      const byKey = new Map(steps.map(s => [s.step_key, s]));
      return steps.flatMap(step => {
        if (!step.report_revision || step.task_status !== 'waiting' || step.parent_session_id !== offer.parent_session_id) return [];
        const reason = parseJsonObj(step.gate_reason);
        if (!reason || reportRevision(plan, step, byKey, reason) !== step.report_revision) return [];
        const reasons = step.gate_state === 'blocked_dependency' && ['prerequisite_failed', 'prerequisite_cancelled'].includes(reason.code)
          ? [reason.code] : step.gate_state === 'blocked_condition' && reason.exceptionId
            ? [...new Set(reason.failures.map(f => f.observed))] : [];
        return reasons.length ? [{ revision: step.report_revision, taskId: step.task_id, step: step.step_key, reasons }] : [];
      });
    },

    // A settled Conversation needs only a scoped presence check to link its deterministic offer.
    // The full review and decision paths additionally check the Pi session and current execution pins.
    planOfferBoard({ scope, originTurnId, offerId }) {
      if (!this.hasPlanOffer({ scope, originTurnId, offerId })) return;
      return JSON.parse(planOfferById.get(offerId).declaration_json).board;
    },

    hasPlanOffer({ scope, originTurnId, offerId }) {
      const authority = configuredPlanAuthority;
      if (!authority) return false;
      return Boolean(planLink.get(offerId, scope, originTurnId, authority.owner, authority.agent,
        authority.planOwner, authority.planAgent));
    },

    offerPlan(input = {}) {
      return recordOffer(input, () => {});
    },

    offerSignedPlan(input, token) {
      return recordOffer(input, (authority, digest) => verifyPlanAction(authority, 'plan.offer', digest, token));
    },

    // Project the revalidated execution, never the raw declaration, Blueprint files or repository credentials.
    reviewPlanOffer({ scope, offerId, options } = {}) {
      const authority = requirePlanAuthority(options);
      return transaction(() => {
        const offer = scopedOffer(authority, scope, offerId, options);
        const { digest, prepared, resolved } = revalidateOffer(offer, options);
        const { board, channel } = prepared.validated;
        const recorded = planDecisionByOffer.get(offerId);
        const reservation = sharedFiling.get(offerId);
        if ((recorded && recorded.digest !== digest) || (reservation && reservation.digest !== digest)) {
          throw bad(409, 'Plan offer revision mismatch');
        }
        const decision = recorded?.decision ?? (reservation ? 'approve' : null);
        return {
          offerId, digest, board, channel, finishRequired: Boolean(prepared.finishRequired), decision,
          // The reservation survives linkage. Only the atomic plan + decision commit confirms it.
          ...(board !== 'private/plan' && decision === 'approve' && { filing: recorded ? 'linked' : 'pending' }),
          steps: resolved.steps.map(({ step, blueprintSnapshot: snapshot }) => ({
            key: step.key, assignment: step.assignment, blueprint: step.blueprint,
            needs: step.needs, inputs: step.inputs, requires: step.requires,
            model: step.model, catalogRevision: step.catalogRevision, snapshotRevision: snapshot.revision,
            tools: snapshot.tools, repository: snapshot.repository?.name ?? null,
          })),
        };
      });
    },

    // Revalidate even on replay. A receipt is not a grant. A decline cannot spend the plan idempotency key.
    decidePlan({ offerId, digest, decision, token, scope, options } = {}, linkage) {
      const authority = requirePlanAuthority(options);
      if (typeof offerId !== 'string' || !offerId || typeof digest !== 'string' || !SHA256.test(digest)) {
        throw bad(400, 'A plan offer id and revision are required');
      }
      if (decision !== 'approve' && decision !== 'decline') throw bad(400, 'Invalid plan decision');
      const action = decision === 'approve' ? PLAN_FILING_ACTION : 'plan.decline';
      return transaction(() => {
        const offer = scopedOffer(authority, scope, offerId, options);
        const evaluation = revalidateOffer(offer, options);
        if (offer.digest !== digest) {
          throw Object.assign(bad(409, 'Plan offer revision mismatch'), { code: 'offer_revision_mismatch' });
        }
        const evidence = verifyPlanAction(authority, action, digest, token);
        const prior = planDecisionByOffer.get(offerId);
        if (prior) {
          if (prior.digest !== digest || prior.decision !== decision) {
            throw Object.assign(bad(409, 'This plan offer already has a different decision'), {
              code: 'plan_decision_conflict',
            });
          }
          return { offerId, digest, decision, planId: prior.plan_id };
        }
        const now = options.now ?? Date.now();
        const pending = sharedFiling.get(offerId);
        if (pending && (pending.digest !== digest || decision !== 'approve')) throw bad(409, 'Plan decision conflict');
        let boardIds;
        if (evaluation.shared && decision === 'approve') {
          const { target, batch } = evaluation.shared;
          const key = evaluation.prepared.validated.idempotencyKey;
          if (!pending) {
            if (linkage || reservedPlan.get(scope, key) || planByIdempotency.get(scope, key)) {
              throw bad(409, 'Plan already reserved');
            }
            db.prepare(`INSERT INTO shared_plan_filings(offer_id,scope,idempotency_key,digest,instance,batch_id,
              request,kid,approval_exp,token_hash) VALUES(?,?,?,?,?,?,?,?,?,?)`).run(
              offerId, scope, key, digest, target.instance, batch.id, batch.request,
              evidence.kid, evidence.exp, createHash('sha256').update(token).digest('hex'));
          }
          if (!linkage) return { shared: evaluation.shared };
          boardIds = verifiedPlanLinks(linkage, pending.request);
        }
        let planId = null;
        if (decision === 'approve') {
          const filed = filePlanInTransaction({
            scope, options, prepared: evaluation.prepared, resolved: evaluation.resolved,
            // Pin the Board identity in the offer, but run and deliver as the verified worker pair.
            // These are the same identities the worker uses to derive the private Conversation scope.
            declarationHash: evaluation.declarationDigest, owner: authority.owner, agent: authority.agent,
            originTurnId: offer.origin_turn_id, parentSession: offer.parent_session_id, now, rejectExisting: true,
            reservedOffer: pending?.offer_id,
          });
          planId = filed.planId;
          if (evaluation.shared) {
            const insert = db.prepare('INSERT INTO shared_plan_links(instance,board_id,task_id) VALUES(?,?,?)');
            const steps = db.prepare(`SELECT s.task_id,t.input AS task_input,t.blueprint_snapshot AS task_blueprint_snapshot
              FROM task_plan_steps s JOIN task_ledger t ON t.id=s.task_id WHERE s.plan_id=? ORDER BY s.step_order`).all(planId);
            bindSharedDispatch(db, evaluation.shared, linkage, steps, pending);
            for (const [i, step] of steps.entries()) insert.run(pending.instance, boardIds[i], step.task_id);
          }
        }
        db.prepare(`INSERT INTO task_plan_decisions(offer_id,scope,digest,decision,plan_id,
          signer_owner,signer_agent,kid,approval_action,approval_exp,token_hash,created_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(offerId, scope, digest, decision, planId, authority.owner, authority.agent, evidence.kid,
            action, evidence.exp, createHash('sha256').update(token).digest('hex'), iso(now));
        return { offerId, digest, decision, planId };
      });
    },

    reconcilePlanSteps(target = {}, now = Date.now()) {
      const opts = typeof target === 'string' ? { planId: target, now } : (target ?? {});
      const at = opts.now ?? now;
      return transaction(() => {
        if (typeof opts.planId === 'string' && opts.planId.length > 0) {
          if (typeof opts.scope === 'string' && !planByScope.get(opts.planId, opts.scope)) {
            return { updated: 0, released: [], blocked: [] };
          }
          return reconcilePlanStepsInTransaction(opts.planId, at);
        }
        if (typeof opts.taskId === 'string' && opts.taskId.length > 0) {
          if (typeof opts.scope === 'string' && !scoped.get(opts.taskId, opts.scope)) {
            return { updated: 0, released: [], blocked: [] };
          }
          return reconcilePlanForTaskInTransaction(opts.taskId, at) ?? { updated: 0, released: [], blocked: [] };
        }
        const rows = pendingPlanIds.all();
        const aggregate = { updated: 0, released: [], blocked: [] };
        for (const entry of rows) {
          const result = reconcilePlanStepsInTransaction(entry.plan_id, at);
          aggregate.updated += result.updated;
          aggregate.released.push(...result.released);
          aggregate.blocked.push(...result.blocked);
        }
        return aggregate;
      });
    },

    getPlan(scope, planId) {
      if (typeof scope !== 'string' || typeof planId !== 'string') return undefined;
      return readPlanView(scope, planId)?.view;
    },

    planForTask(scope, taskId) {
      if (typeof scope !== 'string' || typeof taskId !== 'string') return undefined;
      return planForTaskView(scope, taskId)?.view;
    },
  };
}
