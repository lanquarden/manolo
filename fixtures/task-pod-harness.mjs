import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { openTaskStore } from '../src/task-store.mjs';
import { createTaskLoop } from '../src/task-loop.mjs';
import { installTasks } from '../src/task-tools.mjs';

// The pod-side driver for the Task tests (design §7, §13 S2b). Where `taskRaceHarness` faked the *pod* behind the relay's
// `fetch` - so every test it held was really a test of that fake's gates - this drives the real `installTasks` and the real
// scheduler against the real ledger, with only Pi faked. Three properties, one per clause of §7:
//
//   1. **A fake clock.** The loop and the tools are given `now`, so a lease expires because a test advanced the clock, not
//      because it slept.
//   2. **A real death.** `die()` closes the ledger handle; `restart()` reopens the file and rebuilds the task module and the
//      loop on it. Pi's own state survives, because in production a ledger restart is not a harness restart.
//   3. **A recorded Pi.** Conversations, admissions and submissions are the fake's, and every admission it granted is
//      recorded, so a test can assert *what recovery asked* (which requestId, which conversation) as well as what the
//      ledger wrote.

const { createRegistry, defineDocFamily } = await import(pathToFileURL(join(import.meta.dirname, '../node_modules/@earendil-works/pi-durable/dist/index.js')));

// The pod reads Pi's own turn record to name the submission a turn was admitted under, so the fake has to expose the same
// document family the worker does: a turn is `manolo.turns:<key>`, and what a test writes there is what Pi holds.
const Turns = defineDocFamily({ kind: 'manolo.turns', scope: 'session', version: 1, family: true, initial: () => ({}), checkpointWhen: () => true });

export const POD_T0 = 1_700_000_000_000;

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function docs() {
  const data = new Map();
  const keyOf = (def, id) => `${def.definition.kind}:${id}`;
  const get = (def, id) => {
    if (!data.has(keyOf(def, id))) data.set(keyOf(def, id), {});
    return data.get(keyOf(def, id));
  };
  return { data, get, keyOf };
}

export async function createTaskPod(t, {
  now = POD_T0, scope = 'scope', finishRequired = false, workspaceLost = false, ledger = 'file',
  // The parent-event transport a test may inject instead of the pod's own. A pod now builds the real one from its ledger
  // (`pending`/`read` + `recordAdmission`), so the wait is installed by default; `parentEvents: false` is the explicit opt-out
  // a test uses for the dormant pod, and an injected transport still wins so a fake outbox can be exercised.
  parentEvents,
  // The worker's own secret redaction, which every projection in the pod takes as an argument. It is identity here unless a
  // test needs a pod that really redacts something, and it is passed through unchanged so a test cannot drift from it.
  redact = text => text,
  // The Blueprint catalog the way the worker passes it: readers, so a test can publish or drop a Blueprint between two tool
  // calls exactly as an owner's publish or a local bundle does. A plain Map is accepted in the same slot - `live()` unwraps
  // either - which is how the lifecycle tests pin an id the catalog does not define, and `installTasks` defaults it.
  blueprints, blueprintReason,
  // The catalog and the named model profiles the pod resolves a pinned assignment against. Empty by default, which is what a
  // pod that pins nothing needs; a test that dispatches an assignment pinned to a profile supplies the profile and the
  // `getModel` catalog a real worker would answer with, so the resolution under test is the pod's own and not a stub.
  models,
  profiles = new Map(),
} = {}) {
  const dir = ledger === 'file' ? await mkdtemp(join(tmpdir(), 'manolo-task-pod-')) : undefined;
  const path = dir ? join(dir, 'tasks.sqlite') : ':memory:';
  const clock = { now, advance(ms) { clock.now += ms; return clock.now; } };

  // --- Pi: conversations, admissions and submissions. This is the state the ledger is *not*, and it has to survive a
  // ledger restart, so it lives here rather than in the store.
  const pi = {
    admissions: [],
    conversations: new Map(),
    submissions: new Map(),
    aborts: [],
    grants: 0,
    // A conversation that admits inputs: the requestId is the dedup key Pi itself uses, so a re-drive of the same
    // admission returns the submission already recorded under it.
    addConversation(id) {
      const byRequest = new Map();
      const conversation = {
        id,
        aborted: 0,
        admit: (_tx, draft) => {
          const existing = byRequest.get(draft.requestId);
          if (existing) return existing;
          const submissionId = `submission-${++pi.grants}`;
          byRequest.set(draft.requestId, submissionId);
          pi.admissions.push({
            conversationId: id, requestId: draft.requestId, submissionId, content: draft.content,
            // The admission's own shape, so a test can assert *how* an input was placed (`whenBusy`) and what it carried
            // beside its text (the application `entry` a machine input is recognised by).
            ...(draft.whenBusy !== undefined && { whenBusy: draft.whenBusy }),
            ...(draft.entry !== undefined && { entry: draft.entry }),
          });
          pi.submissions.set(submissionId, { id: submissionId, conversationId: id, state: 'placed', content: draft.content });
          return submissionId;
        },
        abort: async () => { conversation.aborted += 1; },
        entries: async () => ({ items: [] }),
        waitForIdle: async () => {},
      };
      pi.conversations.set(id, conversation);
      return conversation;
    },
    // A submission Pi already holds: the state a restart reattaches to.
    place(submissionId, conversationId, { state = 'placed', content = '' } = {}) {
      if (!pi.conversations.has(conversationId)) pi.addConversation(conversationId);
      pi.conversations.get(conversationId).admit = ((admit) => (tx, draft) => {
        const existing = draft.requestId && pi.admissions.find(a => a.conversationId === conversationId && a.requestId === draft.requestId);
        if (existing) return existing.submissionId;
        const id = admit(tx, draft);
        return id;
      })(pi.conversations.get(conversationId).admit);
      pi.submissions.set(submissionId, { id: submissionId, conversationId, state, content });
      return submissionId;
    },
    // Pi's own answer to "is this still yours?", which is the only thing that may authorise a reclaim.
    answer(submissionId, answer) {
      const record = pi.submissions.get(submissionId);
      record.abortAnswer = answer;
      return record;
    },
    settle(submissionId, { status = 'done', text = 'from the child', reason, detail } = {}) {
      const record = pi.submissions.get(submissionId);
      record.state = status === 'done' ? 'done' : 'unanswered';
      record.settled = {
        step: 'settled', status, conversationId: record.conversationId, answer: `answer-${submissionId}`, text,
        ...(reason !== undefined && { reason }), ...(detail !== undefined && { detail }),
      };
      record.waiters.splice(0).forEach(resolve => resolve(record.settled));
      if (record.waitFor) record.waitFor();
      return record;
    },
  };

  // What a test can make Pi's own reads do. A read that throws is not a record that is gone, so the two have to be
  // distinguishable from outside the code under test: `snapshotError` and `submissionError` are predicates over the read.
  const controls = { workspaceLost, snapshotError: () => false, documentError: () => false, submissionError: () => false };
  const { data, get, keyOf } = docs();
  let store;
  let tasks;
  let loop;
  let closed = true;

  const harness = {
    snapshot: async (def, id) => {
      if (controls.snapshotError(def.definition.kind, id)) throw new Error('injected snapshot read failure');
      const value = get(def, id);
      return Object.keys(value).length ? { ...value } : undefined;
    },
    commit: async (run) => run({
      doc: async (def, id) => {
        if (controls.documentError(def.definition.kind, id)) throw new Error('injected transaction document read failure');
        return get(def, id);
      },
      // The child's final answer, resolved back to the conversation it was answered in: `readResult` compares the entry's
      // conversation with the submission's own, so the fake has to answer for the conversation the caller asks about. A
      // one-argument read is the placed input's own entry (`src/run-inputs.mjs`); this fixture never places an internal Task
      // update in a run, so that entry is the owner's `pi.user` entry and the input is real.
      entry: async (def, entryId) => {
        if (entryId === undefined) {
          const owner = [...pi.submissions.values()].find(candidate => candidate.entry === def);
          return owner ? { id: def, conversationId: owner.conversationId, kind: 'pi.user' } : undefined;
        }
        const record = [...pi.submissions.values()].find(candidate => candidate.settled?.answer === entryId);
        return record
          ? { conversationId: record.conversationId, model: [{ role: 'assistant', content: [{ type: 'text', text: 'from the child' }] }] }
          : undefined;
      },
      submission: async id => {
        const record = pi.submissions.get(id);
        if (!record) return undefined;
        return {
          type: 'input', id, status: record.state, conversationId: record.conversationId,
          requestId: record.requestId ?? 'request', entry: record.entry ?? `entry-${id}`,
        };
      },
      createConversation: async () => { const id = `conversation-${pi.conversations.size + 1}`; pi.addConversation(id); return { id }; },
    }),
    conversation: async id => pi.conversations.get(id),
    submission: async id => {
      if (controls.submissionError(id)) throw new Error('injected submission read failure');
      const record = pi.submissions.get(id);
      if (!record) return undefined;
      if (!record.waiters) record.waiters = [];
      return {
        id,
        status: async () => ({ id, status: record.state, conversationId: record.conversationId, type: 'input' }),
        // The watcher awaits the settlement; a restart of the ledger does not restart Pi, so the same promise is reused.
        wait: async () => record.settled ?? new Promise(resolve => { record.waiters.push(resolve); }),
        // Withdraw a *queued* submission; a placed or settled one is reported and left alone. This is the probe the reclaim
        // asks, so its answers are the three the design names.
        abort: async () => {
          pi.aborts.push({ submissionId: id, at: clock.now });
          const answer = record.abortAnswer ?? (record.state === 'queued' ? 'aborted' : record.state === 'done' ? 'settled' : 'already_placed');
          if (answer === 'aborted') record.state = 'aborted';
          return answer;
        },
      };
    },
    // The Inbox wake the child's parked call is waiting on, resolved through the same durable run record the tool writes.
    signal: async (toolTaskId, _signal, itemId) => {
      const run = data.get('manolo.task-run:conv');
      if (!run || toolTaskId !== run.yielded || itemId !== run.itemId) return 'not_found';
      delete run.yielded;
      delete run.itemId;
      run.resumedItem = itemId;
      run.state = 'running';
      return 'delivered';
    },
  };

  function open() {
    store = openTaskStore(ledger === 'file' ? new DatabaseSync(path) : new DatabaseSync(':memory:'));
    tasks = installTasks(createRegistry(), {
      store, cfg: { agentId: 'agent' }, redact, now: () => clock.now, Turns, parentEvents, models, profiles,
      ...(blueprints !== undefined && { blueprints }),
      ...(blueprintReason !== undefined && { blueprintReason }),
      scopeOfTurn: () => ({ owner: 'owner', scope }),
      scopeOfOwner: owner => ({ owner, scope }),
      taskGit: {
        assertWorkspace: async () => {
          if (controls.workspaceLost) throw Object.assign(new Error('The Task worktree is missing.'), { code: 'worktree_missing' });
          return {};
        },
        prepare: async () => ({ kind: 'worktree', path: '/tmp/task-workspace', branch: 'task', baseSha: 'b'.repeat(40), expectedHead: 'a'.repeat(40) }),
        prepareScratch: async () => ({ kind: 'scratch', path: '/tmp/task-workspace' }),
        prepareReview: async () => ({ kind: 'worktree', path: '/tmp/task-workspace', branch: 'review', baseSha: 'b'.repeat(40), expectedHead: 'a'.repeat(40) }),
        checkFinish: async () => ({ ok: true, commit: 'a'.repeat(40), base: 'b'.repeat(40) }),
        cleanup: async () => ({ removed: false }),
      },
    });
    tasks.attach(harness);
    loop = createTaskLoop({ store, tasks, now: () => clock.now, intervalMs: 0, onError: error => { pod.errors.push(error); } });
    closed = false;
  }

  const pod = {
    path, dir, scope, clock, pi, harness, controls,
    errors: [],
    get store() { return store; },
    get tasks() { return tasks; },
    get loop() { return loop; },
    get closed() { return closed; },
    docs: data,

    createTask({ title = 'pod', input = 'do the work', finishRequired: value = finishRequired, owner = 'owner', agent = 'agent',
      blueprint, blueprintSnapshot, profile, review, requiresPr = false } = {}) {
      return store.create({
        owner, agent, scope, originTurnId: 'turn', title, input, finishRequired: value,
        blueprint, blueprintSnapshot, profile, review, requiresPr,
        key: `create-${clock.now}-${Math.random()}`, now: clock.now,
      }).id;
    },
    row(taskId) { return store.db.prepare('SELECT * FROM task_ledger WHERE id=?').get(taskId); },
    items(taskId) { return store.db.prepare('SELECT * FROM task_inbox_items WHERE task_id=? ORDER BY rowid').all(taskId); },
    events(taskId) { return store.db.prepare('SELECT * FROM task_events WHERE task_id=? ORDER BY seq').all(taskId); },
    document(taskId) { return data.get(`manolo.task-execution:${taskId}`); },
    runDocument() { return data.get('manolo.task-run:conv'); },
    detail(taskId) { return store.get(scope, taskId); },

    // Every step the scheduler performs is callable on its own, so a test can name the one it is proving.
    claim() { return store.claim(clock.now); },
    async dispatch(task = store.dueIntents(clock.now)[0]) { return task && tasks.dispatch(task); },
    async reattach(task = store.dueLease(clock.now)[0]) { return task && tasks.reattach(task); },
    async abort(task) { return tasks.abort(task); },
    async pump({ rounds = 4 } = {}) {
      // Drive the scheduler the way its own tick does: interests, then admissions. It is not a timer, so a test never waits
      // on wall time.
      for (let round = 0; round < rounds; round += 1) {
        const before = store.dueIntents(clock.now).length;
        await loop.reconcileIntents();
        if (before === 0) break;
      }
    },

    // Startup, as a restarting process performs it (design §5): the loop's own `start`, not one step of it, and then the
    // immediate pass it fires is awaited. A test that called `reattach` directly would prove the function rather than the
    // order the recovering pod runs.
    async start() {
      await loop.repairNotices();
      await loop.start();
      await loop.idle();
      return pod;
    },
    die() {
      if (closed) return;
      loop.stop();
      store.db.close();
      store = undefined;
      tasks = undefined;
      loop = undefined;
      closed = true;
    },
    // A restart: a new ledger handle on the same file, a new task module on it, and Pi's state untouched - which is the only
    // state the recovering process does not rebuild.
    restart() {
      if (!closed) pod.die();
      open();
      return store;
    },
  };
  open();

  if (t?.after) {
    t.after(async () => {
      pod.die();
      if (dir) await rm(dir, { recursive: true, force: true });
    });
  }
  return pod;
}
