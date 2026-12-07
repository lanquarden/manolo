/**
 * The topics this worker writes, and the only place a worker-owned topic is registered.
 *
 * The freshness feed's vocabulary is shared (`src/workspace-events-contract.mjs`), but the *selection* of topics a worker
 * publishes belongs to the worker. The Task ledger, the Task Inbox, the question store, the revision table, the in-process
 * feed and the private endpoint all read this set, so they cannot disagree about which topics exist:
 *
 *  - **one explicit set.** `WORKER_WORKSPACE_TOPICS` is a bounded, frozen list. A revision read projects exactly this set,
 *    and a frame carries exactly the keys a read returned (the wire serialises them in its own canonical order), so a
 *    reader's keyset is stable across a scope.
 *  - **`notes` is not ours.** The relay owns its note log and commits `notes` in its own database; a worker topic set that
 *    claimed it would make two writers mint the same counter. `validateWorkerTopics` refuses it.
 *  - **the legacy topics never leave.** `tasks`, `inbox` and `questions` are written by stores that this registry does not
 *    own the call sites of, so a set that dropped one would silently stop publishing a visible change.
 *  - **adding a topic is local.** Put the name in `WORKER_WORKSPACE_TOPICS` (at most `MAX_WORKER_EVENT_TOPICS`), commit it
 *    from the store that owns it, and add a workspace reader. The feed, the revision table and the private stream accept it
 *    without a relay change: the relay carries the envelope, not the vocabulary.
 */
import {
  INBOX_TOPIC, MAX_WORKER_EVENT_TOPICS, NOTES_TOPIC, QUESTIONS_TOPIC, TASKS_TOPIC,
} from './workspace-events-contract.mjs';
import { configuredRevisionTopics } from './workspace-revisions.mjs';

// The stores import their topic from here, not from the contract: this module is the worker's decision about what it
// publishes, and the contract only defines how a topic is spelled on the wire.
export { INBOX_TOPIC, QUESTIONS_TOPIC, TASKS_TOPIC };

// The topics every worker set keeps, because a store in this process already writes them.
export const WORKER_WRITE_TOPICS = Object.freeze([TASKS_TOPIC, INBOX_TOPIC, QUESTIONS_TOPIC]);

// The worker's registry. A future topic is one entry here; nothing in the relay or in the generic envelope has to change.
export const WORKER_WORKSPACE_TOPICS = validateWorkerTopics([TASKS_TOPIC, INBOX_TOPIC, QUESTIONS_TOPIC]);

/**
 * Validate a worker topic set. The generic rules (a valid event topic, no duplicates, at most `MAX_EVENT_TOPICS`) are the
 * contract's, read through `configuredRevisionTopics`, so the registry and the revision table cannot drift into two
 * vocabularies. The worker's own rules are on top: the relay's `notes` key is reserved, one slot inside that generic bound
 * is left for it, and the stores' own topics are always present.
 */
export function validateWorkerTopics(topics) {
  const configured = configuredRevisionTopics(topics);
  if (configured.length > MAX_WORKER_EVENT_TOPICS) {
    throw new TypeError(`A worker topic set holds at most ${MAX_WORKER_EVENT_TOPICS} topics`);
  }
  const held = new Set(configured);
  if (held.has(NOTES_TOPIC)) throw new TypeError('The notes topic belongs to the relay, not the worker');
  for (const topic of WORKER_WRITE_TOPICS) {
    if (!held.has(topic)) throw new TypeError(`A worker topic set keeps the ${topic} topic`);
  }
  return configured;
}
