import { createHash } from 'node:crypto';
import { isPrincipal } from './principal.mjs';
import { QUESTIONS_TOPIC, WORKER_WORKSPACE_TOPICS } from './worker-workspace-topics.mjs';
import { bindRevisionPublisher, openRevisions } from './workspace-revisions.mjs';

// Inbox questions belong to the agent's pod (design §2, §9/S1). This replaces `relay_inbox_questions`: the question's
// parent turn lives here, so the row no longer needs an owner copied in from another table and the relay keeps no row at
// all. What the relay still decides is *routing* - which owner it may address for which agent - and it asserts that owner
// on every call; the worker's own owner set is the scope, exactly as it is for turns.
//
// Two records, one question:
//
// * `inbox_questions` is the item: who asked, on which turn, what was asked, and - once judged - the receipt.
// * `inbox_continuations` is the durable **intent** to admit the turn that carries the answer. It exists because the
//   receipt and the continuation used to be committed in two places: the relay wrote "answered" and then called the
//   worker, so an outage in between left an answered item whose continuation was never admitted. Here the receipt and the
//   intent are one transaction (`respond`), and the intent is drained into a turn under its own id as the idempotency key
//   (`pending`/`admitted`). A crash after the commit therefore loses nothing, and a retry admits exactly one turn.
export const MAX_OPEN_QUESTIONS = 50;
export const MAX_QUESTION_HISTORY = 100;
// The relay's own prompt bound: room for the IDs and the owner's answer inside the worker's 4000-unit turn input.
const MAX_PROMPT = 2000;
const MAX_PROMPT_JSON = 2500;
const MAX_ANSWER = 4000;
const MAX_CONTINUATION = 4000;
const MAX_IDEMPOTENCY_KEY = 128;
const NAME = /^[A-Za-z0-9_-]{1,128}$/;
const QUESTION_ID = /^[0-9a-f]{64}$/;
const STORED_TURN = /^[0-9a-f]{64}$/;
const KEY = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_ATTEMPT_DELAY = 60_000;
// A question's continuation ID is derived from the question's own ID and nothing else, so the same question can never
// open two of them, and the worker's admission of a continuation is idempotent under that key.
export const continuationIdOf = questionId => `inbox-answer-${questionId}`;
export const questionIdOf = (agent, idempotencyKey) =>
  createHash('sha256').update(JSON.stringify(['inbox-question', agent, idempotencyKey])).digest('hex');
// The continuation text: the parent assistant prompt stays quoted and separate from the owner's own input, exactly as the
// relay composed it before this moved here, so a continuation reads the same to the model across the cutover.
export const continuationText = ({ parentClientId, questionId, promptJson, answerJson }) =>
  `Previous assistant context (original web turn ${parentClientId}; inbox question ${questionId}):\n${promptJson}\n\nOwner input (answer):\n${answerJson}`;

const bad = statusCode => Object.assign(new Error('Inbox question request rejected'), { statusCode });
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const bounded = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && value.trim().length > 0;
const name = value => {
  if (typeof value !== 'string' || !NAME.test(value)) throw bad(400);
  return value;
};
const ownerName = value => {
  if (!isPrincipal(value)) throw bad(400);
  return value;
};
// `now` is injected where it decides a stored timestamp or a retry deadline, so a caller can drive the clock.
const stamp = now => {
  const ms = now === undefined ? Date.now() : now;
  if (!Number.isSafeInteger(ms) || ms < 0) throw bad(400);
  return new Date(ms).toISOString();
};

/**
 * The pod's Inbox-question state. It is opened on the turn store's own connection: a question's parent is a turn, the
 * owner of that turn is what scopes the question, and the continuation intent is admitted through the same turn service -
 * one file, one writer, and one transaction where the question and its intent must commit together.
 */
export function openInboxStore(db, { feed } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS inbox_questions (
      seq INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      agent TEXT NOT NULL,
      owner TEXT NOT NULL,
      parent_turn TEXT NOT NULL UNIQUE,
      parent_client_id TEXT NOT NULL,
      prompt_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','answered','declined')),
      answer_json TEXT,
      continuation TEXT UNIQUE,
      created_at TEXT NOT NULL,
      answered_at TEXT,
      CHECK((status = 'answered') = (answer_json IS NOT NULL)),
      CHECK((status = 'answered') = (continuation IS NOT NULL))
    );
    CREATE INDEX IF NOT EXISTS inbox_questions_scope ON inbox_questions(owner, agent, status, seq);
    CREATE TABLE IF NOT EXISTS inbox_continuations (
      id TEXT PRIMARY KEY NOT NULL,
      question TEXT NOT NULL UNIQUE,
      owner TEXT NOT NULL,
      agent TEXT NOT NULL,
      pi_turn TEXT NOT NULL,
      text TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','admitted')),
      attempts INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS inbox_continuations_due ON inbox_continuations(state, next_at);
  `);
  const byId = db.prepare('SELECT * FROM inbox_questions WHERE id=?');
  const byParent = db.prepare('SELECT id FROM inbox_questions WHERE parent_turn=?');
  const insertQuestion = db.prepare(`INSERT INTO inbox_questions
    (id,agent,owner,parent_turn,parent_client_id,prompt_json,created_at) VALUES(?,?,?,?,?,?,?)`);
  const openCount = db.prepare(`SELECT count(*) AS count FROM inbox_questions WHERE owner=? AND agent=? AND status='open'`);
  const listScope = db.prepare(`SELECT id, parent_client_id, prompt_json, status, continuation, created_at FROM inbox_questions
    WHERE owner=? AND agent=? ORDER BY status='open' DESC, seq DESC LIMIT ?`);
  const owned = db.prepare(`SELECT * FROM inbox_questions WHERE owner=? AND agent=? AND id=?`);
  const closeQuestion = db.prepare(`UPDATE inbox_questions SET status=?, answer_json=?, continuation=?, answered_at=?
    WHERE id=? AND status='open'`);
  const insertContinuation = db.prepare(`INSERT INTO inbox_continuations
    (id,question,owner,agent,pi_turn,text,created_at) VALUES(?,?,?,?,?,?,?)`);
  const dueIntents = db.prepare(`SELECT * FROM inbox_continuations WHERE state='pending' AND next_at<=?
    ORDER BY rowid LIMIT ?`);
  const markAdmitted = db.prepare(`UPDATE inbox_continuations SET state='admitted' WHERE id=? AND state='pending'`);
  // The question store's revisions commit with the question they describe: one topic, `questions`, keyed by the owner the
  // question is scoped to. It is the same table the Task ledger writes, on this connection, so one reader sees both.
  const publisher = bindRevisionPublisher(db, { revisions: openRevisions(db, { topics: WORKER_WORKSPACE_TOPICS }), feed });
  const retryIntent = db.prepare(`UPDATE inbox_continuations SET attempts=?, next_at=? WHERE id=? AND state='pending'`);
  const intentOf = db.prepare('SELECT * FROM inbox_continuations WHERE id=?');

  // The receipt a question returns once it is no longer open. It is the same shape from the transaction that closed it and
  // from every replay, so a caller cannot tell a first answer from a retry - and cannot use the difference to open a second
  // continuation.
  const receipt = row => ({
    id: row.id, status: row.status,
    ...(row.continuation && { continuationTurnId: row.continuation }),
  });

  return {
    db,
    /**
     * Open a question on a turn this pod holds. The caller has already resolved the parent turn to its owner and
     * client-visible ID from the turn store, and has already applied the relay's routing ceiling; this enforces the
     * per-owner scope. Every field the relay used to key the question on is still keyed the same way, so an ID the relay
     * minted before the move is the ID this returns now.
     */
    ask({ agent, owner, parentTurn, parentClientId, prompt, idempotencyKey, now } = {}) {
      name(agent);
      ownerName(owner);
      if (typeof parentTurn !== 'string' || !STORED_TURN.test(parentTurn)) throw bad(400);
      name(parentClientId);
      if (!bounded(prompt, MAX_PROMPT) || JSON.stringify(prompt).length > MAX_PROMPT_JSON) throw bad(400);
      if (typeof idempotencyKey !== 'string' || !KEY.test(idempotencyKey) || idempotencyKey.length > MAX_IDEMPOTENCY_KEY) throw bad(400);
      const id = questionIdOf(agent, idempotencyKey);
      const quoted = JSON.stringify(prompt);
      return publisher.transaction(() => {
        // An agent-scoped key cannot be reused for another prompt or parent, and a new key cannot open a second question
        // for the same original turn - not even after the first one was answered. Both are still `409`, as they were when
        // the relay held the row.
        const previous = byId.get(id);
        if (previous) {
          if (previous.parent_turn !== parentTurn || previous.prompt_json !== quoted) throw bad(409);
          return { id, status: previous.status };
        }
        if (byParent.get(parentTurn)) throw bad(409);
        if (openCount.get(owner, agent).count >= MAX_OPEN_QUESTIONS) throw bad(429);
        insertQuestion.run(id, agent, owner, parentTurn, parentClientId, quoted, stamp(now));
        // A newly open question is an Inbox item and an open-question count in the same breath. A replayed idempotency key
        // returned above and a refused one threw, so neither reaches this line.
        publisher.bump(owner, QUESTIONS_TOPIC);
        return { id, status: 'open' };
      });
    },
    /** This owner's open items first, then its recent ones - the list the workspace shows. */
    list({ owner, agent, limit = MAX_QUESTION_HISTORY } = {}) {
      ownerName(owner);
      name(agent);
      return listScope.all(owner, agent, Math.min(Math.max(limit, 1), MAX_QUESTION_HISTORY)).map(row => ({
        id: row.id, parentTurnId: row.parent_client_id, prompt: JSON.parse(row.prompt_json), status: row.status,
        // Additive, and recorded for every question since this table existed: the Inbox mixes these with a Task's items and
        // sorts the two by when they were asked, so it needs a real timestamp rather than an inferred one. A row written
        // by a build that predates the column still reads; it just has no date to offer.
        ...(row.created_at && { createdAt: row.created_at }),
        ...(row.continuation && { continuationTurnId: row.continuation }),
      }));
    },
    /**
     * How many of this owner's questions are still open. The Inbox sidebar counts open items only, and an aggregate keeps
     * that a fact about the scope rather than the length of a bounded page. A foreign owner or agent is an empty count,
     * never another scope's number: every read here is keyed by both.
     */
    openCount({ owner, agent } = {}) {
      ownerName(owner);
      name(agent);
      return Number(openCount.get(owner, agent)?.count ?? 0);
    },
    /**
     * Answer or decline. The receipt and the continuation intent commit in one transaction, which is the whole point of
     * this module: there is no state in which the item reads "answered" and nothing durable remembers the turn the answer
     * owes. `answer === null` declines and owes no continuation, exactly as before.
     */
    respond({ owner, agent, id, answer, now } = {}) {
      ownerName(owner);
      name(agent);
      if (typeof id !== 'string' || !QUESTION_ID.test(id)) throw bad(404);
      if (answer !== null && !bounded(answer, MAX_ANSWER)) throw bad(400);
      const input = stamp(now);
      const answerJson = answer === null ? null : JSON.stringify(answer);
      const status = answer === null ? 'declined' : 'answered';
      return publisher.transaction(() => {
        const question = owned.get(owner, agent, id);
        // A foreign question and a missing one are the same answer, so an ID cannot be probed across owners.
        if (!question) throw bad(404);
        if (question.status !== 'open') {
          // A replay of the same judgement returns the recorded receipt; a different one is a conflict, never a second
          // continuation.
          if (question.status !== status || question.answer_json !== answerJson) throw bad(409);
          return receipt(question);
        }
        let continuation;
        if (status === 'answered') {
          continuation = continuationIdOf(id);
          const text = continuationText({ parentClientId: question.parent_client_id, questionId: id, promptJson: question.prompt_json, answerJson });
          // Only ordinary user-turn text may reach the worker, and the bound is the worker's own turn-input bound.
          if (text.length > MAX_CONTINUATION) throw bad(400);
          // The intent names the turn it will admit. `pi_turn` is the relay's own scoped key derivation, so the row the
          // drainer admits is the row a relay-admitted turn would have been filed under.
          const piTurn = createHash('sha256').update(JSON.stringify(['web', owner, agent, continuation])).digest('hex');
          insertContinuation.run(continuation, id, owner, agent, piTurn, text, input);
        }
        if (closeQuestion.run(status, answerJson, continuation ?? null, input, id).changes !== 1) throw bad(409);
        // The receipt is the visible change: the item is no longer open and the badge count moved. The continuation intent
        // is durable bookkeeping of the same transaction, and its admission publishes separately, when it happens.
        publisher.bump(owner, QUESTIONS_TOPIC);
        return receipt(byId.get(id));
      });
    },
    /** One question in this owner's scope, or nothing - the same invisibility a foreign ID has everywhere else. */
    question({ owner, agent, id } = {}) {
      ownerName(owner);
      name(agent);
      if (typeof id !== 'string' || !QUESTION_ID.test(id)) return undefined;
      return owned.get(owner, agent, id);
    },
    // The intents a drainer owes a turn for, oldest first and bounded, so one slow admission cannot hold the loop.
    pending(now = Date.now(), limit = 8) {
      if (!Number.isSafeInteger(now) || now < 0) throw bad(400);
      return dueIntents.all(now, Math.min(Math.max(limit, 1), 32));
    },
    intent(id) {
      return intentOf.get(id);
    },
    /** The continuation was admitted: the obligation is discharged for good. Returns whether this call discharged it. */
    admitted(id) {
      return publisher.transaction(() => {
        const intent = intentOf.get(id);
        if (markAdmitted.run(id).changes !== 1) return false;
        // The admission is the visible half of an answer: the Inbox item's continuation is now a running turn, which is what
        // the question's own row reports. A second call changes no row and bumps nothing.
        if (intent) publisher.bump(intent.owner, QUESTIONS_TOPIC);
        return true;
      });
    },
    /**
     * The admission did not happen. The intent stays pending with an attempt count and a local retry deadline: a transient
     * failure is retried on the next tick, and the receipt has already committed, so the answer is never lost with it.
     */
    retry(id, { now = Date.now() } = {}) {
      const intent = intentOf.get(id);
      if (!intent || intent.state !== 'pending') return false;
      const attempts = intent.attempts + 1;
      const delay = Math.min(MAX_ATTEMPT_DELAY, 100 * 2 ** Math.min(attempts, 10));
      retryIntent.run(attempts, now + delay, id);
      return true;
    },
  };
}
