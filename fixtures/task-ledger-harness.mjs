import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openTaskStore } from '../src/task-store.mjs';

// The direct-store harness for the ledger's crash tests (design §7 and §13 S2a). Where `taskRaceHarness` in
// `test/task-boundaries.test.mjs` keeps the relay's `fetch` fake as the thing standing in for the pod, this drives
// `openTaskStore` itself and nothing else: no relay, no worker, no HTTP.
//
// Three properties are the whole point, and each exists to make one clause of §7 provable:
//
//   1. **A fake clock.** Every ledger mutator already takes `now`, so the harness owns one value and the test moves it.
//      No test here may read `Date.now()` in an assertion, and no timer is waited on: a lease that must expire expires
//      because `clock.advance()` was called, not because a test slept.
//   2. **A real death.** `die()` closes the SQLite handle and throws away the store; `restart()` opens a new one on the
//      same file. Nothing in memory survives - prepared statements, receipts and the store's own closure all come back
//      from the file. A test is therefore shaped "commit -> die -> restart -> assert", and an assertion that passes after
//      `restart()` is a claim about the ledger's durable state, not about a variable the test still holds.
//   3. **A recorded Pi.** After the move the pod is the only thing that can answer "is my submission still placed?", so
//      recovery is a conversation, and a test that only asserted the ledger's rows would prove half of it. The `pi` fake
//      records every call the recovering code makes - an abort attempt with the answer it got, a read of a submission -
//      so a test can assert what recovery *asked* as well as what it wrote.
//
// The harness deliberately does not run recovery itself. What "restart" does after step 1 (re-abort, reconcile intents,
// reattach) is the tick's job in the relay today and the pod's job in S2b; a test that let the harness choose the order
// would be asserting on the harness. Each test therefore names its own recovery step, which also keeps visible which
// steps today's code actually has.

// The ledger's own start instant for these tests: arbitrary, but fixed, because a real clock in a fixture makes a failure
// depend on the hour it ran.
export const LEDGER_T0 = 1_700_000_000_000;

// The abort answers Pi can give about a persisted submission (design §4 T4). They are the only three outcomes the
// reclaim path may distinguish, so a fake that answered anything else would let a test prove a rule the design lacks.
export const ABORT_ANSWERS = ['already_placed', 'aborted', 'settled'];

export async function createTaskLedgerHarness(t, { now = LEDGER_T0, scope = 'scope', feed } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-ledger-crash-'));
  const path = join(dir, 'tasks.sqlite');
  let store;
  let closed = true;

  const clock = {
    now,
    advance(ms) { clock.now += ms; return clock.now; },
  };

  // Pi: the pod's own conversation and submission state, which is *not* the ledger and must survive a ledger restart,
  // because in the real system a ledger restart is not a pod restart. The recorder is the assertion surface: it holds
  // what recovery asked, in order, with the clock value it asked at.
  const pi = {
    calls: [],
    conversations: new Map(),
    submissions: new Map(),
    // A conversation that holds one live submission: the state a restart reattaches to.
    place(conversationId, submissionId, { state = 'running' } = {}) {
      pi.conversations.set(conversationId, { conversationId, submissionId });
      pi.submissions.set(submissionId, { submissionId, conversationId, state });
      return submissionId;
    },
    answer(submissionId, answer) {
      if (!ABORT_ANSWERS.includes(answer)) throw new Error(`Unknown abort answer ${answer}`);
      pi.submissions.get(submissionId).abortAnswer = answer;
    },
    asked(kind) { return pi.calls.filter(call => call.kind === kind); },
    // The abort attempt of §4 T4: it is how the ledger asks Pi whether a submission is still its own, and the answer -
    // never a lease expiry - is what decides between reattach, re-submit and settle.
    abort({ conversationId, submissionId, at = clock.now }) {
      const record = pi.submissions.get(submissionId);
      if (!record) {
        // A definitive not-found is its own answer and must never be inferred from a caught error (§4 T6).
        pi.calls.push({ kind: 'abort', conversationId, submissionId, at, answer: 'not_found' });
        return 'not_found';
      }
      const answer = record.abortAnswer ?? 'already_placed';
      pi.calls.push({ kind: 'abort', conversationId, submissionId, at, answer });
      pi.submissions.set(submissionId, { ...record, state: answer === 'aborted' ? 'aborted' : record.state });
      return answer;
    },
    // The reattach read: what the ledger would rather have than a guess about a lease.
    submission(submissionId, { at = clock.now } = {}) {
      const record = pi.submissions.get(submissionId);
      pi.calls.push({ kind: 'submission', submissionId, at, found: record !== undefined });
      return record === undefined ? undefined : { ...record };
    },
  };

  function open() {
    store = openTaskStore(new DatabaseSync(path), { feed });
    closed = false;
  }

  open();

  const harness = {
    path,
    dir,
    scope,
    clock,
    pi,
    get store() { return store; },
    get closed() { return closed; },

    // A Task in the shape the wire would have created it. `finishRequired: false` with no snapshots is the ledger's
    // legacy shape, the only one that may settle `done` without an accepted finish; a test that wants a row which really
    // owes a finish passes `finishRequired: true` and the snapshots a real Task carries, so its settlement can only come
    // from the receipt and not through `legacyBareFinal` (design §11 D2).
    //
    // `now` is always the harness clock. `create` defaults it to `Date.now()`, and a row created on wall time beside
    // assertions made on the fake clock would make a failure depend on the hour the suite ran.
    createTask({
      title = 'crash', input = 'do the work', finishRequired = false,
      owner = 'owner', agent = 'agent', key = `create-${clock.now}`,
      blueprint, blueprintSnapshot, profile, review, requiresPr = false,
    } = {}) {
      return store.create({
        owner, agent, scope, originTurnId: 'turn', title, input, finishRequired, key, now: clock.now,
        blueprint, blueprintSnapshot, profile, review, requiresPr,
      }).id;
    },

    // Every mutator is called through the harness so the fake clock is the only clock: a test cannot accidentally fall
    // back to `Date.now()` here.
    claim(now = clock.now) { return store.claim(now); },

    row(taskId) { return store.db.prepare('SELECT * FROM task_ledger WHERE id=?').get(taskId); },
    items(taskId) {
      return store.db.prepare('SELECT * FROM task_inbox_items WHERE task_id=? ORDER BY rowid').all(taskId);
    },
    events(taskId) {
      return store.db.prepare('SELECT * FROM task_events WHERE task_id=? ORDER BY seq').all(taskId);
    },
    count(table, taskId) {
      return store.db.prepare(`SELECT count(*) AS n FROM ${table} WHERE task_id=?`).get(taskId).n;
    },

    // The death: the handle closes and the store object is dropped. Anything the test asserted from a closure after this
    // point would be an assertion about a process that no longer exists, which is exactly what these tests must not do.
    die() {
      if (closed) return;
      store.db.close();
      store = undefined;
      closed = true;
    },

    // The restart: a new handle on the same file, which is the only state the recovering process has. The migration runs
    // again, as it does in production; it must be a no-op on a ledger that already has this shape.
    restart() {
      if (!closed) harness.die();
      open();
      return store;
    },
  };

  if (t?.after) {
    t.after(async () => {
      harness.die();
      await rm(dir, { recursive: true, force: true });
    });
  }

  return harness;
}
